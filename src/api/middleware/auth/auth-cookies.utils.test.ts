import { expect, test } from "bun:test";
import { extractAuthCookies } from "./auth-cookies.utils";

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
