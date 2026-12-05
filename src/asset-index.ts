import { type Env, sha256Hex } from "./env.ts";

export const ASSET_INDEX_KEY = "_sync/assets-index.json";
const DEFAULT_PUBLIC_BASE = "https://r2.phibot.dev";
const LIST_PAGE_CAP = 100;
const LIST_MAX = 50_000;
const INDEX_CACHE = "public, max-age=300";

/** Must stay in sync with webui/src/lib/assets.ts PUBLIC_ASSET_PREFIXES */
export const PUBLIC_ASSET_PREFIXES = [
	"original_ill/",
	"html/avatar/",
	"html/otherimg/",
	"info/",
	"phira/",
	"chart/",
	"music/",
	"pv/",
	"collection/",
	"collection-art/",
	"c9s6/",
	"4-1/",
	"removed/",
	"history/",
] as const;

export type AssetIndexFile = { key: string; size: number; v?: string };

function shortVersion(etag: string | undefined): string | undefined {
	if (!etag) return undefined;
	const v = etag
		.replace(/[^0-9a-f]/gi, "")
		.slice(0, 12)
		.toLowerCase();
	return v.length >= 8 ? v : undefined;
}

async function listPrefix(env: Env, prefix: string): Promise<AssetIndexFile[]> {
	const out: AssetIndexFile[] = [];
	let cursor: string | undefined;
	const seenCursors = new Set<string>();
	for (let page = 0; page < LIST_PAGE_CAP; page++) {
		const res = await env.ILLS.list({ prefix, cursor, limit: 1000 });
		for (const obj of res.objects) {
			if (!obj.key.startsWith(prefix) || obj.key === prefix) continue;
			const v = shortVersion(obj.etag);
			out.push({
				key: obj.key,
				size:
					typeof obj.size === "number" &&
					Number.isFinite(obj.size) &&
					obj.size >= 0
						? obj.size
						: 0,
				...(v ? { v } : {}),
			});
			if (out.length > LIST_MAX) {
				throw new Error(`asset index exceeded ${LIST_MAX} files under ${prefix}`);
			}
		}
		if (!res.truncated || !res.cursor) return out;
		if (seenCursors.has(res.cursor)) {
			throw new Error(`asset index repeated cursor under ${prefix}`);
		}
		seenCursors.add(res.cursor);
		cursor = res.cursor;
	}
	throw new Error(`asset index truncated under ${prefix}`);
}

export async function syncAssetIndex(
	env: Env,
): Promise<{ count: number; updated: boolean }> {
	const groups = await Promise.all(
		PUBLIC_ASSET_PREFIXES.map((prefix) => listPrefix(env, prefix)),
	);
	const files = groups.flat().sort((a, b) => a.key.localeCompare(b.key));
	if (files.length > LIST_MAX) {
		throw new Error(`asset index exceeded ${LIST_MAX} total files`);
	}
	const base = (env.ASSET_PUBLIC_BASE?.trim() || DEFAULT_PUBLIC_BASE).replace(
		/\/+$/,
		"",
	);
	const body = JSON.stringify({ base, files });
	const sha = await sha256Hex(body);
	const existing = await env.ILLS.head(ASSET_INDEX_KEY);
	if (existing?.customMetadata?.contentSha === sha) {
		return { count: files.length, updated: false };
	}
	await env.ILLS.put(ASSET_INDEX_KEY, body, {
		httpMetadata: {
			contentType: "application/json; charset=utf-8",
			cacheControl: INDEX_CACHE,
		},
		customMetadata: { contentSha: sha },
	});
	return { count: files.length, updated: true };
}
