import { afterEach, describe, expect, test } from "bun:test";

import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";

import { checkProperty, custom } from "../../../tests/helpers/property.helper";
import {
	adaptRequestCookies,
	adaptRequestCookiesDetailed,
	adaptSetCookie,
	isSecureRequest,
	resolveSecureRequest,
	secureCookiesWarningNeeded,
} from "./cookie-scheme.utils";

const LAN_HTTP = "http://192.168.1.20:3030/v1/me";
const PUBLIC_HTTPS = "https://rv.lan/v1/me";

describe("resolveSecureRequest", () => {
	test.each([
		[
			"APP_SECURE=true is a ceiling on a plain HTTP request",
			{ appSecure: "true" as const, url: LAN_HTTP, forwardedProto: null, trustedProxyCount: 0 },
			false,
		],
		[
			"APP_SECURE=true still marks an HTTPS request Secure",
			{ appSecure: "true" as const, url: PUBLIC_HTTPS, forwardedProto: null, trustedProxyCount: 0 },
			true,
		],
		[
			"APP_SECURE=true keeps a forwarded HTTPS hop behind a trusted proxy",
			{ appSecure: "true" as const, url: LAN_HTTP, forwardedProto: "https", trustedProxyCount: 1 },
			true,
		],
		[
			"APP_SECURE=true is downgraded when the trusted proxy attests plain HTTP",
			{ appSecure: "true" as const, url: LAN_HTTP, forwardedProto: "http", trustedProxyCount: 1 },
			false,
		],
		[
			"APP_SECURE=true still forces Secure when the request scheme is unknown",
			{ appSecure: "true" as const, url: "/v1/health", forwardedProto: null, trustedProxyCount: 0 },
			true,
		],
		[
			"APP_SECURE=false never marks an HTTPS request Secure",
			{ appSecure: "false" as const, url: PUBLIC_HTTPS, forwardedProto: null, trustedProxyCount: 0 },
			false,
		],
		[
			"an HTTPS request is Secure when APP_SECURE is unset",
			{ appSecure: undefined, url: PUBLIC_HTTPS, forwardedProto: null, trustedProxyCount: 0 },
			true,
		],
		[
			"a plain HTTP request from a LAN address is not Secure",
			{ appSecure: undefined, url: LAN_HTTP, forwardedProto: null, trustedProxyCount: 0 },
			false,
		],
		[
			"X-Forwarded-Proto https counts behind a trusted proxy",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: "https", trustedProxyCount: 1 },
			true,
		],
		[
			"X-Forwarded-Proto is ignored when no proxy is trusted",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: "https", trustedProxyCount: 0 },
			false,
		],
		[
			"the hop nearest the server decides the forwarded scheme",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: "https, http", trustedProxyCount: 1 },
			false,
		],
		[
			"a host-less origin-form URL is not Secure by itself",
			{ appSecure: undefined, url: "/v1/health", forwardedProto: null, trustedProxyCount: 0 },
			false,
		],
		[
			"a host-less URL behind a trusted proxy takes the forwarded scheme",
			{ appSecure: undefined, url: "/v1/health", forwardedProto: "https", trustedProxyCount: 1 },
			true,
		],
		["an empty URL is not Secure", { appSecure: undefined, url: "", forwardedProto: null, trustedProxyCount: 0 }, false],
		[
			"an uppercase HTTPS URL is Secure when APP_SECURE is unset",
			{ appSecure: undefined, url: "HTTPS://rv.lan/v1/me", forwardedProto: null, trustedProxyCount: 0 },
			true,
		],
		[
			"a mixed-case HTTPS URL is Secure when APP_SECURE is unset",
			{ appSecure: undefined, url: "HtTpS://rv.lan/v1/me", forwardedProto: null, trustedProxyCount: 0 },
			true,
		],
		[
			"an HTTPS URL stays Secure when the forwarded scheme is plain HTTP",
			{ appSecure: undefined, url: PUBLIC_HTTPS, forwardedProto: "http", trustedProxyCount: 1 },
			true,
		],
		[
			"a garbage forwarded scheme behind a trusted proxy is not Secure",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: "garbage", trustedProxyCount: 2 },
			false,
		],
		[
			"an uppercase forwarded HTTPS behind two trusted proxies is Secure",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: "HTTPS", trustedProxyCount: 2 },
			true,
		],
		[
			"a garbage last forwarded hop is not Secure even when an earlier hop is HTTPS",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: "https, garbage", trustedProxyCount: 1 },
			false,
		],
		[
			"APP_SECURE=false overrides a trusted forwarded HTTPS scheme",
			{ appSecure: "false" as const, url: LAN_HTTP, forwardedProto: "https", trustedProxyCount: 2 },
			false,
		],
	])("%s", (_name, input, expected) => {
		expect(resolveSecureRequest(input)).toBe(expected);
	});
});

describe("resolveSecureRequest forwarded hops", () => {
	test.each([
		[
			"a forwarded plain HTTP scheme behind a trusted proxy is not Secure",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: "http", trustedProxyCount: 1 },
			false,
		],
		[
			"the last forwarded hop decides when the comma has no following space",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: "https,http", trustedProxyCount: 1 },
			false,
		],
		[
			"the last forwarded hop decides with two trusted proxies",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: "https, http", trustedProxyCount: 2 },
			false,
		],
		[
			"a forwarded HTTPS hop after a comma and space is Secure behind two trusted proxies",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: "http, https", trustedProxyCount: 2 },
			true,
		],
		[
			"a forwarded HTTPS hop after a comma and space is Secure behind a trusted proxy",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: "http, https", trustedProxyCount: 1 },
			true,
		],
		[
			"a trailing comma leaves an empty last hop that is not Secure",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: "https,", trustedProxyCount: 1 },
			false,
		],
		[
			"a leading comma does not hide a forwarded HTTPS hop",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: ",https", trustedProxyCount: 1 },
			true,
		],
		[
			"spaces around the last forwarded hop are ignored",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: " , https ", trustedProxyCount: 1 },
			true,
		],
		[
			"an empty forwarded scheme behind a trusted proxy is not Secure",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: "", trustedProxyCount: 1 },
			false,
		],
		[
			"a comma-only forwarded scheme behind a trusted proxy is not Secure",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: ",", trustedProxyCount: 1 },
			false,
		],
		[
			"the last of many forwarded hops decides the scheme when it is HTTPS",
			{
				appSecure: undefined,
				url: "http://rv.lan/v1/me",
				forwardedProto: "https,http,https,http,https",
				trustedProxyCount: 1,
			},
			true,
		],
		[
			"the last of many forwarded hops decides the scheme when it is HTTP",
			{
				appSecure: undefined,
				url: "http://rv.lan/v1/me",
				forwardedProto: "http,https,http,https,http",
				trustedProxyCount: 1,
			},
			false,
		],
		[
			"a tab before the last forwarded hop is ignored",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: "http,\thttps", trustedProxyCount: 1 },
			true,
		],
		[
			"tabs around a single forwarded HTTPS value are ignored",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: "\thttps\t", trustedProxyCount: 1 },
			true,
		],
		[
			"empty forwarded hops between commas do not change the last hop",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: "https,,https", trustedProxyCount: 1 },
			true,
		],
		[
			"a whitespace-only last forwarded hop is not Secure",
			{ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto: "https, ", trustedProxyCount: 1 },
			false,
		],
	])("%s", (_name, input, expected) => {
		expect(resolveSecureRequest(input)).toBe(expected);
	});
});

describe("secureCookiesWarningNeeded", () => {
	test.each([
		[
			"warns for an https public URL with no Secure configuration and no trusted proxy",
			{ publicUrl: "https://rv.example.com", appSecure: undefined, trustedProxyCount: 0 },
			true,
		],
		[
			"warns for an https public URL when APP_SECURE is false",
			{ publicUrl: "https://rv.example.com", appSecure: "false" as const, trustedProxyCount: 0 },
			true,
		],
		[
			"warns for an https public URL when APP_SECURE is false behind a trusted proxy",
			{ publicUrl: "https://rv.example.com", appSecure: "false" as const, trustedProxyCount: 1 },
			true,
		],
		[
			"does not warn for an https public URL with APP_SECURE true and a trusted proxy",
			{ publicUrl: "https://rv.example.com", appSecure: "true" as const, trustedProxyCount: 1 },
			false,
		],
		[
			"warns for APP_SECURE true without a trusted proxy",
			{ publicUrl: "https://rv.example.com", appSecure: "true" as const, trustedProxyCount: 0 },
			true,
		],
		[
			"does not warn for an https public URL behind a trusted proxy",
			{ publicUrl: "https://rv.example.com", appSecure: undefined, trustedProxyCount: 1 },
			false,
		],
		["does not warn for a plain http public URL", { publicUrl: "http://rv.lan:3030", appSecure: undefined, trustedProxyCount: 0 }, false],
		["does not warn without a public URL", { publicUrl: undefined, appSecure: undefined, trustedProxyCount: 0 }, false],
		[
			"warns when APP_SECURE is false behind a trusted proxy even without a public URL",
			{ publicUrl: undefined, appSecure: "false" as const, trustedProxyCount: 1 },
			true,
		],
		["does not warn for a malformed public URL", { publicUrl: "not a url", appSecure: undefined, trustedProxyCount: 0 }, false],
	])("%s", (_name, input, expected) => {
		expect(secureCookiesWarningNeeded(input)).toBe(expected);
	});
});

describe("adaptRequestCookies", () => {
	test("gives a plain HTTP request the session cookie under the plain name Better Auth's client stored", () => {
		const header = "theme=dark; better-auth.session_token=tok-1; lang=en";

		expect(adaptRequestCookies(header, { internalSecure: true, requestSecure: false })).toBe(
			"theme=dark; __Secure-better-auth.session_token=tok-1; lang=en",
		);
	});

	test("prefers the plain name over HTTP when a client replays both names", () => {
		const header = "__Secure-better-auth.session_token=old; better-auth.session_token=new";

		expect(adaptRequestCookies(header, { internalSecure: true, requestSecure: false })).toBe("__Secure-better-auth.session_token=new");
	});

	test("ignores a plain session cookie over HTTPS and reads the prefixed one", () => {
		const header = "better-auth.session_token=injected; __Secure-better-auth.session_token=real";

		expect(adaptRequestCookies(header, { internalSecure: false, requestSecure: true })).toBe("better-auth.session_token=real");
	});

	test("drops a plain-only session cookie over HTTPS", () => {
		expect(adaptRequestCookies("better-auth.session_token=injected", { internalSecure: false, requestSecure: true })).toBe("");
	});

	test("renames every chunk of a split cookie", () => {
		const header = "better-auth.session_data.0=a; better-auth.session_data.1=b";

		expect(adaptRequestCookies(header, { internalSecure: true, requestSecure: false })).toBe(
			"__Secure-better-auth.session_data.0=a; __Secure-better-auth.session_data.1=b",
		);
	});

	test("leaves the header untouched when the scheme matches Better Auth's naming", () => {
		const header = "__Secure-better-auth.session_token=tok-1; theme=dark";

		expect(adaptRequestCookies(header, { internalSecure: true, requestSecure: true })).toBe(header);
	});
});

const overHttp = { internalSecure: true, requestSecure: false };
const overHttps = { internalSecure: false, requestSecure: true };

describe("adaptRequestCookies auth cookie forms", () => {
	test.each([
		[
			"uses the prefixed cookie over HTTP when no plain one was sent",
			"__Secure-better-auth.session_token=tok-1; theme=dark",
			overHttp,
			"__Secure-better-auth.session_token=tok-1; theme=dark",
		],
		[
			"renames the prefixed cookie to the plain name over HTTPS",
			"__Secure-better-auth.session_token=tok-1; theme=dark",
			overHttps,
			"better-auth.session_token=tok-1; theme=dark",
		],
		[
			"passes a __Host- cookie through untouched over HTTP",
			"__Host-better-auth.session_token=tok-1; theme=dark",
			overHttp,
			"__Host-better-auth.session_token=tok-1; theme=dark",
		],
		[
			"rewrites the plain cookie beside a __Host- cookie over HTTP",
			"__Host-better-auth.session_token=hostval; better-auth.session_token=plainval",
			overHttp,
			"__Host-better-auth.session_token=hostval; __Secure-better-auth.session_token=plainval",
		],
		[
			"keeps the quotes of a quoted value over HTTP",
			'better-auth.session_token="tok 1"; theme=dark',
			overHttp,
			'__Secure-better-auth.session_token="tok 1"; theme=dark',
		],
		[
			"splits a quoted value at its inner semicolon over HTTP",
			'better-auth.session_token="a;b"; theme=dark',
			overHttp,
			'__Secure-better-auth.session_token="a; b"; theme=dark',
		],
		[
			"keeps the spaces around the separator of an auth cookie over HTTP",
			"better-auth.session_token = tok-1 ; theme = dark",
			overHttp,
			"__Secure-better-auth.session_token = tok-1; theme = dark",
		],
		[
			"keeps a spaced prefixed name separate from the plain name over HTTP",
			"__Secure-better-auth.session_token =old; better-auth.session_token=new",
			overHttp,
			"__Secure-better-auth.session_token =old; __Secure-better-auth.session_token=new",
		],
		[
			"keeps an empty auth value over HTTP",
			"better-auth.session_token=; theme=dark",
			overHttp,
			"__Secure-better-auth.session_token=; theme=dark",
		],
		[
			"prefers an empty plain value over a prefixed one over HTTP",
			"__Secure-better-auth.session_token=old; better-auth.session_token=",
			overHttp,
			"__Secure-better-auth.session_token=",
		],
	])("%s", (_name, header, scheme, expected) => {
		expect(adaptRequestCookies(header, scheme)).toBe(expected);
	});
});

describe("adaptRequestCookies segment handling", () => {
	test.each([
		[
			"keeps the first of duplicate plain auth cookies over HTTP",
			"better-auth.session_token=first; better-auth.session_token=second",
			overHttp,
			"__Secure-better-auth.session_token=first",
		],
		[
			"keeps both duplicate unrelated cookies over HTTP",
			"theme=dark; theme=light; better-auth.session_token=t",
			overHttp,
			"theme=dark; theme=light; __Secure-better-auth.session_token=t",
		],
		["returns an empty header for no cookies over HTTP", "", overHttp, ""],
		["returns an empty header for a whitespace-only header", "   ", overHttp, ""],
		["returns an empty header for separators only", " ; ; ", overHttp, ""],
		["passes unrelated cookies over HTTPS in order", "theme=dark; lang=en", overHttps, "theme=dark; lang=en"],
		[
			"gives a valueless auth cookie an empty value over HTTP",
			"better-auth.session_token; theme=dark",
			overHttp,
			"__Secure-better-auth.session_token=; theme=dark",
		],
		["drops a valueless plain auth cookie over HTTPS", "better-auth.session_token; theme=dark", overHttps, "theme=dark"],
		[
			"keeps further equals signs in auth and unrelated values over HTTP",
			"better-auth.session_token=a=b=c; theme=x=y",
			overHttp,
			"__Secure-better-auth.session_token=a=b=c; theme=x=y",
		],
		[
			"drops empty segments between separators over HTTP",
			"theme=dark;; ;better-auth.session_token=t;;",
			overHttp,
			"theme=dark; __Secure-better-auth.session_token=t",
		],
		[
			"leaves an auth name without the dot separator untouched over HTTP",
			"better-auth=v; better-authx.y=z",
			overHttp,
			"better-auth=v; better-authx.y=z",
		],
		[
			"leaves a doubly prefixed auth name untouched over HTTP",
			"__Secure-__Secure-better-auth.session_token=v",
			overHttp,
			"__Secure-__Secure-better-auth.session_token=v",
		],
	])("%s", (_name, header, scheme, expected) => {
		expect(adaptRequestCookies(header, scheme)).toBe(expected);
	});
});

describe("adaptRequestCookiesDetailed auth pieces", () => {
	test.each([
		[
			"collects the session candidate and profile values on a scheme mismatch over HTTP",
			"theme=dark; better-auth.session_token=tok-1; current_profile_id=profile-1",
			overHttp,
			{
				adapted: "theme=dark; __Secure-better-auth.session_token=tok-1; current_profile_id=profile-1",
				scanned: true,
				profileValue: "profile-1",
				unlockValue: undefined,
				sessionCandidates: [{ outputIndex: 1, rawValue: "tok-1" }],
			},
		],
		[
			"collects nothing on a scheme match and leaves the header untouched",
			"__Secure-better-auth.session_token=tok-1; current_profile_id=profile-1",
			{ internalSecure: true, requestSecure: true },
			{
				adapted: "__Secure-better-auth.session_token=tok-1; current_profile_id=profile-1",
				scanned: false,
				profileValue: undefined,
				unlockValue: undefined,
				sessionCandidates: [],
			},
		],
		[
			"drops the plain session candidate over HTTPS and keeps the profile value",
			"better-auth.session_token=injected; current_profile_id=p1",
			overHttps,
			{
				adapted: "current_profile_id=p1",
				scanned: true,
				profileValue: "p1",
				unlockValue: undefined,
				sessionCandidates: [],
			},
		],
		[
			"orders a __Host- candidate before the chosen auth slot over HTTP",
			"__Host-better-auth.session_token=hosttok; better-auth.session_token=plaintok",
			overHttp,
			{
				adapted: "__Host-better-auth.session_token=hosttok; __Secure-better-auth.session_token=plaintok",
				scanned: true,
				profileValue: undefined,
				unlockValue: undefined,
				sessionCandidates: [
					{ outputIndex: 0, rawValue: "hosttok" },
					{ outputIndex: 1, rawValue: "plaintok" },
				],
			},
		],
		[
			"keeps only the chosen plain value when both session forms were sent over HTTP",
			"__Secure-better-auth.session_token=old; better-auth.session_token=new",
			overHttp,
			{
				adapted: "__Secure-better-auth.session_token=new",
				scanned: true,
				profileValue: undefined,
				unlockValue: undefined,
				sessionCandidates: [{ outputIndex: 0, rawValue: "new" }],
			},
		],
		[
			"collects the unlock value beside renamed session-data chunks over HTTP",
			"better-auth.session_data.0=a; better-auth.session_data.1=b; better-auth.session_token=tok; profile_unlock=unlock-1",
			overHttp,
			{
				adapted:
					"__Secure-better-auth.session_data.0=a; __Secure-better-auth.session_data.1=b; __Secure-better-auth.session_token=tok; profile_unlock=unlock-1",
				scanned: true,
				profileValue: undefined,
				unlockValue: "unlock-1",
				sessionCandidates: [{ outputIndex: 2, rawValue: "tok" }],
			},
		],
		[
			"keeps a present empty profile cookie distinct from an absent one over HTTP",
			"current_profile_id=; better-auth.session_token=t",
			overHttp,
			{
				adapted: "current_profile_id=; __Secure-better-auth.session_token=t",
				scanned: true,
				profileValue: "",
				unlockValue: undefined,
				sessionCandidates: [{ outputIndex: 1, rawValue: "t" }],
			},
		],
		[
			"keeps the raw spaced profile value for the derive to trim over HTTP",
			"current_profile_id = p1 ; theme=dark",
			overHttp,
			{
				adapted: "current_profile_id = p1; theme=dark",
				scanned: true,
				profileValue: " p1",
				unlockValue: undefined,
				sessionCandidates: [],
			},
		],
		[
			"scans a separators-only header over HTTP and collects no pieces",
			" ; ; ",
			overHttp,
			{
				adapted: "",
				scanned: true,
				profileValue: undefined,
				unlockValue: undefined,
				sessionCandidates: [],
			},
		],
	])("%s", (_name, header, scheme, expected) => {
		const result = adaptRequestCookiesDetailed(header, scheme);

		expect(result.adapted).toBe(expected.adapted);
		expect(result.scanned).toBe(expected.scanned);
		expect(result.profileValue).toEqual(expected.profileValue);
		expect(result.unlockValue).toEqual(expected.unlockValue);
		expect(result.sessionCandidates).toEqual(expected.sessionCandidates);
	});
});

describe("adaptSetCookie", () => {
	test("sends a plain HTTP client the unprefixed session cookie without Secure", () => {
		const setCookie = "__Secure-better-auth.session_token=tok-1; Max-Age=604800; Path=/; HttpOnly; SameSite=lax; Secure";

		expect(adaptSetCookie(setCookie, { internalSecure: true, requestSecure: false })).toBe(
			"better-auth.session_token=tok-1; Max-Age=604800; Path=/; HttpOnly; SameSite=lax",
		);
	});

	test("sends an HTTPS client the prefixed session cookie with Secure", () => {
		const setCookie = "better-auth.session_token=tok-1; Path=/; HttpOnly; SameSite=lax; Max-Age=604800";

		expect(adaptSetCookie(setCookie, { internalSecure: false, requestSecure: true })).toBe(
			"__Secure-better-auth.session_token=tok-1; Path=/; HttpOnly; SameSite=lax; Max-Age=604800; Secure",
		);
	});

	test("removes Secure from an application cookie for a plain HTTP client and keeps its name", () => {
		const setCookie = "current_profile_id=p-1; Path=/; SameSite=Lax; Max-Age=604800; Secure";

		expect(adaptSetCookie(setCookie, { internalSecure: true, requestSecure: false })).toBe(
			"current_profile_id=p-1; Path=/; SameSite=Lax; Max-Age=604800",
		);
	});

	test("keeps the Domain attribute while changing the prefix and Secure", () => {
		const setCookie = "__Secure-better-auth.session_token=tok-1; Domain=.rv.lan; Path=/; Secure";

		expect(adaptSetCookie(setCookie, { internalSecure: true, requestSecure: false })).toBe(
			"better-auth.session_token=tok-1; Domain=.rv.lan; Path=/",
		);
	});

	test("expires the plain cookie for a plain HTTP client on sign-out", () => {
		const setCookie = "__Secure-better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; SameSite=lax; Secure";

		expect(adaptSetCookie(setCookie, { internalSecure: true, requestSecure: false })).toBe(
			"better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; SameSite=lax",
		);
	});

	test("leaves the cookie untouched when the scheme matches Better Auth's naming", () => {
		const setCookie = "__Secure-better-auth.session_token=tok-1; Path=/; HttpOnly; Secure";

		expect(adaptSetCookie(setCookie, { internalSecure: true, requestSecure: true })).toBe(setCookie);
	});
});

describe("resolveSecureRequest properties", () => {
	const HOP = ["https", "http", "HTTPS", " http ", "hTTpS", "", "wss"];

	test("a forwarded scheme counts only from its last hop", () => {
		checkProperty(
			custom((random) => ({
				hops: Array.from({ length: 1 + Math.floor(random() * 4) }, () => HOP[Math.floor(random() * HOP.length)] ?? "http"),
			})),
			({ hops }) => {
				const last = hops.at(-1)?.trim().toLowerCase();

				expect(
					resolveSecureRequest({
						appSecure: undefined,
						url: "http://rv.lan/v1/me",
						forwardedProto: hops.join(","),
						trustedProxyCount: 1,
					}),
				).toBe(last === "https");
			},
		);
	});

	test("no forwarded scheme is trusted without a trusted proxy", () => {
		checkProperty(
			custom((random) =>
				Array.from({ length: Math.floor(random() * 4) }, () => HOP[Math.floor(random() * HOP.length)] ?? "http").join(","),
			),
			(forwardedProto) => {
				expect(resolveSecureRequest({ appSecure: undefined, url: "http://rv.lan/v1/me", forwardedProto, trustedProxyCount: 0 })).toBe(
					false,
				);
			},
		);
	});

	test("APP_SECURE=false never marks a request Secure", () => {
		checkProperty(
			custom((random) => ({
				url: random() < 0.5 ? "http://rv.lan/x" : "https://rv.lan/x",
				forwardedProto: random() < 0.5 ? "https" : "http",
				trustedProxyCount: Math.floor(random() * 3),
			})),
			(input) => {
				expect(resolveSecureRequest({ ...input, appSecure: "false" })).toBe(false);
			},
		);
	});

	test("APP_SECURE=true is a ceiling on a plainly HTTP request", () => {
		checkProperty(
			custom((random) => ({
				forwardedProto: random() < 0.5 ? "http" : null,
				trustedProxyCount: Math.floor(random() * 3),
			})),
			(input) => {
				expect(resolveSecureRequest({ ...input, appSecure: "true", url: "http://rv.lan/x" })).toBe(false);
			},
		);
	});
});

describe("isSecureRequest header reads", () => {
	const originalAppSecure = env.APP_SECURE;
	const originalTrustedProxyCount = serverConfig.network.trustedProxyCount;

	afterEach(() => {
		env.APP_SECURE = originalAppSecure;
		serverConfig.network.trustedProxyCount = originalTrustedProxyCount;
	});

	function requestWithForwardedProto(url: string, forwardedProto: string | null, headerReads: string[]): Request {
		const request = new Request(url);
		Object.defineProperty(request, "headers", {
			value: {
				get: (name: string) => {
					headerReads.push(name);

					return name.toLowerCase() === "x-forwarded-proto" ? forwardedProto : null;
				},
			},
		});

		return request;
	}

	test("ignores X-Forwarded-Proto and never reads it when no proxy is trusted", () => {
		env.APP_SECURE = undefined;
		serverConfig.network.trustedProxyCount = 0;
		const headerReads: string[] = [];
		const request = requestWithForwardedProto(LAN_HTTP, "https", headerReads);

		expect(isSecureRequest(request)).toBe(false);
		expect(headerReads).toEqual([]);
	});

	test("marks an HTTPS request Secure without reading X-Forwarded-Proto", () => {
		env.APP_SECURE = undefined;
		serverConfig.network.trustedProxyCount = 1;
		const headerReads: string[] = [];
		const request = requestWithForwardedProto(PUBLIC_HTTPS, "http", headerReads);

		expect(isSecureRequest(request)).toBe(true);
		expect(headerReads).toEqual([]);
	});

	test("does not mark a plain HTTP request Secure from APP_SECURE=true without reading X-Forwarded-Proto when no proxy is trusted", () => {
		env.APP_SECURE = "true";
		serverConfig.network.trustedProxyCount = 0;
		const headerReads: string[] = [];
		const request = requestWithForwardedProto(LAN_HTTP, "http", headerReads);

		expect(isSecureRequest(request)).toBe(false);
		expect(headerReads).toEqual([]);
	});

	test("keeps APP_SECURE=true Secure on a plain HTTP request when a trusted proxy attests HTTPS", () => {
		env.APP_SECURE = "true";
		serverConfig.network.trustedProxyCount = 1;
		const headerReads: string[] = [];
		const request = requestWithForwardedProto(LAN_HTTP, "https", headerReads);

		expect(isSecureRequest(request)).toBe(true);
		expect(headerReads).toEqual(["x-forwarded-proto"]);
	});

	test("never marks a request Secure from APP_SECURE=false without reading X-Forwarded-Proto", () => {
		env.APP_SECURE = "false";
		const headerReads: string[] = [];
		const request = requestWithForwardedProto(PUBLIC_HTTPS, "https", headerReads);

		expect(isSecureRequest(request)).toBe(false);
		expect(headerReads).toEqual([]);
	});

	test("reads X-Forwarded-Proto once for a plain HTTP request behind a trusted proxy", () => {
		env.APP_SECURE = undefined;
		serverConfig.network.trustedProxyCount = 1;
		const headerReads: string[] = [];
		const request = requestWithForwardedProto(LAN_HTTP, "https", headerReads);

		expect(isSecureRequest(request)).toBe(true);
		expect(headerReads).toEqual(["x-forwarded-proto"]);
	});
});
