import { describe, expect, test } from "bun:test";
import {
	CLIENT_IP_HEADER,
	getStampedClientIp,
	isLocalClientAddress,
	isSameNetwork,
	normalizeIp,
	resolveClientIp,
	toRateLimitKey,
} from "./client-ip.utils";

describe("stamped client ip", () => {
	test("reads the ip the middleware stamped on the request", () => {
		expect(getStampedClientIp(new Headers({ [CLIENT_IP_HEADER]: "192.0.2.10" }))).toBe("192.0.2.10");
	});

	test("ignores client-controlled forwarding headers", () => {
		expect(getStampedClientIp(new Headers({ "x-forwarded-for": "192.0.2.10, 198.51.100.4" }))).toBeNull();
		expect(getStampedClientIp(new Headers({ "x-real-ip": "192.0.2.20" }))).toBeNull();
	});

	test("is null when the request carries no stamped ip", () => {
		expect(getStampedClientIp(new Headers())).toBeNull();
		expect(getStampedClientIp(undefined)).toBeNull();
	});
});

describe("normalizeIp", () => {
	test("unwraps IPv4-mapped IPv6 and bracketed IPv6", () => {
		expect(normalizeIp("::ffff:10.0.0.5")).toBe("10.0.0.5");
		expect(normalizeIp("[2001:db8::1]")).toBe("2001:db8::1");
		expect(normalizeIp(" 192.0.2.10 ")).toBe("192.0.2.10");
	});

	test("rejects anything that is not an IP", () => {
		expect(normalizeIp("evil.example")).toBeNull();
		expect(normalizeIp("999.1.1.1")).toBeNull();
		expect(normalizeIp("")).toBeNull();
		expect(normalizeIp(null)).toBeNull();
	});
});

describe("resolveClientIp", () => {
	test("ignores X-Forwarded-For entirely without trusted proxies", () => {
		expect(resolveClientIp({ remoteAddress: "::ffff:203.0.113.9", forwardedFor: "1.2.3.4", trustedProxyCount: 0 })).toBe("203.0.113.9");
		expect(resolveClientIp({ remoteAddress: null, forwardedFor: "1.2.3.4", trustedProxyCount: 0 })).toBeNull();
	});

	test("takes the hop attested by the single trusted proxy, not the client-written one", () => {
		expect(resolveClientIp({ remoteAddress: "10.0.0.1", forwardedFor: "203.0.113.9", trustedProxyCount: 1 })).toBe("203.0.113.9");
		expect(resolveClientIp({ remoteAddress: "10.0.0.1", forwardedFor: "1.2.3.4, 203.0.113.9", trustedProxyCount: 1 })).toBe("203.0.113.9");
	});

	test("walks past every trusted proxy hop", () => {
		const forwardedFor = "1.2.3.4, 203.0.113.9, 198.51.100.1";
		expect(resolveClientIp({ remoteAddress: "10.0.0.1", forwardedFor, trustedProxyCount: 2 })).toBe("203.0.113.9");
	});

	test("falls back to the peer when the chain is shorter than the trusted proxy count", () => {
		expect(resolveClientIp({ remoteAddress: "10.0.0.1", forwardedFor: "203.0.113.9", trustedProxyCount: 2 })).toBe("10.0.0.1");
	});

	test("falls back to the peer when the attested hop is not an IP", () => {
		expect(resolveClientIp({ remoteAddress: "10.0.0.1", forwardedFor: "1.2.3.4, not-an-ip", trustedProxyCount: 1 })).toBe("10.0.0.1");
	});
});

describe("toRateLimitKey", () => {
	test("counts every address of one IPv6 /64 under the same key", () => {
		expect(toRateLimitKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
		expect(toRateLimitKey("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
		expect(toRateLimitKey("2001:0db8:0001:0002:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64");
	});

	test("keeps two /64 prefixes apart and expands a compressed prefix", () => {
		expect(toRateLimitKey("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
		expect(toRateLimitKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
		expect(toRateLimitKey("::1")).toBe("0:0:0:0::/64");
	});

	test("leaves an IPv4 address untouched", () => {
		expect(toRateLimitKey("192.0.2.10")).toBe("192.0.2.10");
	});
});

describe("local client address", () => {
	test.each([
		["127.0.0.1", true],
		["127.255.0.9", true],
		["10.0.0.5", true],
		["172.16.0.1", true],
		["172.31.255.254", true],
		["192.168.1.20", true],
		["::1", true],
		["::ffff:192.168.1.20", true],
		["fd00::1", true],
		["fc00::1", true],
		["fe80::1", true],
		["febf::1", true],
		["172.15.0.1", false],
		["172.32.0.1", false],
		["192.169.0.1", false],
		["8.8.8.8", false],
		["100.64.0.1", false],
		["2001:4860:4860::8888", false],
		["fec0::1", false],
		["not-an-ip", false],
		[null, false],
	])("classifies %s as local: %p", (address, expected) => {
		expect(isLocalClientAddress(address)).toBe(expected);
	});
});

describe("same network", () => {
	test.each([
		["192.0.2.10", "192.0.2.200", true],
		["192.0.2.10", "192.0.3.10", false],
		["192.0.2.10", "198.51.100.7", false],
		["2001:db8:1:2:aaaa:bbbb:cccc:dddd", "2001:db8:1:2::1", true],
		["2001:db8:1:2::1", "2001:db8:1:3::1", false],
		["127.0.0.1", "::1", true],
		["127.0.0.1", "127.255.0.9", true],
		["::ffff:192.0.2.10", "192.0.2.20", true],
		["192.0.2.10", "2001:db8:1:2::1", false],
		["192.0.2.10", null, false],
		[null, null, false],
		["not-an-ip", "not-an-ip", false],
	])("compares %s and %s as same network: %p", (first, second, expected) => {
		expect(isSameNetwork(first, second)).toBe(expected);
	});
});
