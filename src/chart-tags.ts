import { errText, INFO_CACHE, type R2Bucket, sha256Hex } from "./env.ts";
import type { InfoState } from "./state.ts";

export const DEFAULT_KYOU_ORIGIN = "https://kyou.net.cn";
export const KYOU_SOURCE = "https://kyou.net.cn/phigros";
export const CHART_TAGS_EVERY_MS = 24 * 60 * 60_000;
export const CHART_TAGS_RETRY_MS = 60 * 60_000;
const KYOU_TIMEOUT_MS = 20_000;
const KYOU_BATCH = 200;
const TAGS_PER_CHART = 100;
const LEVELS = ["EZ", "HD", "IN", "AT"] as const;
const USER_AGENT = "phibot.dev chart-tag mirror (+https://phibot.dev)";
const FOOLS_PACK = "愚人节";
const UNMATCHED_MAX = 20;

export type ChartTagState = Pick<
	InfoState,
	| "levelsSha"
	| "chartTagsSha"
	| "chartTagsOkAt"
	| "chartTagsCheckedAt"
	| "chartTagsLevelsSha"
	| "chartTagsSongs"
	| "chartTagsVotes"
	| "chartTagsUnmatched"
	| "chartTagsError"
>;

export type TagNode = {
	id: number;
	name: string;
	description?: string;
	children: TagNode[];
};

export type KyouSong = {
	id: string;
	title: string;
	bpm?: number;
	pack?: string;
	playable: boolean;
};

export type CatalogSong = {
	id: string;
	title: string;
	bpm?: number;
	chapter?: string;
};

type Votes = Record<string, Record<string, number>>;

export type ChartTagSnapshot = {
	v: 1;
	source: string;
	fetchedAt: string;
	sha: string;
	songs: number;
	votes: number;
	tree: TagNode[];
	charts: Record<string, { kyou: string; votes: Votes }>;
	unmatched: { kyou: string; title: string }[];
};

type Raw = Record<string, unknown>;

function isRecord(value: unknown): value is Raw {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function finite(value: unknown): number | undefined {
	const n = typeof value === "number" ? value : Number(value);
	return typeof value !== "boolean" && value !== "" && Number.isFinite(n)
		? n
		: undefined;
}

export function foldTitle(value: string): string {
	return value
		.normalize("NFKD")
		.replace(/\p{M}+/gu, "")
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, "");
}

function tagNode(raw: unknown, depth: number): TagNode | undefined {
	if (!isRecord(raw)) return;
	const id = finite(raw.id);
	const name = text(raw.name);
	if (id === undefined || !Number.isInteger(id) || !name) return;
	const description = text(raw.description);
	return {
		id,
		name,
		...(description ? { description } : {}),
		children:
			depth > 0 || !Array.isArray(raw.children)
				? []
				: raw.children.flatMap((child) => tagNode(child, depth + 1) ?? []),
	};
}

export function parseTagTree(raw: unknown): TagNode[] {
	if (!Array.isArray(raw)) throw new Error("tag tree: not a list");
	const tree = raw.flatMap((node) => tagNode(node, 0) ?? []);
	if (!tree.length || !tree.some((node) => node.children.length))
		throw new Error("tag tree: no tags");
	return tree;
}

export function parseKyouSongs(raw: unknown): KyouSong[] {
	const list = isRecord(raw) ? raw.data : undefined;
	if (!Array.isArray(list)) throw new Error("songlist: no data list");
	const songs = list.flatMap((row): KyouSong[] => {
		if (!isRecord(row)) return [];
		const id = text(row.id);
		const title = typeof row.标题 === "string" ? row.标题 : undefined;
		if (!id || !title?.trim()) return [];
		const levels = isRecord(row.难度) ? Object.values(row.难度) : [];
		const pack = text(row.曲包);
		return [
			{
				id,
				title,
				bpm: finite(row.bpm),
				pack,
				playable:
					pack !== FOOLS_PACK && levels.some((v) => (finite(v) ?? 0) > 0),
			},
		];
	});
	if (!songs.length) throw new Error("songlist: empty");
	return songs;
}

export function parseCatalog(csv: string, infolist: unknown): CatalogSong[] {
	const lines = csv.split(/\r?\n/).filter((line) => line.trim());
	const header = (lines.shift() ?? "").split("\t");
	const idCol = header.indexOf("id");
	const songCol = header.indexOf("song");
	if (idCol < 0 || songCol < 0) throw new Error("info.csv: unexpected header");
	const extra = isRecord(infolist) ? infolist : {};
	return lines.flatMap((line) => {
		const cells = line.split("\t");
		const id = cells[idCol]?.trim().replace(/\.0$/, "");
		const title = cells[songCol];
		if (!id || !title) return [];
		const more = extra[id];
		const info = isRecord(more) ? more : {};
		return [
			{
				id,
				title,
				bpm: finite(info.bpm),
				chapter: text(info.chapter),
			},
		];
	});
}

function narrow<T>(list: T[], keep: (item: T) => boolean): T[] {
	const kept = list.filter(keep);
	return kept.length ? kept : list;
}

type IndexedCatalog = {
	song: CatalogSong;
	foldedTitle: string;
	foldedChapter?: string;
};

function candidates(
	song: KyouSong,
	indexed: IndexedCatalog[],
	byTitle: Map<string, IndexedCatalog[]>,
): CatalogSong[] {
	const key = foldTitle(song.title);
	if (!key) return [];
	let found = byTitle.get(key) ?? [];
	let prefix = false;
	if (!found.length) {
		prefix = true;
		found = indexed.filter((c) => {
			const other = c.foldedTitle;
			const [short, long] =
				other.length < key.length ? [other, key] : [key, other];
			return short.length >= 3 && long.startsWith(short);
		});
	}
	const sameBpm = (c: IndexedCatalog) =>
		song.bpm === undefined ||
		c.song.bpm === undefined ||
		c.song.bpm === song.bpm;
	if (prefix) found = found.filter(sameBpm);
	if (found.length > 1 && song.bpm !== undefined)
		found = narrow(found, (c) => c.song.bpm === song.bpm);
	if (found.length > 1 && song.pack) {
		const pack = foldTitle(song.pack);
		found = narrow(found, (c) => c.foldedChapter === pack);
	}
	return found.map((c) => c.song);
}

export function matchSongs(
	songs: KyouSong[],
	catalog: CatalogSong[],
): { ids: Map<string, string>; unmatched: KyouSong[] } {
	const indexed: IndexedCatalog[] = [];
	const byTitle = new Map<string, IndexedCatalog[]>();
	for (const song of catalog) {
		const foldedTitle = foldTitle(song.title);
		const entry: IndexedCatalog = {
			song,
			foldedTitle,
			foldedChapter: song.chapter ? foldTitle(song.chapter) : undefined,
		};
		indexed.push(entry);
		const list = byTitle.get(foldedTitle);
		if (list) list.push(entry);
		else byTitle.set(foldedTitle, [entry]);
	}
	const picked = new Map<string, string>();
	const unmatched: KyouSong[] = [];
	const claims = new Map<string, string[]>();
	for (const song of songs) {
		if (!song.playable) continue;
		const found = candidates(song, indexed, byTitle);
		const id = found.length === 1 ? found[0]?.id : undefined;
		if (!id) {
			unmatched.push(song);
			continue;
		}
		picked.set(song.id, id);
		claims.set(id, [...(claims.get(id) ?? []), song.id]);
	}
	const byKyouId = new Map(songs.map((s) => [s.id, s]));
	for (const [, kyouIds] of claims) {
		if (kyouIds.length < 2) continue;
		for (const kyouId of kyouIds) {
			picked.delete(kyouId);
			const song = byKyouId.get(kyouId);
			if (song) unmatched.push(song);
		}
	}
	return { ids: picked, unmatched };
}

export function parseVoteBatch(raw: unknown): Map<string, Map<number, number>> {
	if (!isRecord(raw)) throw new Error("top-batch: not an object");
	const out = new Map<string, Map<number, number>>();
	for (const [kyouId, entry] of Object.entries(raw)) {
		if (!isRecord(entry) || !Array.isArray(entry.topTags)) continue;
		const tags = new Map<number, number>();
		for (const tag of entry.topTags) {
			if (!isRecord(tag)) continue;
			const id = finite(tag.tagId);
			const votes = finite(tag.voteCount);
			if (id === undefined || votes === undefined || votes <= 0) continue;
			tags.set(id, (tags.get(id) ?? 0) + Math.round(votes));
		}
		if (tags.size) out.set(kyouId, tags);
	}
	return out;
}

type KyouDeps = {
	origin: string;
	fetch?: typeof fetch;
};

async function kyouJson(
	deps: KyouDeps,
	path: string,
	body?: unknown,
): Promise<unknown> {
	const res = await (deps.fetch ?? fetch)(
		`${deps.origin.replace(/\/+$/, "")}${path}`,
		{
			method: body === undefined ? "GET" : "POST",
			headers: {
				Accept: "application/json",
				"User-Agent": USER_AGENT,
				...(body === undefined ? {} : { "Content-Type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(KYOU_TIMEOUT_MS),
		},
	);
	const type = res.headers.get("content-type") || "";
	if (!res.ok || !/\bjson\b/i.test(type)) {
		await res.body?.cancel().catch(() => {});
		throw new Error(
			res.ok
				? `kyou ${path}: expected JSON, got ${type || "no content-type"}`
				: `kyou ${path} ${res.status}`,
		);
	}
	return res.json();
}

export async function fetchKyou(deps: KyouDeps): Promise<{
	tree: TagNode[];
	songs: KyouSong[];
	votes: Map<string, Votes>;
}> {
	const tree = parseTagTree(await kyouJson(deps, "/api/tags/tree"));
	const songs = parseKyouSongs(await kyouJson(deps, "/api/songs/songlist"));
	const ids = songs.filter((s) => s.playable).map((s) => s.id);
	const votes = new Map<string, Votes>();
	for (const level of LEVELS) {
		for (let at = 0; at < ids.length; at += KYOU_BATCH) {
			const batch = parseVoteBatch(
				await kyouJson(deps, "/api/tags/top-batch", {
					songIds: ids.slice(at, at + KYOU_BATCH),
					difficulty: level,
					limitPerSong: TAGS_PER_CHART,
				}),
			);
			for (const [kyouId, tags] of batch) {
				const song = votes.get(kyouId) ?? {};
				song[level] = Object.fromEntries(
					[...tags].sort((a, b) => a[0] - b[0]).map(([id, n]) => [id, n]),
				);
				votes.set(kyouId, song);
			}
		}
	}
	return { tree, songs, votes };
}

export function buildSnapshot(
	input: {
		tree: TagNode[];
		songs: KyouSong[];
		votes: Map<string, Votes>;
		catalog: CatalogSong[];
	},
	fetchedAt: string,
): Omit<ChartTagSnapshot, "sha"> {
	const { ids, unmatched } = matchSongs(input.songs, input.catalog);
	const charts: ChartTagSnapshot["charts"] = {};
	let total = 0;
	const known = new Set(
		input.tree.flatMap((p) => p.children.map((c) => String(c.id))),
	);
	for (const [kyouId, id] of [...ids].sort((a, b) =>
		a[1].localeCompare(b[1]),
	)) {
		const levels = input.votes.get(kyouId);
		if (!levels) continue;
		const votes: Votes = {};
		for (const level of LEVELS) {
			const tags = levels[level];
			if (!tags) continue;
			const kept = Object.entries(tags).filter(([tag]) => known.has(tag));
			if (!kept.length) continue;
			votes[level] = Object.fromEntries(kept);
			total += kept.reduce((n, [, v]) => n + v, 0);
		}
		if (Object.keys(votes).length) charts[id] = { kyou: kyouId, votes };
	}
	return {
		v: 1,
		source: KYOU_SOURCE,
		fetchedAt,
		songs: Object.keys(charts).length,
		votes: total,
		tree: input.tree,
		charts,
		unmatched: unmatched.map((s) => ({ kyou: s.id, title: s.title })),
	};
}

export function chartTagsDue(
	state: ChartTagState,
	now: number,
	force = false,
): boolean {
	if (force) return true;
	const checked = state.chartTagsCheckedAt
		? Date.parse(state.chartTagsCheckedAt)
		: Number.NaN;
	if (state.chartTagsError && Number.isFinite(checked))
		return now - checked >= CHART_TAGS_RETRY_MS;
	if (state.levelsSha && state.levelsSha !== state.chartTagsLevelsSha)
		return true;
	const ok = state.chartTagsOkAt ? Date.parse(state.chartTagsOkAt) : Number.NaN;
	return !Number.isFinite(ok) || now - ok >= CHART_TAGS_EVERY_MS;
}

export function shrunkSnapshot(
	state: ChartTagState,
	next: { songs: number; votes: number },
): string | undefined {
	if (state.chartTagsSongs && next.songs < state.chartTagsSongs * 0.9)
		return `songs ${state.chartTagsSongs} → ${next.songs}`;
	if (state.chartTagsVotes && next.votes < state.chartTagsVotes * 0.5)
		return `votes ${state.chartTagsVotes} → ${next.votes}`;
}

type SyncDeps = KyouDeps & {
	bucket: Pick<R2Bucket, "get" | "put">;
	infoPrefix: string;
	now?: () => Date;
	force?: boolean;
};

async function readCatalog(
	bucket: Pick<R2Bucket, "get">,
	prefix: string,
): Promise<CatalogSong[]> {
	const [csv, infolist] = await Promise.all([
		bucket.get(`${prefix}/info.csv`),
		bucket.get(`${prefix}/infolist.json`),
	]);
	if (!csv) {
		await infolist?.body?.cancel().catch(() => undefined);
		throw new Error("no info.csv in R2");
	}
	let extra: unknown = {};
	try {
		extra = infolist ? JSON.parse(await infolist.text()) : {};
	} catch {
		extra = {};
	}
	const catalog = parseCatalog(await csv.text(), extra);
	if (!catalog.length) throw new Error("info.csv: no songs");
	return catalog;
}

export function chartTagsKey(infoPrefix: string): string {
	return `${infoPrefix}/chartTags.json`;
}

export async function syncChartTags(
	state: ChartTagState,
	deps: SyncDeps,
): Promise<"updated" | "unchanged" | "skipped" | "error"> {
	const now = deps.now?.() ?? new Date();
	if (!chartTagsDue(state, now.getTime(), deps.force)) return "skipped";
	state.chartTagsCheckedAt = now.toISOString();
	try {
		const [upstream, catalog] = await Promise.all([
			fetchKyou(deps),
			readCatalog(deps.bucket, deps.infoPrefix),
		]);
		const snapshot = buildSnapshot({ ...upstream, catalog }, now.toISOString());
		if (!snapshot.songs) throw new Error("no charts matched the catalog");
		const shrink = shrunkSnapshot(state, snapshot);
		if (shrink) throw new Error(`refused a shrink: ${shrink}`);
		const sha = await sha256Hex(
			JSON.stringify({
				tree: snapshot.tree,
				charts: snapshot.charts,
				unmatched: snapshot.unmatched,
			}),
		);
		const changed = sha !== state.chartTagsSha;
		if (changed) {
			await deps.bucket.put(
				chartTagsKey(deps.infoPrefix),
				JSON.stringify({ ...snapshot, sha }),
				{
					httpMetadata: {
						contentType: "application/json; charset=utf-8",
						cacheControl: INFO_CACHE,
					},
					customMetadata: { chartTagsSha: sha },
				},
			);
		}
		state.chartTagsSha = sha;
		state.chartTagsOkAt = now.toISOString();
		state.chartTagsLevelsSha = state.levelsSha;
		state.chartTagsSongs = snapshot.songs;
		state.chartTagsVotes = snapshot.votes;
		state.chartTagsUnmatched = snapshot.unmatched.length
			? snapshot.unmatched.slice(0, UNMATCHED_MAX).map((s) => s.kyou)
			: undefined;
		state.chartTagsError = undefined;
		return changed ? "updated" : "unchanged";
	} catch (err) {
		state.chartTagsError = errText(err).slice(0, 300);
		return "error";
	}
}
