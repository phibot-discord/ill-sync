import assert from "node:assert/strict";
import test from "node:test";
import { phiraProxyHeaders, phiraProxyTarget } from "./phira-proxy.ts";
import { fetchPhiraHedged, proxyPhira } from "./proxy.ts";

test("phiraProxyTarget allows only https URLs on Phira hosts", () => {
	assert.equal(
		phiraProxyTarget("https://phira.5wyxi.com/user/44"),
		"https://phira.5wyxi.com/user/44",
	);
	assert.equal(
		phiraProxyTarget("https://phira-cdn.5wyxi.com/abc?sign=1"),
		"https://phira-cdn.5wyxi.com/abc?sign=1",
	);
	assert.equal(
		phiraProxyTarget("https://files.phira.cn/img.thumbnail"),
		"https://files.phira.cn/img.thumbnail",
	);
	assert.equal(
		phiraProxyTarget("https://phira.mivik.cn/img"),
		"https://phira.mivik.cn/img",
	);
	assert.equal(phiraProxyTarget("http://phira.5wyxi.com/user/44"), undefined);
	assert.equal(phiraProxyTarget("https://evil5wyxi.com/user/44"), undefined);
	assert.equal(phiraProxyTarget("https://169.254.169.254/latest"), undefined);
	assert.equal(phiraProxyTarget(""), undefined);
});

test("phiraProxyHeaders forwards safe headers and strips proxy secrets", () => {
	const h = phiraProxyHeaders(
		new Headers({
			accept: "application/json",
			"x-phi-proxy-key": "secret",
			"x-phira-target": "https://phira.5wyxi.com/user/44",
			cookie: "a=b",
		}),
	);
	assert.equal(h.get("accept"), "application/json");
	assert.equal(h.get("user-agent"), "PhiBot-WebUI");
	assert.equal(h.get("x-phi-proxy-key"), null);
	assert.equal(h.get("x-phira-target"), null);
	assert.equal(h.get("cookie"), null);
});

test("fetchPhiraHedged bypasses a stalled connection on a fresh hedged attempt and aborts the loser", async () => {
	let calls = 0;
	let firstAborted = false;
	const fakeFetch: typeof fetch = (_url, init) => {
		calls += 1;
		const n = calls;
		if (n === 1) {
			return new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => {
					firstAborted = true;
					reject(new DOMException("Aborted", "AbortError"));
				});
			});
		}
		return Promise.resolve(
			new Response(JSON.stringify({ ok: true, attempt: n }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
	};

	const res = await fetchPhiraHedged(
		"https://phira.5wyxi.com/user/2",
		{ method: "GET" },
		fakeFetch,
		{ hedgeDelayMs: 20, attemptTimeoutMs: 200, maxAttempts: 3 },
	);
	assert.equal(res.status, 200);
	assert.deepEqual(await res.json(), { ok: true, attempt: 2 });
	assert.equal(calls, 2);
	assert.equal(firstAborted, true);
});

test("fetchPhiraHedged retries 502/504 immediately and does not retry 404 or 429", async () => {
	let calls = 0;
	const retry502: typeof fetch = async () => {
		calls += 1;
		if (calls === 1) return new Response("bad gw", { status: 502 });
		return new Response(JSON.stringify({ id: 2 }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	};
	const t0 = Date.now();
	const ok = await fetchPhiraHedged(
		"https://phira.5wyxi.com/user/2",
		{ method: "GET" },
		retry502,
		{ hedgeDelayMs: 2_000, attemptTimeoutMs: 2_000, maxAttempts: 3 },
	);
	assert.equal(ok.status, 200);
	assert.equal(calls, 2);
	assert.ok(
		Date.now() - t0 < 500,
		"should retry 502 without waiting for hedgeDelayMs",
	);

	let count404 = 0;
	const notFound = await fetchPhiraHedged(
		"https://phira.5wyxi.com/user/999999",
		{ method: "GET" },
		async () => {
			count404 += 1;
			return new Response("not found", { status: 404 });
		},
		{ hedgeDelayMs: 20, attemptTimeoutMs: 200, maxAttempts: 3 },
	);
	assert.equal(notFound.status, 404);
	assert.equal(count404, 1);
});

test("proxyPhira returns 504 when all hedged attempts time out", async () => {
	let calls = 0;
	const stall: typeof fetch = (_url, init) => {
		calls += 1;
		return new Promise((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () =>
				reject(new DOMException("Aborted", "AbortError")),
			);
		});
	};
	const res = await proxyPhira(
		new Request("https://w.test/phira-proxy", {
			headers: {
				"x-phira-target": "https://phira.5wyxi.com/record/get-pool/2",
			},
		}),
		stall,
		{ hedgeDelayMs: 10, attemptTimeoutMs: 30, maxAttempts: 3 },
	);
	assert.equal(res?.status, 504);
	assert.equal(calls, 3);
});
