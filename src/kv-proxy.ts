import type { Env, KVGetOptions } from "./env.ts";
import { readBodyCapped } from "./proxy.ts";

/** Identifies a genuine KV gateway response (distinguishes a missing KV key from an unrouted 404) */
export const KV_PROXY_MARKER = "x-phi-kv";
const KV_META_HEADER = "x-kv-meta";
const MAX_KEY_BYTES = 512;
const MAX_META_BYTES = 1024;
const MAX_MGET_KEYS = 32;
const MAX_MGET_BODY_BYTES = 64 * 1024;
const MAX_VALUE_BYTES = 25 * 1024 * 1024;
const MIN_TTL_SEC = 60;
const MAX_TTL_SEC = 2_147_483_647;
const MAX_CACHE_TTL_SEC = 86_400;

function parseCacheTtl(raw: unknown): number | undefined {
	if (raw == null || raw === "") return undefined;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < MIN_TTL_SEC) return undefined;
	return Math.min(n, MAX_CACHE_TTL_SEC);
}

function getOptions(cacheTtl: number | undefined): KVGetOptions {
	return cacheTtl ? { type: "text", cacheTtl } : "text";
}

const utf8Bytes = (s: string) => new TextEncoder().encode(s).byteLength;

export function isKvProxyPath(method: string, pathname: string): boolean {
	if (method === "GET" && (pathname === "/kv/get" || pathname === "/kv/list")) {
		return true;
	}
	if (method === "POST" && pathname === "/kv/mget") return true;
	if (method === "PUT" && pathname === "/kv/put") return true;
	if (method === "DELETE" && pathname === "/kv/del") return true;
	return false;
}

function kvHeaders(extra: Record<string, string> = {}): Record<string, string> {
	return {
		[KV_PROXY_MARKER]: "1",
		"Cache-Control": "no-store",
		...extra,
	};
}

function kvError(status: number, error: string): Response {
	return Response.json({ error }, { status, headers: kvHeaders() });
}

function validKey(raw: string | null): string | undefined {
	if (!raw || raw === "." || raw === ".." || utf8Bytes(raw) > MAX_KEY_BYTES)
		return undefined;
	return raw;
}

function decodeBase64UrlJson(raw: string): unknown | undefined {
	try {
		const b64 = raw.replace(/-/g, "+").replace(/_/g, "/");
		const pad = (4 - (b64.length % 4)) % 4;
		const bin = atob(`${b64}${"=".repeat(pad)}`);
		if (bin.length > MAX_META_BYTES) return undefined;
		const bytes = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		return undefined;
	}
}

export async function proxyKv(
	req: Request,
	env: Env,
): Promise<Response | undefined> {
	const url = new URL(req.url);
	if (!isKvProxyPath(req.method, url.pathname)) return undefined;
	if (!env.KV) return kvError(503, "kv unavailable");

	try {
		if (req.method === "GET" && url.pathname === "/kv/get") {
			const key = validKey(url.searchParams.get("k"));
			if (!key) return kvError(400, "invalid key");
			const cacheTtl = parseCacheTtl(url.searchParams.get("cacheTtl"));
			const val = await env.KV.get(key, getOptions(cacheTtl));
			if (val === null) {
				return new Response(null, { status: 404, headers: kvHeaders() });
			}
			return new Response(val, {
				status: 200,
				headers: kvHeaders({ "Content-Type": "text/plain; charset=utf-8" }),
			});
		}

		if (req.method === "POST" && url.pathname === "/kv/mget") {
			const rawBody = await readBodyCapped(req, MAX_MGET_BODY_BYTES);
			if (rawBody === "large") return kvError(413, "body too large");
			let parsed: unknown;
			try {
				parsed = JSON.parse(new TextDecoder().decode(rawBody));
			} catch {
				return kvError(400, "invalid json");
			}
			const bodyObj = parsed as { keys?: unknown; cacheTtl?: unknown };
			const keys = bodyObj?.keys;
			if (
				!Array.isArray(keys) ||
				keys.length === 0 ||
				keys.length > MAX_MGET_KEYS ||
				!keys.every(
					(k): k is string => typeof k === "string" && Boolean(validKey(k)),
				)
			) {
				return kvError(400, "invalid keys");
			}
			const cacheTtl = parseCacheTtl(bodyObj?.cacheTtl);
			const opts = getOptions(cacheTtl);
			const uniqueKeys = [...new Set(keys)];
			const values: Record<string, string | null> = Object.create(null);
			const bulk = await env.KV.get(uniqueKeys, opts);
			if (bulk instanceof Map) {
				for (const k of uniqueKeys) values[k] = bulk.get(k) ?? null;
			} else {
				const results = await Promise.all(
					uniqueKeys.map(
						async (k) => [k, await env.KV?.get(k, opts)] as const,
					),
				);
				for (const [k, v] of results) values[k] = v ?? null;
			}
			return Response.json({ values }, { status: 200, headers: kvHeaders() });
		}

		if (req.method === "PUT" && url.pathname === "/kv/put") {
			const key = validKey(url.searchParams.get("k"));
			if (!key) return kvError(400, "invalid key");
			const rawTtl = url.searchParams.get("ttl");
			let expirationTtl: number | undefined;
			if (rawTtl !== null && rawTtl !== "") {
				const n = Number(rawTtl);
				if (!Number.isInteger(n) || n < MIN_TTL_SEC || n > MAX_TTL_SEC) {
					return kvError(400, "invalid ttl");
				}
				expirationTtl = n;
			}
			const rawMeta = req.headers.get(KV_META_HEADER);
			let metadata: unknown;
			if (rawMeta !== null && rawMeta !== "") {
				metadata = decodeBase64UrlJson(rawMeta);
				if (metadata === undefined) return kvError(400, "invalid metadata");
			}
			const rawValue = await readBodyCapped(req, MAX_VALUE_BYTES);
			if (rawValue === "large") return kvError(413, "value too large");
			const value = new TextDecoder().decode(rawValue);
			const opts: { expirationTtl?: number; metadata?: unknown } = {};
			if (expirationTtl !== undefined) opts.expirationTtl = expirationTtl;
			if (metadata !== undefined) opts.metadata = metadata;
			await env.KV.put(key, value, opts);
			return new Response(null, { status: 204, headers: kvHeaders() });
		}

		if (req.method === "DELETE" && url.pathname === "/kv/del") {
			const key = validKey(url.searchParams.get("k"));
			if (!key) return kvError(400, "invalid key");
			await env.KV.delete(key);
			return new Response(null, { status: 204, headers: kvHeaders() });
		}

		if (req.method === "GET" && url.pathname === "/kv/list") {
			const prefix = url.searchParams.get("prefix") ?? "";
			if (utf8Bytes(prefix) > MAX_KEY_BYTES) {
				return kvError(400, "invalid prefix");
			}
			const cursor = url.searchParams.get("cursor") || undefined;
			const page = await env.KV.list({
				...(prefix ? { prefix } : {}),
				...(cursor ? { cursor } : {}),
				limit: 1000,
			});
			return Response.json(
				{
					keys: page.keys.map((k) => ({
						name: k.name,
						...(k.metadata !== undefined ? { metadata: k.metadata } : {}),
					})),
					...(page.list_complete ? {} : { cursor: page.cursor }),
				},
				{ status: 200, headers: kvHeaders() },
			);
		}
	} catch (err) {
		console.error(
			"kv-proxy error",
			err instanceof Error ? err.name : "error",
		);
		return kvError(502, "kv error");
	}

	return undefined;
}
