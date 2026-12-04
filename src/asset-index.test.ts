import assert from "node:assert/strict";
import test from "node:test";
import { ASSET_INDEX_KEY, syncAssetIndex } from "./asset-index.ts";
import { FakeBucket, testEnv } from "./test-fakes.ts";

test("syncAssetIndex writes a sorted public asset index and skips unchanged rewrites", async () => {
	const bucket = new FakeBucket();
	bucket.seed("original_ill/ill/SongA.png", "img");
	bucket.seed("phira/IN/SongA-IN.pez", "pack");
	bucket.seed("_sync/info.json", "{}");
	bucket.seed("web-cards/old.jpg", "old");
	const env = testEnv(bucket);

	const first = await syncAssetIndex(env);
	assert.deepEqual(first, { count: 2, updated: true });
	const parsed = bucket.json(ASSET_INDEX_KEY) as {
		base: string;
		files: { key: string; size: number; v?: string }[];
	};
	assert.equal(parsed.base, "https://r2.phibot.dev");
	assert.deepEqual(
		parsed.files.map((f) => f.key),
		["original_ill/ill/SongA.png", "phira/IN/SongA-IN.pez"],
	);
	assert.equal(parsed.files[0]?.size, 3);
	assert.equal(parsed.files[1]?.size, 4);

	const putsBefore = bucket.count("put");
	const second = await syncAssetIndex(env);
	assert.deepEqual(second, { count: 2, updated: false });
	assert.equal(bucket.count("put"), putsBefore);
});
