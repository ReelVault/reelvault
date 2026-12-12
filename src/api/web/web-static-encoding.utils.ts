import { MemoryCache } from "@/utils/cache/memory.cache";

/** Encodings Vite's compression plugin writes as sidecars, in preference order. */
export const STATIC_ENCODING_PREFERENCE = ["br", "gzip"] as const;

export type StaticEncoding = (typeof STATIC_ENCODING_PREFERENCE)[number];

/** What one header allows for each sidecar encoding, parsed in a single pass. */
interface StaticAcceptance {
	readonly br: boolean;
	readonly gzip: boolean;
}

/** Browsers repeat the same few Accept-Encoding values on every asset of a page load, so a small LRU answers nearly all calls. */
const ACCEPTANCE_MEMO_MAX_ENTRIES = 64;
/** Longer headers are parsed on every call instead of being kept as cache keys. */
const ACCEPTANCE_MEMO_MAX_KEY_LENGTH = 256;

let acceptanceMemo: MemoryCache<StaticAcceptance> | undefined;

/** Built on first use: a module-level instance could run before MemoryCache is evaluated when imports cycle. */
function getAcceptanceMemo(): MemoryCache<StaticAcceptance> {
	acceptanceMemo ??= new MemoryCache<StaticAcceptance>({ maxSize: ACCEPTANCE_MEMO_MAX_ENTRIES, ttlMs: -1 });

	return acceptanceMemo;
}

/**
 * Whether an `Accept-Encoding` header allows `encoding`. Tokens with `q=0` are
 * refused; `*` allows anything that is not explicitly refused. RFC 9110 says a
 * specific refusal wins over the wildcard, so `gzip;q=0, *` does not allow gzip.
 */
export function acceptsStaticEncoding(acceptEncoding: string | null | undefined, encoding: StaticEncoding): boolean {
	if (!acceptEncoding) return false;

	const header = acceptEncoding.trim();
	if (!(header.includes(",") || header.includes(";"))) {
		const token = header.toLowerCase();

		return token === encoding || token === "*";
	}

	return acceptanceFor(acceptEncoding)[encoding];
}

function acceptanceFor(acceptEncoding: string): StaticAcceptance {
	if (acceptEncoding.length > ACCEPTANCE_MEMO_MAX_KEY_LENGTH) return parseAcceptance(acceptEncoding);

	const memo = getAcceptanceMemo();
	const memoized = memo.get(acceptEncoding);
	if (memoized !== null) return memoized;

	const parsed = parseAcceptance(acceptEncoding);
	memo.set(acceptEncoding, parsed);

	return parsed;
}

function parseAcceptance(acceptEncoding: string): StaticAcceptance {
	let brAccepted: boolean | undefined;
	let gzipAccepted: boolean | undefined;
	let wildcardAccepted = false;
	for (const part of acceptEncoding.trim().split(",")) {
		const [rawToken, ...params] = part.trim().toLowerCase().split(";");
		const token = rawToken?.trim() ?? "";
		if (token !== "br" && token !== "gzip" && token !== "*") continue;

		const qParam = params.find((param) => param.trim().startsWith("q="));
		const quality = qParam ? Number.parseFloat(qParam.slice(qParam.indexOf("=") + 1)) : 1;
		const accepted = Number.isFinite(quality) && quality > 0;

		if (token === "br") brAccepted = accepted;
		if (token === "gzip") gzipAccepted = accepted;
		if (token === "*") wildcardAccepted = accepted;
	}

	// An explicit token always wins over the wildcard, whether it accepts or refuses.
	return Object.freeze({ br: brAccepted ?? wildcardAccepted, gzip: gzipAccepted ?? wildcardAccepted });
}
