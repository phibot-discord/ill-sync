import { isAliasProxyPath } from "./alias-proxy.ts";
import { syncAssetIndex } from "./asset-index.ts";
import { chartTagProxyUrl, DEFAULT_CHART_TAG_API } from "./chart-tag-proxy.ts";
import { type Env, errText } from "./env.ts";
import { isKvProxyPath, proxyKv } from "./kv-proxy.ts";
import {
	proxyAlias,
	proxyChartTag,
	proxyPhira,
	proxyTap,
	readBodyCapped,
} from "./proxy.ts";
import { bearerAuthorized, proxyAuthorized } from "./proxy-auth.ts";
import { publicIllState, publicInfoState } from "./state.ts";
import { loadIllState, loadInfoState, syncIlls, syncInfo } from "./sync.ts";
import { forwardUnpack } from "./unpack-trigger.ts";

const NO_STORE = { "cache-control": "no-store" };
const MAX_UNPACK_BODY_BYTES = 1 * 1024 * 1024;

function chartTagApi(env: Env): string {
	return env.CHART_TAG_API?.trim() || DEFAULT_CHART_TAG_API;
}

async function syncAll(env: Env, force: boolean) {
	let info: ReturnType<typeof publicInfoState> | { lastError: string };
	let ill: ReturnType<typeof publicIllState> | { lastError: string };
	let assetIndex:
		| { count: number; updated: boolean; skipped?: boolean }
		| { lastError: string };
	let changed = false;
	try {
		const infoState = await syncInfo(env, { force });
		if ((infoState.lastRun?.copied ?? 0) > 0) changed = true;
		info = publicInfoState(infoState);
	} catch (err) {
		info = { lastError: errText(err) };
	}
	try {
		const illState = await syncIlls(env, { force });
		if ((illState.lastRun?.copied ?? 0) > 0) changed = true;
		ill = publicIllState(illState);
	} catch (err) {
		ill = { lastError: errText(err) };
	}
	try {
		assetIndex = await syncAssetIndex(env, { force, changed });
	} catch (err) {
		assetIndex = { lastError: errText(err) };
	}
	return { info, ill, assetIndex };
}

export default {
	async scheduled(_controller: { cron: string }, env: Env) {
		const { info, ill, assetIndex } = await syncAll(env, false);
		console.log("info-sync", JSON.stringify(info));
		console.log("ill-sync", JSON.stringify(ill));
		console.log("asset-index", JSON.stringify(assetIndex));
		if (env.UNPACK_URL?.trim()) {
			try {
				const unpacked = await forwardUnpack(env, '{"check":true}');
				console.log("unpack", unpacked.status, await unpacked.text());
			} catch (err) {
				console.log("unpack", JSON.stringify({ lastError: errText(err) }));
			}
		}
	},

	async fetch(req: Request, env: Env): Promise<Response> {
		const url = new URL(req.url);
		const api = chartTagApi(env);
		const isKv = isKvProxyPath(req.method, url.pathname);
		const isProxy =
			url.pathname === "/tap-proxy" ||
			url.pathname === "/phira-proxy" ||
			isKv ||
			Boolean(chartTagProxyUrl(req.method, url.pathname, api)) ||
			isAliasProxyPath(req.method, url.pathname);
		if (isProxy) {
			const secret = isKv
				? env.KV_PROXY_SECRET || env.PROXY_SECRET
				: env.PROXY_SECRET;
			if (!proxyAuthorized(req.headers, secret)) {
				return new Response("unauthorized", { status: 401, headers: NO_STORE });
			}
			const proxied =
				(await proxyKv(req, env)) ??
				(await proxyTap(req)) ??
				(await proxyPhira(req)) ??
				(await proxyChartTag(req, api)) ??
				(await proxyAlias(req, api));
			if (proxied) return proxied;
		}
		const secrets = [env.SYNC_SECRET, env.UNPACK_SECRET];
		if (!bearerAuthorized(req.headers.get("authorization"), secrets)) {
			return new Response("not found", { status: 404, headers: NO_STORE });
		}
		if (req.method === "GET" && url.pathname === "/") {
			return Response.json(publicIllState((await loadIllState(env)).state), {
				headers: NO_STORE,
			});
		}
		if (req.method === "GET" && url.pathname === "/info") {
			return Response.json(publicInfoState((await loadInfoState(env)).state), {
				headers: NO_STORE,
			});
		}
		if (req.method === "POST" && url.pathname === "/unpack") {
			const raw = await readBodyCapped(req, MAX_UNPACK_BODY_BYTES);
			if (raw === "large") {
				return Response.json(
					{ error: "body too large" },
					{ status: 413, headers: NO_STORE },
				);
			}
			return forwardUnpack(env, new TextDecoder().decode(raw));
		}
		if (req.method === "POST" && url.pathname === "/sync") {
			return Response.json(await syncAll(env, true), { headers: NO_STORE });
		}
		return new Response("not found", { status: 404, headers: NO_STORE });
	},
};
