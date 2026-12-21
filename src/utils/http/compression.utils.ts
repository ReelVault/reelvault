// blocks: ok-file — only bodies up to the speed-scaled sync ceiling (at most 128 KiB, 256 KiB for zstd) are compressed synchronously; larger ones use the async form
import { brotliCompress, constants, deflate, gzip } from "node:zlib";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { SLOW_CORE_FACTOR } from "@/config/system-resources/budgets.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { clamp } from "@/utils/math/math.utils";

/**
 * On slow cores brotli quality 4 spends noticeably more CPU for a modest size
 * win. The 24-item catalog payload goes 0.08 → 0.05 ms while growing 0.4 → 0.5
 * KB, and a 617 KB details payload goes 1.16 → 0.77 ms for 15 → 17 KB.
 */
const SLOW_BROTLI_QUALITY = 2;
const SLOW_BROTLI_LGWIN = 16;

/**
 * Bun's synchronous gzip/deflate avoid the zlib threadpool round trip, but a
 * long synchronous compress blocks the event loop. Above this size the async
 * zlib path is worth its scheduling cost; below it the sync path wins.
 * Measured on this host for an 82 KB JSON body: gzip 0.058 ms sync vs 0.080 ms
 * async, deflate 0.058 ms sync (with the zlib envelope) vs 0.196 ms async.
 * This is the ceiling at speed factor 1; slower cores scale it down (see
 * {@link resolveSyncCompressionMaxBytes}).
 */
export const SYNC_COMPRESSION_MAX_BYTES = 128 * 1024;

/**
 * Browsers offer both `br` and `gzip`. For small bodies brotli's extra ratio
 * does not repay its cost, so negotiate gzip and take the sync path instead.
 */
export const FAST_GZIP_MAX_BYTES = 128 * 1024;

/**
 * Zstandard is cheaper than brotli at a similar ratio, but the synchronous
 * helper still blocks the event loop. Keep the sync path for bodies up to
 * 256 KB (at speed factor 1) and hand larger ones to the async form.
 */
export const SYNC_ZSTD_MAX_BYTES = 256 * 1024;

/**
 * The sync ceilings above were measured on a modern core (speed factor 1):
 * a core half as fast blocks the loop twice as long on the same body, so
 * the ceiling scales linearly with the measured factor. The factor is
 * capped at 1 so fast hosts keep the measured behaviour exactly, and
 * floored at 0.35 — the slowest factor the boot measurement reports — so
 * small bodies still take the cheap sync path on the slowest hardware.
 */
const SYNC_CEILING_MIN_FACTOR = 0.35;

function scaledSyncCeiling(baseBytes: number, speedFactor: number): number {
	return Math.round(baseBytes * clamp(speedFactor, SYNC_CEILING_MIN_FACTOR, 1));
}

export function resolveSyncCompressionMaxBytes(speedFactor: number): number {
	return scaledSyncCeiling(SYNC_COMPRESSION_MAX_BYTES, speedFactor);
}

export function resolveSyncZstdMaxBytes(speedFactor: number): number {
	return scaledSyncCeiling(SYNC_ZSTD_MAX_BYTES, speedFactor);
}

/**
 * Level 3 is zstd's default and keeps the frame window well under the 8 MB
 * ceiling HTTP zstd content must respect (RFC 9659), without a window option.
 */
const ZSTD_LEVEL = 3;

export function resolveBrotliParams(speedFactor: number): { quality: number; lgwin: number } {
	if (speedFactor < SLOW_CORE_FACTOR) return { quality: SLOW_BROTLI_QUALITY, lgwin: SLOW_BROTLI_LGWIN };

	return { quality: serverConfig.compression.brotliQuality, lgwin: serverConfig.compression.brotliLgwin };
}

let brotliParams: { quality: number; lgwin: number } | undefined;

function currentBrotliParams(): { quality: number; lgwin: number } {
	brotliParams ??= resolveBrotliParams(systemResourcesService.getSpeedFactor());

	return brotliParams;
}

type CompressionEncoding = "br" | "gzip" | "deflate" | "zstd";
type SizeClass = "fast" | "large";

/**
 * The encoding negotiated for each size class from one Accept-Encoding header:
 * small bodies prefer gzip's sync path, large ones zstd. Both are computed in
 * a single parse so callers that must decide before the body size is known
 * (the compression middleware's no-encoding bail) negotiate only once.
 */
interface NegotiatedEncodings {
	readonly fast: CompressionEncoding | null;
	readonly large: CompressionEncoding | null;
	/** Whether an unencoded body is acceptable: true unless the header refuses identity. */
	readonly identity: boolean;
}

const NO_ENCODINGS: NegotiatedEncodings = Object.freeze({ fast: null, large: null, identity: true });

/** Browsers repeat the same few Accept-Encoding values on every request, so a small LRU answers nearly all calls. */
const NEGOTIATION_MEMO_MAX_ENTRIES = 64;
/** Longer headers are parsed on every call instead of being kept as cache keys. */
const NEGOTIATION_MEMO_MAX_KEY_LENGTH = 256;

let negotiationMemo: MemoryCache<NegotiatedEncodings> | undefined;

/** Built on first use: a module-level instance could run before MemoryCache is evaluated when imports cycle. */
function getNegotiationMemo(): MemoryCache<NegotiatedEncodings> {
	negotiationMemo ??= new MemoryCache<NegotiatedEncodings>({ maxSize: NEGOTIATION_MEMO_MAX_ENTRIES, ttlMs: -1 });

	return negotiationMemo;
}

/** Browsers repeat the same few Accept-Encoding values on every deduped request, so normalization gets the same bounded memo. */
const NORMALIZE_MEMO_MAX_ENTRIES = 64;
/** Longer headers are normalized on every call instead of being kept as cache keys. */
const NORMALIZE_MEMO_MAX_KEY_LENGTH = 256;

let normalizeMemo: MemoryCache<string> | undefined;

/** Built on first use, like the negotiation memo. */
function getNormalizeMemo(): MemoryCache<string> {
	normalizeMemo ??= new MemoryCache<string>({ maxSize: NORMALIZE_MEMO_MAX_ENTRIES, ttlMs: -1 });

	return normalizeMemo;
}

function sizeClassOf(contentLength: number | undefined): SizeClass {
	return contentLength !== undefined && contentLength <= FAST_GZIP_MAX_BYTES ? "fast" : "large";
}

/** Both size classes at once: the memoized value answers either body size without a second parse. */
export function negotiateEncodings(acceptEncoding: string): NegotiatedEncodings {
	if (!acceptEncoding) return NO_ENCODINGS;

	if (acceptEncoding.length > NEGOTIATION_MEMO_MAX_KEY_LENGTH) return parseEncodings(acceptEncoding);

	const memo = getNegotiationMemo();
	const memoized = memo.get(acceptEncoding);
	if (memoized !== null) return memoized;

	const parsed = parseEncodings(acceptEncoding);
	memo.set(acceptEncoding, parsed);

	return parsed;
}

/**
 * The canonical spelling of an Accept-Encoding header: HTTP tokens are
 * case-insensitive and optional whitespace does not change the offer. Request
 * keys include it, so two spellings of the same offer must not disagree.
 */
export function normalizeAcceptEncoding(acceptEncoding: string | null): string {
	if (!acceptEncoding) return "";

	if (acceptEncoding.length > NORMALIZE_MEMO_MAX_KEY_LENGTH) return computeNormalizedAcceptEncoding(acceptEncoding);

	const memo = getNormalizeMemo();
	const memoized = memo.get(acceptEncoding);
	if (memoized !== null) return memoized;

	const normalized = computeNormalizedAcceptEncoding(acceptEncoding);
	memo.set(acceptEncoding, normalized);

	return normalized;
}

function computeNormalizedAcceptEncoding(acceptEncoding: string): string {
	const tokens: string[] = [];
	for (const part of acceptEncoding.split(",")) {
		const token = part.trim().toLowerCase();
		if (token) tokens.push(token);
	}

	return tokens.join(",");
}

export function negotiateEncoding(acceptEncoding: string, contentLength?: number): CompressionEncoding | null {
	if (!acceptEncoding) return null;

	const encodings = negotiateEncodings(acceptEncoding);

	return sizeClassOf(contentLength) === "fast" ? encodings.fast : encodings.large;
}

function parseEncodings(acceptEncoding: string): NegotiatedEncodings {
	// Fast path for the common single-token header (no list, no q-values) —
	// avoids the Set + split allocation. Anything with `,`/`;` uses the parser.
	if (!(acceptEncoding.includes(",") || acceptEncoding.includes(";"))) {
		const token = acceptEncoding.trim().toLowerCase();

		// A bare token carries no q-value, so it can never refuse identity.
		return Object.freeze({ fast: parseSingleToken(token, true), large: parseSingleToken(token, false), identity: true });
	}

	const { accepted, identity } = parseAcceptedTokens(acceptEncoding);

	return Object.freeze({ fast: chooseEncoding(accepted, true), large: chooseEncoding(accepted, false), identity });
}

// Small bodies prefer gzip's sync path, then zstd's; large bodies prefer
// zstd's better speed/ratio trade over brotli and gzip.
function chooseEncoding(accepted: Set<string>, preferGzip: boolean): CompressionEncoding | null {
	if (preferGzip && accepted.has("gzip")) return "gzip";
	if (accepted.has("zstd")) return "zstd";
	if (accepted.has("br")) return "br";
	if (accepted.has("gzip")) return "gzip";
	if (accepted.has("deflate")) return "deflate";

	return null;
}

function parseSingleToken(token: string, preferGzip: boolean): CompressionEncoding | null {
	if (token === "br") return "br";
	if (token === "gzip") return "gzip";
	if (token === "deflate") return "deflate";
	if (token === "zstd") return "zstd";
	// A wildcard-only client accepts every coding: give it the same best
	// choice the list parser would pick for this body size.
	if (token === "*") return preferGzip ? "gzip" : "zstd";

	return null;
}

/** Encodings the server can produce; a wildcard covers every one not explicitly refused. */
const SUPPORTED_ENCODINGS: readonly CompressionEncoding[] = ["br", "gzip", "deflate", "zstd"];

/**
 * Tokens with `q=0` are explicitly refused — substring matching used to pick an
 * encoding the client disabled. A wildcard applies only to codings the header
 * does not name, so `gzip;q=0, *` accepts br/zstd/deflate but never gzip.
 *
 * Identity is the implicit fallback coding: RFC 9110 §12.5.3 makes it
 * acceptable unless the header refuses it, either with `identity;q=0` or with a
 * `*;q=0` that no more specific entry overrides.
 */
function parseAcceptedTokens(acceptEncoding: string): { accepted: Set<string>; identity: boolean } {
	const explicit = new Map<string, boolean>();
	let wildcard: boolean | undefined;

	for (const part of acceptEncoding.split(",")) {
		const [tokenPart, ...params] = part.trim().toLowerCase().split(";");
		const token = tokenPart?.trim() ?? "";
		if (!token) continue;

		const qParam = params.find((param) => param.trim().startsWith("q="));
		const quality = qParam ? Number.parseFloat(qParam.slice(qParam.indexOf("=") + 1)) : 1;
		const accepted = Number.isFinite(quality) && quality > 0;

		if (token === "*") wildcard = accepted;
		else explicit.set(token, accepted);
	}

	const accepted = new Set<string>();
	for (const encoding of SUPPORTED_ENCODINGS) {
		const explicitState = explicit.get(encoding);
		if (explicitState === true || (explicitState === undefined && wildcard === true)) accepted.add(encoding);
	}

	return { accepted, identity: explicit.get("identity") ?? wildcard ?? true };
}

/**
 * The bytes a compressed body lives in, ready to be handed to a Response.
 *
 * zlib returns a Buffer and Bun's sync helpers a Uint8Array; both sit in a
 * plain ArrayBuffer, so the response body can reuse the memory as a view
 * instead of copying it. The narrowing keeps the type honest without an
 * assertion; the copy is the fallback for the (never observed) SharedArrayBuffer case.
 */
function toResponseBytes(bytes: Uint8Array): Buffer<ArrayBuffer> {
	if (bytes.buffer instanceof ArrayBuffer) {
		return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}

	return Buffer.from(bytes);
}

type BunCompressionLevel = NonNullable<Bun.ZlibCompressionOptions["level"]>;
const BUN_COMPRESSION_LEVELS: readonly BunCompressionLevel[] = [-1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

/** serverConfig exposes a plain number; Bun's compression API takes a literal level union. */
function bunCompressionLevel(level: number): BunCompressionLevel {
	return BUN_COMPRESSION_LEVELS.find((candidate) => candidate === level) ?? -1;
}

/**
 * Bun.deflateSync emits raw DEFLATE (no zlib envelope), which is not a valid
 * `Content-Encoding: deflate` body. Wrap it with the two-byte zlib header for
 * the fastest level and the native Adler-32 checksum, so sync and async paths
 * produce the same wire format.
 */
function wrapRawDeflate(raw: Uint8Array<ArrayBuffer>, input: Uint8Array<ArrayBuffer>): Buffer<ArrayBuffer> {
	const wrapped = Buffer.allocUnsafe(raw.byteLength + 6);
	wrapped[0] = 0x78;
	wrapped[1] = 0x01;
	wrapped.set(raw, 2);
	wrapped.writeUInt32BE(Bun.hash.adler32(input), raw.byteLength + 2);

	return wrapped;
}

/** Synchronous compression for the small bodies that dominate API responses. */
function compressSync(input: Buffer, encoding: CompressionEncoding): Buffer<ArrayBuffer> | undefined {
	if (encoding === "br") return undefined;

	// Bun's helpers want a Uint8Array over a plain ArrayBuffer; zlib's Buffer
	// is typed more widely, so narrow it once here.
	if (!(input.buffer instanceof ArrayBuffer)) return undefined;
	const bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
	if (encoding === "zstd") return toResponseBytes(Bun.zstdCompressSync(bytes, { level: ZSTD_LEVEL }));

	const level = bunCompressionLevel(serverConfig.compression.gzipLevel);
	if (encoding === "gzip") return toResponseBytes(Bun.gzipSync(bytes, { level }));

	return wrapRawDeflate(Bun.deflateSync(bytes, { level }), bytes);
}

export function compressBuffer(input: Buffer, encoding: CompressionEncoding): Promise<Buffer<ArrayBuffer>> {
	// Zstd's sync helper is fast enough to keep on bigger bodies than zlib's,
	// but a large one would still stall the loop — use its async form there.
	// Both ceilings scale with the measured core speed, like the brotli
	// params above: the sizes were tuned on a modern core.
	const speedFactor = systemResourcesService.getSpeedFactor();
	const syncCeiling = encoding === "zstd" ? resolveSyncZstdMaxBytes(speedFactor) : resolveSyncCompressionMaxBytes(speedFactor);
	if (input.byteLength <= syncCeiling) {
		const sync = compressSync(input, encoding);
		if (sync) return Promise.resolve(sync);
	}

	if (encoding === "zstd") return Bun.zstdCompress(input, { level: ZSTD_LEVEL }).then(toResponseBytes);

	return new Promise((resolve, reject) => {
		const cb = (error: Error | null, result: Buffer) => (error ? reject(error) : resolve(toResponseBytes(result)));
		if (encoding === "br") {
			const params = currentBrotliParams();
			brotliCompress(
				input,
				{
					params: {
						[constants.BROTLI_PARAM_QUALITY]: params.quality,
						[constants.BROTLI_PARAM_LGWIN]: params.lgwin,
					},
				},
				cb,
			);

			return;
		}

		if (encoding === "gzip") {
			gzip(input, { level: serverConfig.compression.gzipLevel }, cb);

			return;
		}

		deflate(input, cb);
	});
}
