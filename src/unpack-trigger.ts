export type UnpackEnv = {
	UNPACK_URL?: string;
	UNPACK_SECRET?: string;
	SYNC_SECRET?: string;
};

const NULL_BODY = new Set([204, 205, 304]);
const MAX_UNPACK_RESPONSE_BYTES = 1 * 1024 * 1024;

function validUnpackUrl(raw: string): string | undefined {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:") return undefined;
	if (url.username || url.password) return undefined;
	return url.href;
}

async function readResponseTextCapped(
	res: Response,
	maxBytes: number,
): Promise<string> {
	const declared = Number(res.headers.get("content-length") ?? "");
	if (Number.isFinite(declared) && declared > maxBytes) {
		await res.body?.cancel().catch(() => undefined);
		throw new Error("unpack response too large");
	}
	if (!res.body) return "";
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel().catch(() => undefined);
			throw new Error("unpack response too large");
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.byteLength;
	}
	return new TextDecoder().decode(out);
}

export async function forwardUnpack(
	env: UnpackEnv,
	body: string,
	fetchImpl: typeof fetch = fetch,
): Promise<Response> {
	const rawDest = env.UNPACK_URL?.trim();
	if (!rawDest) {
		return Response.json(
			{ skipped: true, reason: "UNPACK_URL unset" },
			{ headers: { "cache-control": "no-store" } },
		);
	}
	const dest = validUnpackUrl(rawDest);
	if (!dest) {
		return Response.json(
			{ error: "invalid UNPACK_URL" },
			{ status: 500, headers: { "cache-control": "no-store" } },
		);
	}
	const secret = (env.UNPACK_SECRET || env.SYNC_SECRET || "").trim();
	try {
		const res = await fetchImpl(dest, {
			method: "POST",
			redirect: "manual",
			headers: {
				"content-type": "application/json",
				"x-phi-proxy-key": secret,
			},
			body: body || "{}",
			signal: AbortSignal.timeout(10_000),
		});
		const headers = {
			"content-type": res.headers.get("content-type") || "application/json",
			"cache-control": "no-store",
		};
		if (NULL_BODY.has(res.status)) {
			await res.body?.cancel().catch(() => undefined);
			return new Response(null, { status: res.status, headers });
		}
		const text = await readResponseTextCapped(res, MAX_UNPACK_RESPONSE_BYTES);
		return new Response(text, { status: res.status, headers });
	} catch (err) {
		return Response.json(
			{ error: err instanceof Error ? err.message : String(err) },
			{ status: 504, headers: { "cache-control": "no-store" } },
		);
	}
}
