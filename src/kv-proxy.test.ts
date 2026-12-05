import assert from "node:assert/strict";
import test from "node:test";
import type { KVGetOptions, KVNamespace } from "./env.ts";
import worker from "./index.ts";
import { KV_PROXY_MARKER } from "./kv-proxy.ts";
import { FakeBucket, testEnv } from "./test-fakes.ts";

class FakeKv implements KVNamespace {
	data = new Map<string, { value: string; ttl?: number; metadata?: unknown }>();
	getOpts: KVGetOptions[] = [];

	get(key: string, options?: KVGetOptions): Promise<string | null>;
	get(
		keys: string[],
		options: KVGetOptions,
	): Promise<Map<string, string | null>>;
	async get(key: string | string[], options?: KVGetOptions) {
		if (options !== undefined) this.getOpts.push(options);
		if (Array.isArray(key)) {
			const out = new Map<string, string | null>();
			for (const k of key) out.set(k, this.data.get(k)?.value ?? null);
			return out;
		}
		return this.data.get(key)?.value ?? null;
	}

	async put(
		key: string,
		value: string,
		options?: { expirationTtl?: number; metadata?: unknown },
	) {
		this.data.set(key, {
			value,
			ttl: options?.expirationTtl,
			metadata: options?.metadata,
		});
	}

	async delete(key: string) {
		this.data.delete(key);
	}

	async list(options?: { prefix?: string; cursor?: string; limit?: number }) {
		const prefix = options?.prefix ?? "";
		const keys = [...this.data.entries()]
			.filter(([k]) => k.startsWith(prefix))
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([name, entry]) => ({
				name,
				...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
			}));
		return { keys, list_complete: true };
	}
}

function kvEnv(kv?: KVNamespace) {
	return testEnv(new FakeBucket(), {
		PROXY_SECRET: "secret",
		KV: kv,
	});
}

const call = (path: string, init: RequestInit, e: ReturnType<typeof kvEnv>) =>
	worker.fetch(new Request(`https://sync.phibot.dev${path}`, init), e);

test("KV gateway requires PROXY_SECRET and marks every response with x-phi-kv: 1", async () => {
	const kv = new FakeKv();
	const e = kvEnv(kv);
	const unauth = await call("/kv/get?k=phi:a", {}, e);
	assert.equal(unauth.status, 401);
	const headers = { "x-phi-proxy-key": "secret" };

	// Missing key returns 404 WITH x-phi-kv: 1 marker
	const miss = await call("/kv/get?k=phi:a", { headers }, e);
	assert.equal(miss.status, 404);
	assert.equal(miss.headers.get(KV_PROXY_MARKER), "1");

	// PUT with ttl and base64url metadata
	const meta = btoa(JSON.stringify({ rks: 16.5 }))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
	const put = await call(
		"/kv/put?k=phi:a&ttl=120",
		{
			method: "PUT",
			headers: { ...headers, "x-kv-meta": meta },
			body: '{"d":"hello"}',
		},
		e,
	);
	assert.equal(put.status, 204);
	assert.equal(put.headers.get(KV_PROXY_MARKER), "1");
	assert.deepEqual(kv.data.get("phi:a"), {
		value: '{"d":"hello"}',
		ttl: 120,
		metadata: { rks: 16.5 },
	});

	// GET returns raw value
	const got = await call("/kv/get?k=phi:a", { headers }, e);
	assert.equal(got.status, 200);
	assert.equal(got.headers.get(KV_PROXY_MARKER), "1");
	assert.equal(await got.text(), '{"d":"hello"}');

	// GET with cacheTtl forwards edge cacheTtl option
	const gotTtl = await call("/kv/get?k=phi:a&cacheTtl=300", { headers }, e);
	assert.equal(gotTtl.status, 200);
	assert.deepEqual(kv.getOpts.at(-1), { type: "text", cacheTtl: 300 });

	// MGET batches multiple keys and forwards optional cacheTtl
	await kv.put("phi:b", '{"d":"world"}');
	const mget = await call(
		"/kv/mget",
		{
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify({
				keys: ["phi:a", "phi:b", "phi:missing"],
				cacheTtl: 600,
			}),
		},
		e,
	);
	assert.equal(mget.status, 200);
	assert.deepEqual(kv.getOpts.at(-1), { type: "text", cacheTtl: 600 });
	assert.deepEqual(await mget.json(), {
		values: {
			"phi:a": '{"d":"hello"}',
			"phi:b": '{"d":"world"}',
			"phi:missing": null,
		},
	});

	// LIST returns keys with metadata
	const listed = await call("/kv/list?prefix=phi:", { headers }, e);
	assert.equal(listed.status, 200);
	assert.deepEqual(await listed.json(), {
		keys: [{ name: "phi:a", metadata: { rks: 16.5 } }, { name: "phi:b" }],
	});

	// DELETE removes key
	const del = await call("/kv/del?k=phi:a", { method: "DELETE", headers }, e);
	assert.equal(del.status, 204);
	assert.equal(kv.data.has("phi:a"), false);
});

test("KV gateway rejects invalid TTL, bad metadata, and missing KV binding", async () => {
	const headers = { "x-phi-proxy-key": "secret" };
	const noKv = await call("/kv/get?k=phi:a", { headers }, kvEnv(undefined));
	assert.equal(noKv.status, 503);
	assert.equal(noKv.headers.get(KV_PROXY_MARKER), "1");

	const e = kvEnv(new FakeKv());
	assert.equal(
		(
			await call(
				"/kv/put?k=phi:a&ttl=10",
				{ method: "PUT", headers, body: "x" },
				e,
			)
		).status,
		400,
	);
	assert.equal(
		(
			await call(
				"/kv/put?k=phi:a",
				{
					method: "PUT",
					headers: { ...headers, "x-kv-meta": "!!!" },
					body: "x",
				},
				e,
			)
		).status,
		400,
	);
});
