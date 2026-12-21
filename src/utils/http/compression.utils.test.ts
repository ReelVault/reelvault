import { describe, expect, test } from "bun:test";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

import { serverConfig } from "@/config/server/server.config";
import { SLOW_CORE_FACTOR } from "@/config/system-resources/budgets.utils";

import { checkProperty, custom } from "../../../tests/helpers/property.helper";
import {
	compressBuffer,
	FAST_GZIP_MAX_BYTES,
	negotiateEncoding,
	negotiateEncodings,
	normalizeAcceptEncoding,
	resolveBrotliParams,
	resolveSyncCompressionMaxBytes,
	resolveSyncZstdMaxBytes,
	SYNC_ZSTD_MAX_BYTES,
} from "./compression.utils";

describe("normalizeAcceptEncoding", () => {
	test.each([
		[null, ""],
		["", ""],
		["gzip", "gzip"],
		["GZIP", "gzip"],
		[" gzip , , br ", "gzip,br"],
		["gzip, deflate, br, zstd", "gzip,deflate,br,zstd"],
		["GZIP,  Defalte , Br;q=0, , ZSTD", "gzip,defalte,br;q=0,zstd"],
		[" , ,", ""],
	])("header %p normalizes to %p", (header, expected) => {
		expect(normalizeAcceptEncoding(header)).toBe(expected);
	});

	test("the same header keeps its canonical value after other headers evict the memo", () => {
		const browser = "GZIP,  Defalte , Br;q=0, , ZSTD";
		expect(normalizeAcceptEncoding(browser)).toBe("gzip,defalte,br;q=0,zstd");

		// Far more distinct headers than the memo holds, so `browser` is evicted and re-parsed.
		for (let index = 0; index < 200; index++) {
			expect(normalizeAcceptEncoding(`x-${index}, gzip`)).toBe(`x-${index},gzip`);
		}

		expect(normalizeAcceptEncoding(browser)).toBe("gzip,defalte,br;q=0,zstd");
		expect(normalizeAcceptEncoding("gzip,defalte,br;q=0,zstd")).toBe("gzip,defalte,br;q=0,zstd");
	});

	test("headers longer than the memo key limit still normalize token by token", () => {
		const oversized = `${"x-unknown, ".repeat(64)}deflate`;

		expect(normalizeAcceptEncoding(oversized)).toBe(`${"x-unknown,".repeat(64)}deflate`);
		expect(normalizeAcceptEncoding(oversized)).toBe(`${"x-unknown,".repeat(64)}deflate`);
	});
});

describe("negotiateEncoding", () => {
	test("prefers brotli regardless of header order", () => {
		expect(negotiateEncoding("br, gzip")).toBe("br");
		expect(negotiateEncoding("gzip, br")).toBe("br");
	});

	test("falls back through gzip then deflate", () => {
		expect(negotiateEncoding("gzip")).toBe("gzip");
		expect(negotiateEncoding("gzip, deflate")).toBe("gzip");
		expect(negotiateEncoding("deflate")).toBe("deflate");
	});

	test("returns null for no known encoding", () => {
		expect(negotiateEncoding("")).toBe(null);
		expect(negotiateEncoding("identity")).toBe(null);
	});

	test("a zstd-only client negotiates zstd at either size", () => {
		expect(negotiateEncoding("zstd")).toBe("zstd");
		expect(negotiateEncoding("ZSTD", 1_024)).toBe("zstd");
		expect(negotiateEncoding("zstd", SYNC_ZSTD_MAX_BYTES + 1)).toBe("zstd");
	});

	test("honours q=0 refusals and only matches exact tokens", () => {
		expect(negotiateEncoding("br;q=0, gzip")).toBe("gzip");
		expect(negotiateEncoding("gzip;q=0")).toBe(null);
		expect(negotiateEncoding("br; q=0, gzip; q=0.5")).toBe("gzip");
		expect(negotiateEncoding("x-gzip")).toBe(null);
		expect(negotiateEncoding("x-zstd")).toBe(null);
	});

	test("a q=0 zstd refusal falls back to the next advertised encoding", () => {
		expect(negotiateEncoding("zstd;q=0, br")).toBe("br");
		expect(negotiateEncoding("zstd; q=0, gzip")).toBe("gzip");
		expect(negotiateEncoding("gzip, deflate, br, zstd;q=0")).toBe("br");
		expect(negotiateEncoding("gzip, deflate, br, zstd;q=0", 1_024)).toBe("gzip");
	});

	test("a wildcard-only client gets the best encoding for the body size", () => {
		expect(negotiateEncoding("*")).toBe("zstd");
		expect(negotiateEncoding("*", 1_024)).toBe("gzip");
	});

	test("a wildcard does not re-enable an explicitly refused encoding", () => {
		expect(negotiateEncoding("gzip;q=0, *")).toBe("zstd");
		expect(negotiateEncoding("gzip;q=0, *", 1_024)).toBe("zstd");
		expect(negotiateEncoding("br;q=0, *", FAST_GZIP_MAX_BYTES + 1)).toBe("zstd");
	});

	test("keeps the same encoding for a header after a burst of other headers", () => {
		const browser = "gzip, deflate, br, zstd";
		expect(negotiateEncoding(browser)).toBe("zstd");
		expect(negotiateEncoding(browser)).toBe("zstd");

		// Far more distinct headers than the memo holds, so `browser` is evicted and re-parsed.
		for (let index = 0; index < 200; index++) {
			expect(negotiateEncoding(`x-${index}, gzip`)).toBe("gzip");
		}
		expect(negotiateEncoding(browser)).toBe("zstd");
		expect(negotiateEncoding("br;q=0, gzip")).toBe("gzip");
	});

	test("oversized headers still negotiate correctly", () => {
		const oversized = `${"x-unknown, ".repeat(64)}deflate`;
		expect(negotiateEncoding(oversized)).toBe("deflate");
		expect(negotiateEncoding(oversized)).toBe("deflate");
	});
});

describe("size-aware negotiation", () => {
	test("a browser offering br, gzip and zstd gets gzip for small bodies and zstd for large ones", () => {
		const browser = "gzip, deflate, br, zstd";
		expect(negotiateEncoding(browser, 1_024)).toBe("gzip");
		expect(negotiateEncoding(browser, FAST_GZIP_MAX_BYTES)).toBe("gzip");
		expect(negotiateEncoding(browser, FAST_GZIP_MAX_BYTES + 1)).toBe("zstd");
		expect(negotiateEncoding(browser)).toBe("zstd");
	});

	test("a client without zstd keeps the old br and gzip preference", () => {
		const oldBrowser = "gzip, deflate, br";
		expect(negotiateEncoding(oldBrowser, 1_024)).toBe("gzip");
		expect(negotiateEncoding(oldBrowser, FAST_GZIP_MAX_BYTES + 1)).toBe("br");
		expect(negotiateEncoding(oldBrowser)).toBe("br");
	});

	test("a single accepted encoding keeps its encoding at either size", () => {
		expect(negotiateEncoding("br", 1_024)).toBe("br");
		expect(negotiateEncoding("gzip", FAST_GZIP_MAX_BYTES + 1)).toBe("gzip");
		expect(negotiateEncoding("deflate", 1_024)).toBe("deflate");
	});

	test("q-value refusals keep the same outcome for small bodies", () => {
		expect(negotiateEncoding("br;q=0, gzip", 1_024)).toBe("gzip");
		expect(negotiateEncoding("gzip;q=0, br", 1_024)).toBe("br");
		expect(negotiateEncoding("br;q=0, gzip;q=0", 1_024)).toBe(null);
	});

	test("memoization keeps the two size classes of one header distinct", () => {
		const browser = "gzip, deflate, br";
		for (let index = 0; index < 200; index++) {
			expect(negotiateEncoding(`x-${index}, gzip`, 1_024)).toBe("gzip");
			expect(negotiateEncoding(`x-${index}, br`, FAST_GZIP_MAX_BYTES + 1)).toBe("br");
		}
		expect(negotiateEncoding(browser, 1_024)).toBe("gzip");
		expect(negotiateEncoding(browser, FAST_GZIP_MAX_BYTES + 1)).toBe("br");
	});
});

describe("negotiateEncodings", () => {
	test("a browser header negotiates gzip for small bodies and zstd for large ones", () => {
		const encodings = negotiateEncodings("gzip, deflate, br, zstd");
		expect(encodings.fast).toBe("gzip");
		expect(encodings.large).toBe("zstd");
	});

	test("a wildcard negotiates gzip for small bodies and zstd for large ones", () => {
		const encodings = negotiateEncodings("*");
		expect(encodings.fast).toBe("gzip");
		expect(encodings.large).toBe("zstd");
	});

	test("an identity header negotiates nothing at either size", () => {
		const encodings = negotiateEncodings("identity");
		expect(encodings.fast).toBeNull();
		expect(encodings.large).toBeNull();
	});

	test("a single encoding negotiates itself at both sizes", () => {
		const encodings = negotiateEncodings("br");
		expect(encodings.fast).toBe("br");
		expect(encodings.large).toBe("br");
	});

	test("a q=0 gzip refusal negotiates zstd at both sizes", () => {
		const encodings = negotiateEncodings("gzip;q=0, *");
		expect(encodings.fast).toBe("zstd");
		expect(encodings.large).toBe("zstd");
	});

	test("reports an identity refusal while an unlisted identity stays acceptable", () => {
		expect(negotiateEncodings("identity;q=0").identity).toBe(false);
		expect(negotiateEncodings("*;q=0").identity).toBe(false);
		// A more specific entry overrides the wildcard, in either direction.
		expect(negotiateEncodings("identity;q=0, *").identity).toBe(false);
		expect(negotiateEncodings("*;q=0, identity").identity).toBe(true);
		expect(negotiateEncodings("gzip;q=0").identity).toBe(true);
		expect(negotiateEncodings("gzip").identity).toBe(true);
	});
});

describe("resolveBrotliParams", () => {
	test("uses faster brotli settings on slow cores", () => {
		expect(resolveBrotliParams(SLOW_CORE_FACTOR - 0.1)).toEqual({ quality: 2, lgwin: 16 });
		expect(resolveBrotliParams(SLOW_CORE_FACTOR)).toEqual({
			quality: serverConfig.compression.brotliQuality,
			lgwin: serverConfig.compression.brotliLgwin,
		});
	});
});

describe("resolveSyncCompressionMaxBytes", () => {
	test("halves the sync ceiling at half the reference core speed", () => {
		expect(resolveSyncCompressionMaxBytes(1)).toBe(131_072);
		expect(resolveSyncCompressionMaxBytes(0.5)).toBe(65_536);
	});

	test("keeps the measured ceiling on cores faster than the reference", () => {
		expect(resolveSyncCompressionMaxBytes(1.5)).toBe(131_072);
	});

	test("floors the sync ceiling at the slowest measured core speed", () => {
		expect(resolveSyncCompressionMaxBytes(0.35)).toBe(45_875);
		expect(resolveSyncCompressionMaxBytes(0.1)).toBe(45_875);
	});
});

describe("resolveSyncZstdMaxBytes", () => {
	test("halves the zstd sync ceiling at half the reference core speed", () => {
		expect(resolveSyncZstdMaxBytes(1)).toBe(262_144);
		expect(resolveSyncZstdMaxBytes(0.5)).toBe(131_072);
	});

	test("floors the zstd sync ceiling at the slowest measured core speed and caps it at the measured ceiling", () => {
		expect(resolveSyncZstdMaxBytes(0.35)).toBe(91_750);
		expect(resolveSyncZstdMaxBytes(0.1)).toBe(91_750);
		expect(resolveSyncZstdMaxBytes(2)).toBe(262_144);
	});
});

describe("compressBuffer", () => {
	const payload = Buffer.from("reelvault compression round trip".repeat(20), "utf8");

	test("brotli output decompresses to the original payload", async () => {
		const compressed = await compressBuffer(payload, "br");
		expect(brotliDecompressSync(compressed).equals(payload)).toBe(true);
	});

	test("gzip output decompresses to the original payload", async () => {
		const compressed = await compressBuffer(payload, "gzip");
		expect(gunzipSync(compressed).equals(payload)).toBe(true);
	});

	test("deflate output decompresses to the original payload", async () => {
		const compressed = await compressBuffer(payload, "deflate");
		expect(inflateSync(compressed).equals(payload)).toBe(true);
	});

	test("zstd output is an RFC 8878 frame that decompresses to the original payload", async () => {
		const compressed = await compressBuffer(payload, "zstd");
		expect([...compressed.subarray(0, 4)]).toEqual([0x28, 0xb5, 0x2f, 0xfd]);
		expect(Bun.zstdDecompressSync(compressed).equals(payload)).toBe(true);
	});

	test("bodies above the zstd sync ceiling round-trip through the async path", async () => {
		const aboveCeiling = Buffer.alloc(SYNC_ZSTD_MAX_BYTES + 1, "x");

		const compressed = await compressBuffer(aboveCeiling, "zstd");
		expect(Bun.zstdDecompressSync(compressed).equals(aboveCeiling)).toBe(true);
	});

	test("small deflate output keeps the zlib envelope required by Content-Encoding", async () => {
		const compressed = await compressBuffer(payload, "deflate");
		expect(compressed[0]).toBe(0x78);
		expect(compressed[1]).toBe(0x01);
		expect(inflateSync(compressed).equals(payload)).toBe(true);
	});

	test("bodies below the sync ceiling round-trip through gzip and deflate", async () => {
		const nearCeiling = Buffer.from("reelvault sync compression ".repeat(4_700));
		expect(nearCeiling.byteLength).toBe(126_900);

		const gzipResult = await compressBuffer(nearCeiling, "gzip");
		const deflateResult = await compressBuffer(nearCeiling, "deflate");
		expect(gunzipSync(gzipResult).equals(nearCeiling)).toBe(true);
		expect(inflateSync(deflateResult).equals(nearCeiling)).toBe(true);
	});

	test("bodies above the sync ceiling still round-trip through the async path", async () => {
		const aboveCeiling = Buffer.alloc(128 * 1024 + 1, "x");

		const gzipResult = await compressBuffer(aboveCeiling, "gzip");
		const deflateResult = await compressBuffer(aboveCeiling, "deflate");
		expect(gunzipSync(gzipResult).equals(aboveCeiling)).toBe(true);
		expect(inflateSync(deflateResult).equals(aboveCeiling)).toBe(true);
	});
});

test("token order never changes the negotiated encoding, and a q=0 token is never chosen", () => {
	const ENCODINGS = ["gzip", "br", "deflate", "zstd", "identity", "x-gzip"];
	const QUALITIES = ["", ";q=0", ";q=0.5", ";q=1", " ; q=0"];

	function shuffle<T>(values: readonly T[], random: () => number): T[] {
		const copy = [...values];
		for (let index = copy.length - 1; index > 0; index--) {
			const swap = Math.floor(random() * (index + 1));
			const value = copy[index];
			copy[index] = copy[swap] as T;
			copy[swap] = value as T;
		}

		return copy;
	}

	checkProperty(
		custom((random) => {
			const tokens = ENCODINGS.filter(() => random() < 0.6).map(
				(encoding) => `${encoding}${QUALITIES[Math.floor(random() * QUALITIES.length)] ?? ""}`,
			);
			if (random() < 0.4) tokens.push(`*${random() < 0.5 ? ";q=0" : ""}`);

			return { tokens, shuffled: shuffle(tokens, random), contentLength: random() < 0.5 ? 1_000 : 200_000 };
		}),
		({ tokens, shuffled, contentLength }) => {
			const chosen = negotiateEncoding(tokens.join(", "), contentLength);

			expect(negotiateEncoding(shuffled.join(", "), contentLength)).toBe(chosen);
			for (const token of tokens) {
				const [name, ...params] = token.split(";").map((part) => part.trim());
				const refused = params.some((param) => param.replaceAll(" ", "") === "q=0");
				if (refused) expect(chosen).not.toBe(name);
			}
		},
		{ runs: 300, seed: 0x41434345 },
	);
});
