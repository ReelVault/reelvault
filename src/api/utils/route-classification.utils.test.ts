import { describe, expect, test } from "bun:test";

import {
	isCastStreamPath,
	isHealthSummaryPath,
	isPublicGetRequest,
	isPublicHealthSummaryPath,
	isPublicV1GetPath,
	isWebApiPath,
} from "./route-classification.utils";

describe("isPublicGetRequest", () => {
	const request = (method: string, path: string) => new Request(`http://localhost${path}`, { method });

	test.each([
		["GET", "/v1/images/abc", true],
		["HEAD", "/v1/images/abc", true],
		["HEAD", "/v1/server", true],
		["HEAD", "/v1/health", true],
		["HEAD", "/v1/plugins/ui/org.example.x/dist/ui/index.js", true],
		["HEAD", "/v1/health?fresh=true", false],
		["HEAD", "/v1/admin/users", false],
		["HEAD", "/metrics", false],
		["GET", "/v1/admin/users", false],
		["POST", "/v1/images/abc", false],
		["DELETE", "/v1/images/abc", false],
	])("%s %s is public: %p", (method, path, expected) => {
		expect(isPublicGetRequest(request(method, path))).toBe(expected);
	});
});

describe("isPublicV1GetPath", () => {
	test("exempts the user-independent GET endpoints", () => {
		for (const path of ["/v1/server", "/v1/server/capabilities", "/v1/announcement"]) {
			expect(isPublicV1GetPath(path)).toBe(true);
		}
	});

	test("keeps admin, metrics, liveness and readiness endpoints resolving the caller", () => {
		for (const path of ["/metrics", "/v1/setup", "/v1/server/org.example", "/v1/admin/users", "/v1/health/live", "/v1/health/ready"]) {
			expect(isPublicV1GetPath(path)).toBe(false);
		}
	});
});

describe("isPublicHealthSummaryPath", () => {
	test("exempts both spellings of the cached health summary", () => {
		expect(isHealthSummaryPath("/v1/health")).toBe(true);
		expect(isHealthSummaryPath("/v1/health/")).toBe(true);
		expect(isPublicHealthSummaryPath("/v1/health", false)).toBe(true);
		expect(isPublicHealthSummaryPath("/v1/health/", false)).toBe(true);
	});

	test("keeps fresh diagnostics authenticated", () => {
		expect(isPublicHealthSummaryPath("/v1/health", true)).toBe(false);
		expect(isPublicHealthSummaryPath("/v1/health/", true)).toBe(false);
	});

	test("does not exempt the liveness or readiness probes from the summary rule", () => {
		expect(isPublicHealthSummaryPath("/v1/health/live", false)).toBe(false);
		expect(isHealthSummaryPath("/metrics")).toBe(false);
	});
});

test.each([
	["/v1", true],
	["/v1/", true],
	["/v1/media", true],
	["/openapi", true],
	["/openapi/", true],
	["/openapi/json", true],
	["/v10", false],
	["/v1x", false],
	["/v1x/media", false],
	["/openapix", false],
	["/openapi2/json", false],
	["/", false],
	["", false],
	["/dashboard", false],
])("classifies %s as a web API path: %p", (pathname, expected) => {
	expect(isWebApiPath(pathname)).toBe(expected);
});

test.each([
	["/v1/playback-sessions/s1/cast/link/playlist", true],
	["/v1/playback-sessions/s1/cast/link/segments/seg-0001.m4s", true],
	["/v1/playback-sessions/s1/playlist", false],
	["/v1/playback-sessions/s1/cast/link/segments/a/b", false],
	["/v1/playback-sessions/s1/cast-links", false],
])("classifies %s as a cast stream path: %p", (pathname, expected) => {
	expect(isCastStreamPath(pathname)).toBe(expected);
});
