import { describe, expect, it } from "bun:test";
import { checkProperty, custom } from "../../../tests/helpers/property.helper";
import {
	escapeRegex,
	getPathname,
	getSearchParams,
	matchesIfNoneMatch,
	parseAllowedOrigins,
	pathWithQuery,
	requestIdentityKey,
} from "./http.utils";

describe("requestIdentityKey", () => {
	const url = "http://localhost/v1/items?page=2";
	const headers = {
		authorization: "Bearer token",
		cookie: "session=abc",
		"x-profile-id": "profile-1",
		"x-api-key": "machine-key",
	};
	// The key segments are joined with a NUL, in the order path, cookie, profile, auth, api key.
	const headerProfileKey = "/v1/items?page=2\u0000session=abc\u0000profile-1\u0000Bearer token\u0000machine-key";

	it("scopes the key by path, credentials and the header profile", () => {
		const key = requestIdentityKey(new Request(url, { headers }));

		expect(key).toBe(headerProfileKey);
	});

	it("lets a resolved profile override the header and separates GET from HEAD", () => {
		const getKey = requestIdentityKey(new Request(url, { headers }), { includeMethod: true });
		const headKey = requestIdentityKey(new Request(url, { method: "HEAD", headers }), { includeMethod: true });
		const resolvedProfileKey = requestIdentityKey(new Request(url, { headers }), { profileId: "profile-2" });

		expect(getKey).toBe(`GET:${headerProfileKey}`);
		expect(headKey).toBe(`HEAD:${headerProfileKey}`);
		expect(resolvedProfileKey).toBe("/v1/items?page=2\u0000session=abc\u0000profile-2\u0000Bearer token\u0000machine-key");
	});

	it("reuses the key built earlier in the same request for the same identity", () => {
		const request = new Request(url, { headers });
		const first = requestIdentityKey(request);
		const repeated = requestIdentityKey(request, { profileId: "profile-1" });
		const withMethod = requestIdentityKey(request, { includeMethod: true });

		expect(first).toBe(headerProfileKey);
		expect(repeated).toBe(headerProfileKey);
		expect(withMethod).toBe(`GET:${headerProfileKey}`);
		expect(requestIdentityKey(request, { profileId: "profile-2" })).toBe(
			"/v1/items?page=2\u0000session=abc\u0000profile-2\u0000Bearer token\u0000machine-key",
		);
	});
});

describe("http.utils", () => {
	describe("escapeRegex", () => {
		it("escapes special regex characters", () => {
			expect(escapeRegex("hello.world*foo?")).toBe(String.raw`hello\.world\*foo\?`);
			expect(escapeRegex(String.raw`a+b(c)[d]{e}^f$g|h\i`)).toBe(String.raw`a\+b\(c\)\[d\]\{e\}\^f\$g\|h\\i`);
		});
	});

	describe("parseAllowedOrigins", () => {
		it("parses comma-separated origins and trims spaces", () => {
			const parsed = parseAllowedOrigins("http://localhost:3000, http://reelvault.lan:3000 , https://custom.domain.com");
			expect(parsed).toEqual(["http://localhost:3000", "http://reelvault.lan:3000", "https://custom.domain.com"]);
		});

		it("accepts an array of origins", () => {
			const parsed = parseAllowedOrigins(["http://localhost:3000", " http://*.ts:* "]);
			expect(parsed).toEqual(["http://localhost:3000", "http://*.ts:*"]);
		});

		it("parseAllowedOrigins returns no origins for undefined, empty string or empty array", () => {
			expect(parseAllowedOrigins(undefined)).toEqual([]);
			expect(parseAllowedOrigins("")).toEqual([]);
			expect(parseAllowedOrigins([])).toEqual([]);
		});
	});

	describe("matchesIfNoneMatch", () => {
		it("matches the exact, weak and wildcard validators", () => {
			expect(matchesIfNoneMatch('"abc"', '"abc"')).toBe(true);
			expect(matchesIfNoneMatch('W/"abc"', '"abc"')).toBe(true);
			expect(matchesIfNoneMatch('"stale", "abc"', '"abc"')).toBe(true);
			expect(matchesIfNoneMatch("*", '"abc"')).toBe(true);
			expect(matchesIfNoneMatch(null, '"abc"')).toBe(false);
			expect(matchesIfNoneMatch('"other"', '"abc"')).toBe(false);
		});

		it("weak-compares a strong validator against a weak ETag and inside a list", () => {
			expect(matchesIfNoneMatch('"abc"', 'W/"abc"')).toBe(true);
			expect(matchesIfNoneMatch('"stale", W/"abc"', '"abc"')).toBe(true);
			expect(matchesIfNoneMatch('"stale", "abc"', 'W/"abc"')).toBe(true);
			expect(matchesIfNoneMatch('W/"other"', 'W/"abc"')).toBe(false);
			expect(matchesIfNoneMatch("*", 'W/"abc"')).toBe(true);
		});
	});
});

describe("getPathname", () => {
	it("reads the path of a host-less origin-form URL", () => {
		expect(getPathname("/v1/health/live?fresh=1")).toBe("/v1/health/live");
		expect(getPathname("/v1/health")).toBe("/v1/health");
		expect(pathWithQuery("/v1/items?page=2")).toBe("/v1/items?page=2");
		expect(pathWithQuery("http://localhost:3030/v1/items?page=2")).toBe("/v1/items?page=2");
	});

	it("reads the query of absolute and host-less URLs alike", () => {
		expect(getSearchParams("http://localhost:3030/v1/health?fresh=1&x=2").get("fresh")).toBe("1");
		expect(getSearchParams("/v1/health?fresh=1&x=2").get("x")).toBe("2");
		expect(getSearchParams("/v1/health").has("fresh")).toBe(false);
	});

	it("agrees with the URL parser on every canonical http URL", () => {
		const segments = [
			"a",
			"b",
			".",
			"..",
			"%2e",
			"%2E%2E",
			"",
			" ",
			"%20",
			"%2f",
			"%2F",
			"\\",
			".%2e",
			"..;",
			"x?y",
			"\t",
			"é",
			"%zz",
			"~",
			"a.b",
			"%25",
		];
		checkProperty(
			custom((random) => {
				const parts = Array.from({ length: Math.floor(random() * 5) }, () => segments[Math.floor(random() * segments.length)]);

				return new URL(`http://example.com/${parts.join("/")}${random() < 0.3 ? "?q=1" : ""}`).href;
			}),
			(url) => {
				expect(getPathname(url)).toBe(new URL(url).pathname);
			},
			{ runs: 500, seed: 0x50415448 },
		);
	});
});
