const PHIRA_HOST =
	/(?:^|\.)5wyxi\.com$|(?:^|\.)phira\.cn$|(?:^|\.)phira\.moe$|(?:^|\.)mivik\.cn$/i;

export function phiraProxyTarget(
	raw: string | null | undefined,
): string | undefined {
	if (!raw) return;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return;
	}
	if (url.protocol !== "https:") return;
	if (url.username || url.password || url.port) return;
	if (!PHIRA_HOST.test(url.hostname)) return;
	return url.href;
}

export function phiraProxyHeaders(req: Headers): Headers {
	const headers = new Headers();
	for (const name of [
		"accept",
		"accept-encoding",
		"if-none-match",
		"user-agent",
	]) {
		const value = req.get(name);
		if (value) headers.set(name, value);
	}
	if (!headers.has("user-agent")) headers.set("user-agent", "PhiBot-WebUI");
	return headers;
}
