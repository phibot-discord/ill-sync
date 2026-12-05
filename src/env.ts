export type R2Head = {
	key?: string;
	size: number;
	etag?: string;
	customMetadata?: Record<string, string>;
};

export type R2Body = R2Head & {
	body?: ReadableStream | null;
	text(): Promise<string>;
	arrayBuffer(): Promise<ArrayBuffer>;
};

export type R2PutOptions = {
	httpMetadata?: { contentType?: string; cacheControl?: string };
	customMetadata?: Record<string, string>;
	onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
};

export type R2Bucket = {
	get(key: string): Promise<R2Body | null>;
	put(
		key: string,
		value: ArrayBuffer | Uint8Array | string,
		options?: R2PutOptions,
	): Promise<unknown>;
	head(key: string): Promise<R2Head | null>;
	delete(keys: string | string[]): Promise<void>;
	list(opts: { prefix?: string; cursor?: string; limit?: number }): Promise<{
		objects: { key: string; etag?: string; size?: number }[];
		truncated: boolean;
		cursor?: string;
	}>;
};

export type KVGetOptions = "text" | { type: "text"; cacheTtl?: number };

export type KVNamespace = {
	get(key: string, options?: KVGetOptions): Promise<string | null>;
	get(
		keys: string[],
		options: KVGetOptions,
	): Promise<Map<string, string | null>>;
	put(
		key: string,
		value: string,
		options?: { expirationTtl?: number; metadata?: unknown },
	): Promise<void>;
	delete(key: string): Promise<void>;
	list(options?: {
		prefix?: string;
		cursor?: string;
		limit?: number;
	}): Promise<{
		keys: { name: string; metadata?: unknown }[];
		list_complete: boolean;
		cursor?: string;
	}>;
};

export type Env = {
	ILLS: R2Bucket;
	KV?: KVNamespace;
	ILL_REPO: string;
	ILL_REF: string;
	ILL_PREFIX: string;
	ILL_DIRS: string;
	INFO_REPO?: string;
	INFO_REF?: string;
	INFO_PREFIX?: string;
	INFO_FILES?: string;
	HTML_PREFIX?: string;
	HTML_DIRS?: string;
	HTML_FILES?: string;
	ASSET_PUBLIC_BASE?: string;
	TAGTREE_URL?: string;
	KYOU_ORIGIN?: string;
	ALIAS_EXPORT_URL?: string;
	CHART_TAG_API?: string;
	GITHUB_TOKEN?: string;
	SYNC_SECRET?: string;
	PROXY_SECRET?: string;
	KV_PROXY_SECRET?: string;
	UNPACK_URL?: string;
	UNPACK_SECRET?: string;
};

export type FileEnt = { path: string; sha: string; size: number };

export const IMAGE_CACHE =
	"public, max-age=86400, stale-while-revalidate=604800";
export const INFO_CACHE = "public, max-age=300";
export const NO_CACHE = "no-cache";

export function errText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export async function sha256Hex(
	data: string | Uint8Array<ArrayBuffer>,
): Promise<string> {
	const bytes =
		typeof data === "string" ? new TextEncoder().encode(data) : data;
	const buf = await crypto.subtle.digest("SHA-256", bytes);
	return [...new Uint8Array(buf)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}
