import { describe, expect, it } from "bun:test";

import { checkProperty, custom } from "../../../tests/helpers/property.helper";
import {
	escapeRegex,
	getPathname,
	getSearchParams,
	matchesIfNoneMatch,
	parseAllowedOrigins,
	parseOriginUrl,
	pathWithQuery,
	requestIdentityKey,
} from "./http.utils";

const identityCaseBaseHeaders = {
	authorization: "Bearer token",
	cookie: "session=abc",
	"x-profile-id": "profile-1",
	"x-api-key": "machine-key",
};

// Golden matrix: segment order is path, cookie, profile, auth, api key, with
// credential segments as SHA-256 hex; every key must stay byte-identical in
// both slot orders (plain-first and method-first).
const identityCases: ReadonlyArray<{
	name: string;
	url: string;
	method: string;
	headers: Record<string, string>;
	profileId?: string | undefined;
	plain: string;
	withMethod: string;
}> = [
	{
		name: "a GET with every credential",
		url: "http://localhost/v1/items?page=2&limit=20",
		method: "GET",
		headers: identityCaseBaseHeaders,
		plain:
			"/v1/items?page=2&limit=20\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		withMethod:
			"GET:/v1/items?page=2&limit=20\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
	},
	{
		name: "a POST with every credential",
		url: "http://localhost/v1/items?page=2&limit=20",
		method: "POST",
		headers: identityCaseBaseHeaders,
		plain:
			"/v1/items?page=2&limit=20\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		withMethod:
			"POST:/v1/items?page=2&limit=20\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
	},
	{
		name: "a HEAD with every credential",
		url: "http://localhost/v1/items?page=2&limit=20",
		method: "HEAD",
		headers: identityCaseBaseHeaders,
		plain:
			"/v1/items?page=2&limit=20\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		withMethod:
			"HEAD:/v1/items?page=2&limit=20\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
	},
	{
		name: "an OPTIONS with every credential",
		url: "http://localhost/v1/items?page=2&limit=20",
		method: "OPTIONS",
		headers: identityCaseBaseHeaders,
		plain:
			"/v1/items?page=2&limit=20\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		withMethod:
			"OPTIONS:/v1/items?page=2&limit=20\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
	},
	{
		name: "query parameters in a-then-b order",
		url: "http://localhost/v1/items?a=1&b=2",
		method: "GET",
		headers: identityCaseBaseHeaders,
		plain:
			"/v1/items?a=1&b=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		withMethod:
			"GET:/v1/items?a=1&b=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
	},
	{
		name: "query parameters in b-then-a order",
		url: "http://localhost/v1/items?b=2&a=1",
		method: "GET",
		headers: identityCaseBaseHeaders,
		plain:
			"/v1/items?b=2&a=1\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		withMethod:
			"GET:/v1/items?b=2&a=1\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
	},
	{
		name: "repeated query parameters",
		url: "http://localhost/v1/items?tag=a&tag=b&tag=a",
		method: "GET",
		headers: identityCaseBaseHeaders,
		plain:
			"/v1/items?tag=a&tag=b&tag=a\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		withMethod:
			"GET:/v1/items?tag=a&tag=b&tag=a\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
	},
	{
		name: "an empty path",
		url: "http://localhost",
		method: "GET",
		headers: identityCaseBaseHeaders,
		plain:
			"/\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		withMethod:
			"GET:/\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
	},
	{
		name: "an empty path with a query",
		url: "http://localhost?x=1",
		method: "GET",
		headers: identityCaseBaseHeaders,
		plain:
			"/?x=1\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		withMethod:
			"GET:/?x=1\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
	},
	{
		name: "percent-encoded path and query values",
		url: "http://localhost/v1/items/%20spaced%2Fslash?q=%C3%A9+%2B&empty=",
		method: "GET",
		headers: identityCaseBaseHeaders,
		plain:
			"/v1/items/%20spaced%2Fslash?q=%C3%A9+%2B&empty=\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		withMethod:
			"GET:/v1/items/%20spaced%2Fslash?q=%C3%A9+%2B&empty=\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
	},
	{
		name: "a resolved profile overriding the header profile",
		url: "http://localhost/v1/items?page=2",
		method: "GET",
		headers: identityCaseBaseHeaders,
		profileId: "profile-resolved",
		plain:
			"/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-resolved\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		withMethod:
			"GET:/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-resolved\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
	},
	{
		name: "an empty resolved profile overriding the header profile",
		url: "http://localhost/v1/items?page=2",
		method: "GET",
		headers: identityCaseBaseHeaders,
		profileId: "",
		plain:
			"/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		withMethod:
			"GET:/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
	},
	{
		name: "profile cookies in the cookie header",
		url: "http://localhost/v1/items?page=2",
		method: "GET",
		headers: { cookie: "session=abc; current_profile_id=profile-1; profile_unlock=token-1", authorization: "Bearer token" },
		plain:
			"/v1/items?page=2\u0000ca4ab993b519bc92eaf8f7529d3cac0026f34ef14aa78c113de7e99064264b12\u0000\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u0000",
		withMethod:
			"GET:/v1/items?page=2\u0000ca4ab993b519bc92eaf8f7529d3cac0026f34ef14aa78c113de7e99064264b12\u0000\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u0000",
	},
	{
		name: "no cookie header",
		url: "http://localhost/v1/items?page=2",
		method: "GET",
		headers: { authorization: "Bearer token" },
		plain: "/v1/items?page=2\u0000\u0000\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u0000",
		withMethod: "GET:/v1/items?page=2\u0000\u0000\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u0000",
	},
	{
		name: "no credentials at all",
		url: "http://localhost/v1/items?page=2",
		method: "GET",
		headers: {},
		plain: "/v1/items?page=2\u0000\u0000\u0000\u0000",
		withMethod: "GET:/v1/items?page=2\u0000\u0000\u0000\u0000",
	},
	{
		name: "a gzip Accept-Encoding offer",
		url: "http://localhost/v1/items?page=2",
		method: "GET",
		headers: { ...identityCaseBaseHeaders, "accept-encoding": "gzip" },
		plain:
			"/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		withMethod:
			"GET:/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
	},
	{
		name: "a br Accept-Encoding offer",
		url: "http://localhost/v1/items?page=2",
		method: "GET",
		headers: { ...identityCaseBaseHeaders, "accept-encoding": "br" },
		plain:
			"/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		withMethod:
			"GET:/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
	},
	{
		name: "an application/json Accept offer",
		url: "http://localhost/v1/items?page=2",
		method: "GET",
		headers: { ...identityCaseBaseHeaders, accept: "application/json" },
		plain:
			"/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		withMethod:
			"GET:/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
	},
	{
		name: "a text/html Accept offer",
		url: "http://localhost/v1/items?page=2",
		method: "GET",
		headers: { ...identityCaseBaseHeaders, accept: "text/html" },
		plain:
			"/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		withMethod:
			"GET:/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
	},
	{
		name: "a Vary request header",
		url: "http://localhost/v1/items?page=2",
		method: "GET",
		headers: { ...identityCaseBaseHeaders, vary: "Accept-Encoding" },
		plain:
			"/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		withMethod:
			"GET:/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
	},
	{
		name: "range and validator request headers",
		url: "http://localhost/v1/items?page=2",
		method: "GET",
		headers: { ...identityCaseBaseHeaders, "if-none-match": '"abc"', range: "bytes=0-99", "if-range": '"xyz"' },
		plain:
			"/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		withMethod:
			"GET:/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
	},
];

describe("requestIdentityKey", () => {
	const url = "http://localhost/v1/items?page=2";
	const headers = {
		authorization: "Bearer token",
		cookie: "session=abc",
		"x-profile-id": "profile-1",
		"x-api-key": "machine-key",
	};
	// The key segments are joined with a NUL, in the order path, cookie, profile, auth, api key; credentials are SHA-256 hex.
	const headerProfileKey =
		"/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034";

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
		expect(resolvedProfileKey).toBe(
			"/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-2\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		);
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
			"/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-2\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		);
	});

	it.each(identityCases)(
		"builds the literal key for $name in either slot order",
		({ url, method, headers: caseHeaders, profileId, plain, withMethod }) => {
			const plainFirst = new Request(url, { method, headers: caseHeaders });
			expect(requestIdentityKey(plainFirst, { profileId })).toBe(plain);
			expect(requestIdentityKey(plainFirst, { profileId, includeMethod: true })).toBe(withMethod);

			const methodFirst = new Request(url, { method, headers: caseHeaders });
			expect(requestIdentityKey(methodFirst, { profileId, includeMethod: true })).toBe(withMethod);
			expect(requestIdentityKey(methodFirst, { profileId })).toBe(plain);
		},
	);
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
	const dottedPathCases: ReadonlyArray<{ name: string; path: string; expected: string }> = [
		{ name: "a dot inside a file name", path: "/assets/app.bundle.js", expected: "/assets/app.bundle.js" },
		{ name: "a dot inside a middle segment", path: "/a.b/c", expected: "/a.b/c" },
		{ name: "a single dot segment", path: "/a/./b", expected: "/a/b" },
		{ name: "a double dot segment", path: "/a/../b", expected: "/b" },
		{ name: "an encoded dot segment without any literal dot", path: "/a/%2e/b", expected: "/a/%2e/b" },
		{ name: "an encoded double dot segment without any literal dot", path: "/a/%2E%2E/b", expected: "/a/%2E%2E/b" },
		{ name: "an encoded dot segment beside a dotted file name", path: "/a/%2e/b.txt", expected: "/a/b.txt" },
		{ name: "a mixed literal and encoded double dot segment", path: "/a/.%2e/b", expected: "/b" },
		{ name: "a mixed encoded and literal double dot segment", path: "/a/%2e./b", expected: "/b" },
		{ name: "a hidden segment", path: "/a/.hidden", expected: "/a/.hidden" },
		{ name: "a trailing dot in a segment", path: "/a/b.", expected: "/a/b." },
		{ name: "a trailing slash", path: "/a/b/", expected: "/a/b/" },
		{ name: "a lone single dot segment", path: "/.", expected: "/" },
		{ name: "a lone double dot segment", path: "/..", expected: "/" },
		{ name: "a trailing single dot segment", path: "/a/.", expected: "/a" },
		{ name: "a trailing double dot segment", path: "/a/..", expected: "/" },
		{ name: "an encoded slash segment", path: "/a/%2f/b", expected: "/a/%2f/b" },
		{ name: "an encoded slash segment in upper case", path: "/a/%2F/b", expected: "/a/%2F/b" },
		{ name: "a double-slash origin form", path: "//", expected: "/" },
		{ name: "an empty origin form", path: "", expected: "/" },
		{ name: "the root path", path: "/", expected: "/" },
	];

	it.each(dottedPathCases)("returns the literal pathname for $name", ({ path, expected }) => {
		expect(getPathname(path)).toBe(expected);
	});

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

	it("returns a fresh URL per parse, so a caller mutation cannot leak into the next parse", () => {
		const first = parseOriginUrl("http://localhost:3030/v1/health?fresh=1");
		first?.searchParams.set("fresh", "0");

		expect(parseOriginUrl("http://localhost:3030/v1/health?fresh=1")?.href).toBe("http://localhost:3030/v1/health?fresh=1");
	});

	it("returns isolated search params per read, so a caller mutation cannot leak into the next read", () => {
		getSearchParams("http://localhost:3030/v1/health?fresh=1").set("fresh", "0");

		expect(getSearchParams("http://localhost:3030/v1/health?fresh=1").get("fresh")).toBe("1");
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
