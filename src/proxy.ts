import { aliasProxyTarget, isAliasProxyPath } from "./alias-proxy.ts";
import { chartTagProxyUrl } from "./chart-tag-proxy.ts";
import { errText } from "./env.ts";
import { phiraProxyHeaders, phiraProxyTarget } from "./phira-proxy.ts";
import { tapProxyHeaders, tapProxyTarget } from "./tap-proxy.ts";

export const TAP_TIMEOUT_MS = 45_000;
export const PHIRA_HEDGE_DELAY_MS = 4_000;
export const PHIRA_ATTEMPT_TIMEOUT_MS = 12_000;
export const PHIRA_MAX_ATTEMPTS = 3;
const PHIRA_MAX_REDIRECTS = 3;
const RETRYABLE_UPSTREAM_STATUS = new Set([502, 503, 504]);
/** phib19 answers within ~1–8 s but can stream a body for 10–30 s more; only the headers are timed */
export const PHIB19_TIMEOUT_MS = 25_000;
const UA = "phi-ill-sync";
const NULL_BODY = new Set([204, 205, 304]);
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_TAP_BODY_BYTES = 16 * 1024 * 1024;
const MAX_CHART_TAG_BODY_BYTES = 1 * 1024 * 1024;
/** Ask phib19 for brotli whatever the client sent (a cold b30Analysis is ~156 KB, ~11 KB compressed); relay() passes it through */
export const UPSTREAM_ACCEPT_ENCODING = "br, gzip";

type Fetch = typeof fetch;

export async function readBodyCapped(
	req: Request,
	maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | "large"> {
	const declared = Number(req.headers.get("content-length") ?? "");
	if (Number.isFinite(declared) && declared > maxBytes) {
		await req.body?.cancel().catch(() => undefined);
		return "large";
	}
	if (!req.body) return new Uint8Array(0);
	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel().catch(() => undefined);
			return "large";
		}
		chunks.push(value);
	}
	if (total === 0) return new Uint8Array(0);
	if (chunks.length === 1 && chunks[0]!.buffer instanceof ArrayBuffer) {
		return chunks[0] as Uint8Array<ArrayBuffer>;
	}
	const out = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.byteLength;
	}
	return out;
}

/** Times out only the wait for headers, then the body streams; GET/HEAD retry once after a connection error, never after a timeout */
export async function fetchUpstream(
	url: string,
	init: RequestInit,
	timeoutMs: number,
	fetchImpl: Fetch = fetch,
): Promise<Response> {
	const method = (init.method || "GET").toUpperCase();
	const attempts = method === "GET" || method === "HEAD" ? 2 : 1;
	for (let attempt = 1; ; attempt++) {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), timeoutMs);
		try {
			return await fetchImpl(url, {
				redirect: "manual",
				...init,
				signal: ctrl.signal,
			});
		} catch (err) {
			if (ctrl.signal.aborted)
				throw new Error(
					`upstream sent no response headers within ${timeoutMs} ms`,
				);
			if (attempt >= attempts) throw err;
		} finally {
			clearTimeout(timer);
		}
	}
}

/**
 * Upstream status and body with content-type, etag, last-modified, content-encoding and, for identity bodies, content-length
 * Keeping Content-Encoding lets the Workers runtime pass the body through compressed (it re-encodes only if the client needs it)
 */
export function relay(
	res: Response,
	fallbackType: string,
	opts: { forwardLocation?: boolean } = {},
): Response {
	const headers = new Headers({
		"content-type": res.headers.get("content-type") || fallbackType,
		"cache-control": "no-store",
	});
	for (const name of ["etag", "last-modified"]) {
		const value = res.headers.get(name);
		if (value) headers.set(name, value);
	}
	if (res.status === 429 || res.status === 503) {
		const retryAfter = res.headers.get("retry-after");
		if (retryAfter) headers.set("retry-after", retryAfter);
	}
	if (opts.forwardLocation && REDIRECT_STATUS.has(res.status)) {
		const loc = res.headers.get("location");
		if (loc) headers.set("location", loc);
	}
	const nullBody = NULL_BODY.has(res.status);
	const encoding =
		res.headers.get("content-encoding")?.trim().toLowerCase() || "identity";
	if (encoding !== "identity" && !nullBody)
		headers.set("content-encoding", encoding);
	const length = res.headers.get("content-length");
	if (!nullBody && encoding === "identity" && length && /^\d+$/.test(length)) {
		headers.set("content-length", length);
	}
	if (nullBody) void res.body?.cancel().catch(() => undefined);
	return new Response(nullBody ? null : res.body, {
		status: res.status,
		headers,
	});
}

function failed(err: unknown): Response {
	return Response.json(
		{ error: errText(err) },
		{ status: 504, headers: { "cache-control": "no-store" } },
	);
}

export type HedgeOpts = {
	hedgeDelayMs?: number;
	attemptTimeoutMs?: number;
	maxAttempts?: number;
};

/**
 * Races up to `maxAttempts` GET/HEAD upstream fetches with staggered starts (`hedgeDelayMs`),
 * so a stalled TCP flow into CN is bypassed on a fresh connection instead of hanging for a minute.
 */
export async function fetchPhiraHedged(
	url: string,
	init: RequestInit,
	fetchImpl: Fetch = fetch,
	opts: HedgeOpts = {},
): Promise<Response> {
	const hedgeDelayMs = opts.hedgeDelayMs ?? PHIRA_HEDGE_DELAY_MS;
	const attemptTimeoutMs = opts.attemptTimeoutMs ?? PHIRA_ATTEMPT_TIMEOUT_MS;
	const maxAttempts = Math.max(1, opts.maxAttempts ?? PHIRA_MAX_ATTEMPTS);

	return new Promise<Response>((resolve, reject) => {
		let settled = false;
		let started = 0;
		let finished = 0;
		let lastErr: unknown = new Error(
			`upstream sent no response headers within ${attemptTimeoutMs} ms`,
		);
		let lastRetryableStatus: number | undefined;
		let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
		const controllers = new Set<AbortController>();
		const attemptTimers = new Set<ReturnType<typeof setTimeout>>();

		const cleanup = (winnerCtrl?: AbortController) => {
			if (hedgeTimer !== undefined) {
				clearTimeout(hedgeTimer);
				hedgeTimer = undefined;
			}
			for (const t of attemptTimers) clearTimeout(t);
			attemptTimers.clear();
			for (const c of controllers) {
				if (c !== winnerCtrl) c.abort();
			}
			controllers.clear();
		};

		const maybeFailAll = () => {
			if (settled) return;
			if (finished >= maxAttempts) {
				settled = true;
				cleanup();
				if (lastRetryableStatus !== undefined) {
					resolve(
						Response.json(
							{ error: `upstream returned ${lastRetryableStatus}` },
							{ status: lastRetryableStatus },
						),
					);
				} else {
					reject(lastErr);
				}
			}
		};

		const scheduleNext = () => {
			if (settled || started >= maxAttempts) return;
			if (hedgeTimer !== undefined) clearTimeout(hedgeTimer);
			hedgeTimer = setTimeout(() => {
				hedgeTimer = undefined;
				launchAttempt();
			}, hedgeDelayMs);
		};

		const launchAttempt = () => {
			if (settled || started >= maxAttempts) return;
			started += 1;
			if (started < maxAttempts) scheduleNext();

			const ctrl = new AbortController();
			controllers.add(ctrl);
			const timer = setTimeout(() => {
				attemptTimers.delete(timer);
				ctrl.abort();
			}, attemptTimeoutMs);
			attemptTimers.add(timer);

			const clearAttemptTimer = () => {
				clearTimeout(timer);
				attemptTimers.delete(timer);
			};

			fetchImpl(url, {
				redirect: "manual",
				...init,
				signal: ctrl.signal,
			}).then(
				(res) => {
					clearAttemptTimer();
					if (settled) {
						void res.body?.cancel().catch(() => undefined);
						return;
					}
					if (RETRYABLE_UPSTREAM_STATUS.has(res.status)) {
						lastRetryableStatus = res.status;
						void res.body?.cancel().catch(() => undefined);
						controllers.delete(ctrl);
						finished += 1;
						if (started < maxAttempts) launchAttempt();
						else maybeFailAll();
						return;
					}
					settled = true;
					cleanup(ctrl);
					resolve(res);
				},
				(err) => {
					clearAttemptTimer();
					controllers.delete(ctrl);
					if (settled) return;
					lastErr = ctrl.signal.aborted
						? new Error(
								`upstream sent no response headers within ${attemptTimeoutMs} ms`,
							)
						: err;
					finished += 1;
					if (started < maxAttempts) launchAttempt();
					else maybeFailAll();
				},
			);
		};

		launchAttempt();
	});
}

export async function proxyPhira(
	req: Request,
	fetchImpl: Fetch = fetch,
	opts: HedgeOpts = {},
): Promise<Response | undefined> {
	if (new URL(req.url).pathname !== "/phira-proxy") return;
	if (req.method !== "GET" && req.method !== "HEAD") {
		return new Response("method not allowed", { status: 405 });
	}
	let current = phiraProxyTarget(req.headers.get("x-phira-target"));
	if (!current) return new Response("not found", { status: 404 });
	const headers = phiraProxyHeaders(req.headers);
	try {
		for (let hop = 0; hop <= PHIRA_MAX_REDIRECTS; hop++) {
			const res = await fetchPhiraHedged(
				current,
				{ method: req.method, headers },
				fetchImpl,
				opts,
			);
			if (REDIRECT_STATUS.has(res.status)) {
				const loc = res.headers.get("location");
				await res.body?.cancel().catch(() => undefined);
				if (!loc) {
					return new Response("bad gateway", {
						status: 502,
						headers: { "cache-control": "no-store" },
					});
				}
				let resolved: string;
				try {
					resolved = new URL(loc, current).href;
				} catch {
					return new Response("bad gateway", {
						status: 502,
						headers: { "cache-control": "no-store" },
					});
				}
				const next = phiraProxyTarget(resolved);
				if (!next) {
					return new Response("bad gateway", {
						status: 502,
						headers: { "cache-control": "no-store" },
					});
				}
				current = next;
				continue;
			}
			return relay(res, "application/octet-stream");
		}
		return new Response("bad gateway", {
			status: 502,
			headers: { "cache-control": "no-store" },
		});
	} catch (err) {
		return failed(err);
	}
}

export async function proxyTap(
	req: Request,
	fetchImpl: Fetch = fetch,
): Promise<Response | undefined> {
	if (new URL(req.url).pathname !== "/tap-proxy") return;
	const dest = tapProxyTarget(req.headers.get("x-tap-target"));
	if (!dest)
		return new Response("not found", {
			status: 404,
			headers: { "cache-control": "no-store" },
		});
	let body: Uint8Array<ArrayBuffer> | undefined;
	if (req.method !== "GET" && req.method !== "HEAD") {
		const raw = await readBodyCapped(req, MAX_TAP_BODY_BYTES);
		if (raw === "large") {
			return Response.json(
				{ error: "body too large" },
				{ status: 413, headers: { "cache-control": "no-store" } },
			);
		}
		body = raw;
	}
	try {
		const res = await fetchUpstream(
			dest,
			{ method: req.method, headers: tapProxyHeaders(req.headers), body },
			TAP_TIMEOUT_MS,
			fetchImpl,
		);
		return relay(res, "application/octet-stream", { forwardLocation: true });
	} catch (err) {
		return failed(err);
	}
}

export async function proxyChartTag(
	req: Request,
	origin: string,
	fetchImpl: Fetch = fetch,
): Promise<Response | undefined> {
	const dest = chartTagProxyUrl(req.method, new URL(req.url).pathname, origin);
	if (!dest) return;
	const headers: Record<string, string> = {
		Accept: "application/json",
		"Accept-Encoding": UPSTREAM_ACCEPT_ENCODING,
		"User-Agent": UA,
	};
	let body: string | undefined;
	if (req.method === "POST") {
		headers["Content-Type"] = "application/json";
		const raw = await readBodyCapped(req, MAX_CHART_TAG_BODY_BYTES);
		if (raw === "large") {
			return Response.json(
				{ error: "body too large" },
				{ status: 413, headers: { "cache-control": "no-store" } },
			);
		}
		body = new TextDecoder().decode(raw);
	} else {
		const tag = req.headers.get("if-none-match");
		if (tag) headers["If-None-Match"] = tag;
	}
	try {
		const res = await fetchUpstream(
			dest,
			{ method: req.method, headers, body },
			PHIB19_TIMEOUT_MS,
			fetchImpl,
		);
		return relay(res, "application/json");
	} catch (err) {
		return failed(err);
	}
}

export async function proxyAlias(
	req: Request,
	origin: string,
	fetchImpl: Fetch = fetch,
): Promise<Response | undefined> {
	const url = new URL(req.url);
	if (!isAliasProxyPath(req.method, url.pathname)) return;
	const target = aliasProxyTarget(url, origin);
	if (!target) return;
	if (!target.ok)
		return Response.json(
			{ error: target.error },
			{ status: 400, headers: { "cache-control": "no-store" } },
		);
	const headers: Record<string, string> = {
		Accept: "application/json",
		"Accept-Encoding": UPSTREAM_ACCEPT_ENCODING,
		"User-Agent": UA,
	};
	const tag = req.headers.get("if-none-match");
	if (tag) headers["If-None-Match"] = tag;
	try {
		const res = await fetchUpstream(
			target.url,
			{ headers },
			PHIB19_TIMEOUT_MS,
			fetchImpl,
		);
		if (
			res.status !== 304 &&
			!/\bjson\b/i.test(res.headers.get("content-type") || "")
		) {
			await res.body?.cancel().catch(() => {});
			return Response.json(
				{ error: "upstream", status: res.status },
				{ status: 502, headers: { "cache-control": "no-store" } },
			);
		}
		return relay(res, "application/json");
	} catch (err) {
		return failed(err);
	}
}
