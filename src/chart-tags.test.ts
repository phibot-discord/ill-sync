import assert from "node:assert/strict";
import test from "node:test";
import {
	type CatalogSong,
	CHART_TAGS_EVERY_MS,
	CHART_TAGS_RETRY_MS,
	type ChartTagState,
	chartTagsDue,
	foldTitle,
	type KyouSong,
	matchSongs,
	parseCatalog,
	parseKyouSongs,
	parseTagTree,
	parseVoteBatch,
	syncChartTags,
} from "./chart-tags.ts";
import { FakeBucket, json } from "./test-fakes.ts";

const ORIGIN = "https://kyou.test";

function kyou(
	id: string,
	title: string,
	bpm?: number,
	pack = "单曲精选集",
): KyouSong {
	return { id, title, bpm, pack, playable: true };
}

function song(
	id: string,
	title: string,
	bpm?: number,
	chapter?: string,
): CatalogSong {
	return { id, title, bpm, chapter };
}

test("foldTitle drops accents, case, spaces and punctuation", () => {
	assert.equal(foldTitle("Äventyr"), foldTitle("Aventyr"));
	assert.equal(foldTitle("Träne"), "trane");
	assert.equal(foldTitle("Cryogenic "), "cryogenic");
	assert.equal(foldTitle("NYA!!!(Phigros ver.)"), "nyaphigrosver");
	assert.equal(foldTitle("光"), "光");
});

test("two songs with one title are told apart by bpm, never by kyou's constants", () => {
	const { ids, unmatched } = matchSongs(
		[
			kyou("Ex_RST_1", "Another Me", 175, "Chapter Ex-Rising Sun Traxx"),
			kyou("Ex_KALPA_3", "Another Me", 210, "Chapter Ex-KALPA 精选集"),
		],
		[
			song("AnotherMe.NeutralMoon", "Another Me", 175),
			song("AnotherMe.DAAN", "Another Me", 210),
		],
	);
	assert.equal(ids.get("Ex_RST_1"), "AnotherMe.NeutralMoon");
	assert.equal(ids.get("Ex_KALPA_3"), "AnotherMe.DAAN");
	assert.deepEqual(unmatched, []);
});

test("a bpm tie falls back to the chapter", () => {
	const { ids } = matchSongs(
		[kyou("k", "Twin", 150, "Chapter Ex-KALPA 精选集")],
		[
			song("Twin.A", "Twin", 150, "Chapter EX-Rising Sun Traxx 精选集"),
			song("Twin.B", "Twin", 150, "Chapter EX-KALPA 精选集"),
		],
	);
	assert.equal(ids.get("k"), "Twin.B");
});

test("a longer kyou title matches by prefix only when the bpm agrees", () => {
	const catalog = [
		song("NYA.FLuoRiTe", "NYA!!!", 150),
		song("TheMountainEater.PaulBazooka", "The Mountain Eater", 160),
		song("Aventyr.GT", "Aventyr", 160),
	];
	const { ids, unmatched } = matchSongs(
		[
			kyou("c5_1", "NYA!!!(Phigros ver.)", 150),
			kyou("s30", "The Mountain Eater from MUSYNC", 160),
			kyou("s38", "Äventyr", 160),
			kyou("new", "Aventyr II", 190),
		],
		catalog,
	);
	assert.equal(ids.get("c5_1"), "NYA.FLuoRiTe");
	assert.equal(ids.get("s30"), "TheMountainEater.PaulBazooka");
	assert.equal(ids.get("s38"), "Aventyr.GT");
	assert.deepEqual(
		unmatched.map((s) => s.id),
		["new"],
	);
});

test("4/1 entries and charts without a constant are skipped, not unmatched", () => {
	const songs = parseKyouSongs({
		data: [
			{
				id: "Special_13",
				标题: "Oblivion: PHIN",
				曲包: "愚人节",
				bpm: 185,
				难度: { ez: 0, hd: 0, in: 0, at: "", sp: "?" },
			},
			{
				id: "Fools_2",
				标题: "Joke",
				曲包: "愚人节",
				难度: { ez: 1, hd: 5 },
			},
			{ id: "S1", 标题: "Song", bpm: "128", 难度: { in: 13.3 } },
		],
	});
	assert.deepEqual(
		songs.map((s) => [s.id, s.playable, s.bpm]),
		[
			["Special_13", false, 185],
			["Fools_2", false, undefined],
			["S1", true, 128],
		],
	);
	const { ids, unmatched } = matchSongs(songs, [song("Song.X", "Song", 128)]);
	assert.deepEqual([...ids], [["S1", "Song.X"]]);
	assert.deepEqual(unmatched, []);
});

test("two kyou songs landing on one catalog id are both dropped", () => {
	const { ids, unmatched } = matchSongs(
		[kyou("a", "Same", 120), kyou("b", "Same!", 120)],
		[song("Same.X", "Same", 120)],
	);
	assert.equal(ids.size, 0);
	assert.deepEqual(unmatched.map((s) => s.id).sort(), ["a", "b"]);
});

test("parseCatalog joins info.csv with infolist.json and strips .0", () => {
	const csv =
		"id\tsong\tcomposer\tillustrator\tEZC\tHDC\tINC\tATC\tEZ\tHD\tIN\tAT\n" +
		"AnotherMe.DAAN.0\tAnother Me\tD_AAN\tZG\ta\tb\tc\t\t5.0\t9.8\t15.6\t\n";
	assert.deepEqual(
		parseCatalog(csv, {
			"AnotherMe.DAAN": { bpm: "210", chapter: "Chapter EX-KALPA 精选集" },
		}),
		[song("AnotherMe.DAAN", "Another Me", 210, "Chapter EX-KALPA 精选集")],
	);
});

test("parseTagTree keeps ids, names and descriptions two levels deep", () => {
	const tree = parseTagTree([
		{
			id: 152,
			name: "读谱",
			description: "读谱相关难点",
			voteCount: 0,
			userVoted: false,
			children: [
				{ id: 156, name: "差速", description: null, children: [] },
				{ id: "x", name: "bad" },
			],
		},
	]);
	assert.deepEqual(tree, [
		{
			id: 152,
			name: "读谱",
			description: "读谱相关难点",
			children: [{ id: 156, name: "差速", children: [] }],
		},
	]);
	assert.throws(() => parseTagTree([]));
	assert.throws(() => parseTagTree({ data: [] }));
});

test("parseVoteBatch keeps positive counts and drops empty charts", () => {
	const got = parseVoteBatch({
		a: {
			topTags: [
				{ tagId: 175, voteCount: 11 },
				{ tagId: 171, voteCount: 0 },
				{ tagId: "x", voteCount: 2 },
			],
			parentTagTotals: { "155": 11 },
		},
		b: { topTags: [], parentTagTotals: {} },
	});
	assert.deepEqual(
		[...got].map(([id, tags]) => [id, [...tags]]),
		[["a", [[175, 11]]]],
	);
});

test("the sync runs once a day, again on a new APK table, an hour after a failure", () => {
	const at = Date.parse("2026-11-04T00:00:00Z");
	const ok: ChartTagState = {
		levelsSha: "L1",
		chartTagsLevelsSha: "L1",
		chartTagsOkAt: new Date(at).toISOString(),
		chartTagsCheckedAt: new Date(at).toISOString(),
	};
	assert.equal(chartTagsDue({}, at), true);
	assert.equal(chartTagsDue(ok, at + CHART_TAGS_EVERY_MS - 1), false);
	assert.equal(chartTagsDue(ok, at + CHART_TAGS_EVERY_MS), true);
	assert.equal(chartTagsDue(ok, at + 1, true), true);
	assert.equal(chartTagsDue({ ...ok, levelsSha: "L2" }, at + 1), true);
	const failed = { ...ok, chartTagsError: "kyou 503" };
	assert.equal(chartTagsDue(failed, at + CHART_TAGS_RETRY_MS - 1), false);
	assert.equal(chartTagsDue(failed, at + CHART_TAGS_RETRY_MS), true);
});

const TREE = [
	{
		id: 155,
		name: "多指",
		description: "多指相关难点",
		children: [
			{ id: 175, name: "5k" },
			{ id: 171, name: "切" },
		],
	},
	{ id: 153, name: "硬抗", children: [{ id: 163, name: "快交互" }] },
];
const SONGLIST = {
	data: [
		{ id: "C9_12", 标题: "Happy", bpm: 219, 难度: { in: 16.1, at: 17.1 } },
		{ id: "S1", 标题: "Lonely", bpm: 100, 难度: { in: 12 } },
		{ id: "Special_13", 标题: "Oblivion", 曲包: "愚人节", 难度: { ez: 0 } },
	],
};
const INFO_CSV =
	"id\tsong\tcomposer\tillustrator\tEZC\tHDC\tINC\tATC\tEZ\tHD\tIN\tAT\n" +
	"Happy.A\tHappy\tA\tB\t\t\t\t\t1\t2\t16.1\t17.1\n" +
	"Lonely.B\tLonely\tA\tB\t\t\t\t\t1\t2\t12\t\n";

function kyouServer(
	opts: {
		votes?: Record<string, Record<string, [number, number][]>>;
		challenge?: boolean;
	} = {},
) {
	const votes = opts.votes ?? {
		IN: { C9_12: [[175, 11]] },
		AT: {
			C9_12: [
				[163, 13],
				[175, 2],
				[999, 4],
			],
		},
	};
	const calls: { path: string; body?: Record<string, unknown> }[] = [];
	const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		const body = init?.body
			? (JSON.parse(String(init.body)) as Record<string, unknown>)
			: undefined;
		calls.push({ path: url.pathname, body });
		if (opts.challenge)
			return new Response("<html>Just a moment…</html>", {
				headers: { "content-type": "text/html" },
			});
		if (url.pathname === "/api/tags/tree") return json(TREE);
		if (url.pathname === "/api/songs/songlist") return json(SONGLIST);
		if (url.pathname === "/api/tags/top-batch") {
			const level = String(body?.difficulty);
			const ids = body?.songIds as string[];
			return json(
				Object.fromEntries(
					ids.map((id) => [
						id,
						{
							topTags: (votes[level]?.[id] ?? []).map(([tagId, voteCount]) => ({
								tagId,
								voteCount,
							})),
						},
					]),
				),
			);
		}
		return new Response("nope", { status: 404 });
	}) as typeof fetch;
	return { fetchFn, calls };
}

function seededBucket() {
	const bucket = new FakeBucket();
	bucket.seed("info/info.csv", INFO_CSV);
	bucket.seed(
		"info/infolist.json",
		JSON.stringify({ "Happy.A": { bpm: "219" } }),
	);
	return bucket;
}

test("syncChartTags writes votes keyed by catalog id, known tags only", async () => {
	const bucket = seededBucket();
	const { fetchFn, calls } = kyouServer();
	const state: ChartTagState = { levelsSha: "L1" };
	const now = new Date("2026-11-04T00:00:00Z");
	const res = await syncChartTags(state, {
		bucket,
		infoPrefix: "info",
		origin: ORIGIN,
		fetch: fetchFn,
		now: () => now,
	});
	assert.equal(res, "updated", state.chartTagsError);
	const snap = bucket.json("info/chartTags.json");
	assert.equal(snap.source, "https://kyou.net.cn/phigros");
	assert.deepEqual(snap.charts, {
		"Happy.A": {
			kyou: "C9_12",
			votes: { IN: { "175": 11 }, AT: { "163": 13, "175": 2 } },
		},
	});
	assert.equal(snap.songs, 1);
	assert.equal(snap.votes, 26);
	assert.deepEqual(snap.unmatched, []);
	assert.equal((snap.tree as unknown[]).length, 2);
	const batches = calls.filter((c) => c.path === "/api/tags/top-batch");
	assert.equal(batches.length, 4);
	assert.deepEqual(batches[0]?.body?.songIds, ["C9_12", "S1"]);
	assert.equal(state.chartTagsLevelsSha, "L1");
	assert.equal(state.chartTagsOkAt, now.toISOString());

	const again = await syncChartTags(state, {
		bucket,
		infoPrefix: "info",
		origin: ORIGIN,
		fetch: fetchFn,
		now: () => new Date(now.getTime() + 1000),
		force: true,
	});
	assert.equal(again, "unchanged");
	assert.equal(bucket.count("put info/chartTags.json"), 1);

	const later = await syncChartTags(state, {
		bucket,
		infoPrefix: "info",
		origin: ORIGIN,
		fetch: fetchFn,
		now: () => new Date(now.getTime() + 60_000),
	});
	assert.equal(later, "skipped");
});

test("a challenge page or a shrink keeps the good snapshot", async () => {
	const bucket = seededBucket();
	const state: ChartTagState = {};
	const opts = {
		bucket,
		infoPrefix: "info",
		origin: ORIGIN,
		now: () => new Date("2026-11-04T00:00:00Z"),
	};
	assert.equal(
		await syncChartTags(state, { ...opts, fetch: kyouServer().fetchFn }),
		"updated",
	);
	const good = bucket.text("info/chartTags.json");

	const challenged = { ...state };
	assert.equal(
		await syncChartTags(challenged, {
			...opts,
			force: true,
			fetch: kyouServer({ challenge: true }).fetchFn,
		}),
		"error",
	);
	assert.match(String(challenged.chartTagsError), /expected JSON/);

	const shrunk = { ...state };
	assert.equal(
		await syncChartTags(shrunk, {
			...opts,
			force: true,
			fetch: kyouServer({ votes: { IN: { C9_12: [[175, 1]] } } }).fetchFn,
		}),
		"error",
	);
	assert.match(String(shrunk.chartTagsError), /refused a shrink: votes/);
	assert.equal(bucket.text("info/chartTags.json"), good);
});
