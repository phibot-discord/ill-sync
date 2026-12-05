import assert from "node:assert/strict";
import test from "node:test";
import { ASSET_INDEX_KEY, syncAssetIndex } from "./asset-index.ts";
import { FakeBucket, testEnv } from "./test-fakes.ts";

test("syncAssetIndex writes public and linked asset lists, skips unchanged rewrites, and throttles off-hour idle runs", async () => {
	const bucket = new FakeBucket();
	bucket.seed("original_ill/ill/SongA.png", "img");
	bucket.seed("phira/IN/SongA-IN.pez", "pack");
	bucket.seed("texts/story.json", "story");
	bucket.seed("deduction/bg.png", "ded");
	bucket.seed("_sync/info.json", "{}");
	bucket.seed("web-cards/old.jpg", "old");
	const env = testEnv(bucket);
	const topOfHour = Date.UTC(2026, 11, 5, 6, 0, 0);
	const quarterPast = Date.UTC(2026, 11, 5, 6, 15, 0);

	const first = await syncAssetIndex(env, { now: topOfHour });
	assert.deepEqual(first, { count: 2, updated: true });
	const parsed = bucket.json(ASSET_INDEX_KEY) as {
		base: string;
		files: { key: string; size: number; v?: string }[];
		linked: { key: string; size: number; v?: string }[];
	};
	assert.equal(parsed.base, "https://r2.phibot.dev");
	assert.deepEqual(
		parsed.files.map((f) => f.key),
		["original_ill/ill/SongA.png", "phira/IN/SongA-IN.pez"],
	);
	assert.deepEqual(
		parsed.linked.map((f) => f.key),
		["deduction/bg.png", "texts/story.json"],
	);
	assert.equal(parsed.files[0]?.size, 3);
	assert.equal(parsed.files[1]?.size, 4);

	const listsBeforeSkip = bucket.count("list");
	const skipped = await syncAssetIndex(env, { now: quarterPast });
	assert.deepEqual(skipped, { count: 2, updated: false, skipped: true });
	assert.equal(bucket.count("list"), listsBeforeSkip);

	const putsBefore = bucket.count("put");
	const second = await syncAssetIndex(env, {
		now: quarterPast,
		changed: true,
	});
	assert.deepEqual(second, { count: 2, updated: false });
	assert.equal(bucket.count("put"), putsBefore);
});
