import { expect, test } from "bun:test";

import { adaptRequestCookiesDetailed } from "@/utils/http/cookie-scheme.utils";

import {
	extractAuthCookies,
	extractAuthCookiesForRequest,
	extractAuthCookiesFromPieces,
	stashAdaptedAuthPieces,
} from "./auth-cookies.utils";

// Expected values are pinned from Elysia's own cookie jar (`parseCookie` in
// elysia/dist/cookies.mjs on top of the `cookie` package): first occurrence
// wins, quotes are kept, values decode twice, malformed escapes become
// `null`, and `{...}`/`[...]` values parse as JSON.
test.each([
	["current_profile_id=profile-1; profile_unlock=unlock-1", "profile-1", "unlock-1"],
	['current_profile_id="profile-1"; profile_unlock="unlock-1"', '"profile-1"', '"unlock-1"'],
	["current_profile_id=profile%20one; profile_unlock=un%20lock", "profile one", "un lock"],
	["current_profile_id=a%2520b; profile_unlock=c%252Fd", "a b", "c/d"],
	["current_profile_id=caf%C3%A9; profile_unlock=%E2%82%AC", "café", "€"],
	["current_profile_id=caf%25C3%25A9", "café", undefined],
	['current_profile_id={"a":1}; profile_unlock={"x":2}', { a: 1 }, { x: 2 }],
	['current_profile_id=[1,2]; profile_unlock=["a"]', [1, 2], ["a"]],
	["current_profile_id={bad}; profile_unlock=[nope]", "{bad}", "[nope]"],
	["current_profile_id=%7B%22a%22%3A1%7D", { a: 1 }, undefined],
	["current_profile_id=%257B%2522a%2522%253A1%257D", { a: 1 }, undefined],
	["current_profile_id=first; current_profile_id=second; profile_unlock=u1; profile_unlock=u2", "first", "u1"],
	["current_profile_id=; current_profile_id=second", "", undefined],
	["current_profile_id = profile-1 ; profile_unlock\t=\tunlock-1\t", "profile-1", "unlock-1"],
	["current_profile_id=profile-1;profile_unlock=unlock-1", "profile-1", "unlock-1"],
	["current_profile_id=; profile_unlock=", "", ""],
	['current_profile_id="a;b"; profile_unlock="x;y"', '"a', '"x'],
	["current_profile_id=a=b=c; profile_unlock=x=y", "a=b=c", "x=y"],
	["garbage; current_profile_id=profile-1", "profile-1", undefined],
	["current_profile_id=   ; profile_unlock=u", "", "u"],
	["current_profile_id=%ZZ; profile_unlock=%", null, null],
	["current_profile_id=100%25; profile_unlock=%25", null, null],
	["current_profile_id=%C3; profile_unlock=%E2%82", null, null],
	["current_profile_id='profile-1'", "'profile-1'", undefined],
	["other_cookie=x", undefined, undefined],
])("reads the profile cookies from %s exactly as the Elysia jar did", (header, currentProfileId, profileUnlock) => {
	const cookies = extractAuthCookies(header);

	expect(cookies.currentProfileId).toEqual(currentProfileId);
	expect(cookies.profileUnlock).toEqual(profileUnlock);
});

test("a header without a cookie line yields no cookie values", () => {
	expect(extractAuthCookies(null)).toEqual({ currentProfileId: undefined, profileUnlock: undefined, sessionToken: undefined });
});

// Session-token rows pin the old resolver regex: the name must end exactly
// at `=`, the value is read untrimmed to the next `;`, decodes once, and a
// malformed escape reads as no token.
test.each([
	["better-auth.session_token=abc.sig", "abc.sig"],
	["__Secure-better-auth.session_token=abc.sig", "abc.sig"],
	["__Host-better-auth.session_token=abc.sig", "abc.sig"],
	["x=1; better-auth.session_token=abc.sig; y=2", "abc.sig"],
	["x=1;better-auth.session_token=abc.sig", "abc.sig"],
	["better-auth.session_token=first; better-auth.session_token=second", "first"],
	["__Secure-better-auth.session_token=first; better-auth.session_token=second", "first"],
	["better-auth.session_token=; better-auth.session_token=second", "second"],
	["better-auth.session_token=a%20b.sig", "a b.sig"],
	["better-auth.session_token=a%2520b.sig", "a%20b.sig"],
	["better-auth.session_token=100%25", "100%"],
	["better-auth.session_token=%ZZ", undefined],
	["better-auth.session_token=%ZZ; better-auth.session_token=second", undefined],
	['better-auth.session_token="abc.sig"', '"abc.sig"'],
	['better-auth.session_token="a;b"; y=2', '"a'],
	["better-auth.session_token=a=b=c", "a=b=c"],
	["better-auth.session_token =abc.sig", undefined],
	["better-auth.session_token= abc.sig", " abc.sig"],
	["better-auth.session_token=abc.sig ; y=2", "abc.sig "],
	["xbetter-auth.session_token=abc", undefined],
	["foo=better-auth.session_token=abc", undefined],
	["foo;better-auth.session_token=abc", "abc"],
	["better-auth.session_token=", undefined],
	["other=1", undefined],
])("reads the session token from %s exactly as the resolver regex did", (header, sessionToken) => {
	expect(extractAuthCookies(header).sessionToken).toBe(sessionToken);
});

const overHttp = { internalSecure: true, requestSecure: false };
const overHttps = { internalSecure: false, requestSecure: true };

// Fused rows: pieces collected by the adaptation scan, decoded by the derive's extractor.
// Expectations are the values extracting from the adapted header produced before the fusion.
test.each([
	[
		"plain session, profile and unlock cookies over HTTP",
		"better-auth.session_token=tok; current_profile_id=profile-1; profile_unlock=unlock-1",
		overHttp,
		{ currentProfileId: "profile-1", profileUnlock: "unlock-1", sessionToken: "tok" },
	],
	[
		"a plain-only session cookie dropped over HTTPS",
		"better-auth.session_token=injected; current_profile_id=p1",
		overHttps,
		{ currentProfileId: "p1", profileUnlock: undefined, sessionToken: undefined },
	],
	[
		"a __Host- session cookie ahead of the plain one over HTTP",
		"__Host-better-auth.session_token=hosttok; better-auth.session_token=plaintok; current_profile_id=p1",
		overHttp,
		{ currentProfileId: "p1", profileUnlock: undefined, sessionToken: "hosttok" },
	],
	[
		"a __Host- session cookie behind a dropped plain one over HTTPS",
		"better-auth.session_token=plaintok; __Host-better-auth.session_token=hosttok",
		overHttps,
		{ currentProfileId: undefined, profileUnlock: undefined, sessionToken: "hosttok" },
	],
	[
		"both session forms over HTTP, the plain value chosen",
		"__Secure-better-auth.session_token=old; better-auth.session_token=new; current_profile_id=p1",
		overHttp,
		{ currentProfileId: "p1", profileUnlock: undefined, sessionToken: "new" },
	],
	[
		"a malformed session escape over HTTP blocks the later __Host- cookie",
		"better-auth.session_token=%ZZ; __Host-better-auth.session_token=hosttok; current_profile_id=p1",
		overHttp,
		{ currentProfileId: "p1", profileUnlock: undefined, sessionToken: undefined },
	],
	[
		"an empty session value over HTTP falls through to the __Host- cookie",
		"better-auth.session_token=; __Host-better-auth.session_token=hosttok",
		overHttp,
		{ currentProfileId: undefined, profileUnlock: undefined, sessionToken: "hosttok" },
	],
	[
		"malformed profile escapes over HTTP",
		"current_profile_id=%ZZ; profile_unlock=%25; better-auth.session_token=t",
		overHttp,
		{ currentProfileId: null, profileUnlock: null, sessionToken: "t" },
	],
	[
		"a JSON profile value over HTTP",
		'current_profile_id={"a":1}; better-auth.session_token=t',
		overHttp,
		{ currentProfileId: { a: 1 }, profileUnlock: undefined, sessionToken: "t" },
	],
	[
		"a quoted profile value over HTTP",
		'current_profile_id="p1"; better-auth.session_token=t',
		overHttp,
		{ currentProfileId: '"p1"', profileUnlock: undefined, sessionToken: "t" },
	],
	[
		"a spaced profile name and value over HTTP",
		"current_profile_id = p1 ; better-auth.session_token=t",
		overHttp,
		{ currentProfileId: "p1", profileUnlock: undefined, sessionToken: "t" },
	],
	[
		"an escaped session token over HTTP",
		"better-auth.session_token=a%20b.sig; current_profile_id=p1",
		overHttp,
		{ currentProfileId: "p1", profileUnlock: undefined, sessionToken: "a b.sig" },
	],
	[
		"a session value with edge spaces over HTTP",
		"better-auth.session_token= abc.sig ; current_profile_id=p1",
		overHttp,
		{ currentProfileId: "p1", profileUnlock: undefined, sessionToken: " abc.sig" },
	],
	[
		"chunked session-data cookies beside the session token over HTTP",
		"better-auth.session_data.0=a; better-auth.session_data.1=b; better-auth.session_token=tok; current_profile_id=p1",
		overHttp,
		{ currentProfileId: "p1", profileUnlock: undefined, sessionToken: "tok" },
	],
])("decodes the fused pieces for %s exactly as the adapted header did", (_name, header, scheme, expected) => {
	const adapted = adaptRequestCookiesDetailed(header, scheme);

	expect(adapted.scanned).toBe(true);
	expect(extractAuthCookiesFromPieces(adapted)).toEqual(expected);
});

test("repeated extraction from stashed pieces on the same request yields the same cookie values", () => {
	const header = "better-auth.session_token=tok; current_profile_id=profile-1; profile_unlock=unlock-1";
	const request = new Request("http://localhost/v1/me", { headers: { cookie: header } });
	stashAdaptedAuthPieces(request, adaptRequestCookiesDetailed(header, overHttp));

	expect(extractAuthCookiesForRequest(request)).toEqual({
		currentProfileId: "profile-1",
		profileUnlock: "unlock-1",
		sessionToken: "tok",
	});
	expect(extractAuthCookiesForRequest(request)).toEqual({
		currentProfileId: "profile-1",
		profileUnlock: "unlock-1",
		sessionToken: "tok",
	});
});

test("a request with no stashed pieces falls back to extracting its header", () => {
	const request = new Request("http://localhost/v1/me", {
		headers: { cookie: "current_profile_id=profile-1; better-auth.session_token=tok" },
	});

	expect(extractAuthCookiesForRequest(request)).toEqual({
		currentProfileId: "profile-1",
		profileUnlock: undefined,
		sessionToken: "tok",
	});
});

test("a request without a cookie header yields no cookie values", () => {
	expect(extractAuthCookiesForRequest(new Request("http://localhost/v1/me"))).toEqual({
		currentProfileId: undefined,
		profileUnlock: undefined,
		sessionToken: undefined,
	});
});

test("stashed pieces with no session cookie yield no token even when the raw header carries one", () => {
	const request = new Request("http://localhost/v1/me", { headers: { cookie: "better-auth.session_token=plaintok" } });
	stashAdaptedAuthPieces(request, adaptRequestCookiesDetailed("better-auth.session_token=plaintok", overHttps));

	expect(extractAuthCookiesForRequest(request)).toEqual({
		currentProfileId: undefined,
		profileUnlock: undefined,
		sessionToken: undefined,
	});
});
