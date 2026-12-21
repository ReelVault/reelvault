import { afterEach, describe, expect, test } from "bun:test";
import { isIP } from "node:net";

import { serverConfig } from "@/config/server/server.config";

import { checkProperty, custom } from "../../../tests/helpers/property.helper";
import {
	CLIENT_IP_HEADER,
	getStampedClientIp,
	isLocalClientAddress,
	isLoopbackClientAddress,
	isLoopbackOnlyForwardedChain,
	isSameNetwork,
	normalizeIp,
	resolveClientIp,
	type ResolveClientIpInput,
	resolveRequestClientIp,
	toRateLimitKey,
} from "./client-ip.utils";

// The previous split/trim/regex implementation, kept here as the parity oracle.
const IPV4_MAPPED_REFERENCE_PATTERN = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/;

function normalizeIpReference(value: string | null | undefined): string | null {
	if (!value) return null;

	let ip = value.trim();
	if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);

	const mapped = IPV4_MAPPED_REFERENCE_PATTERN.exec(ip.toLowerCase())?.[1];
	if (mapped !== undefined && isIP(mapped) === 4) ip = mapped;

	return isIP(ip) ? ip : null;
}

function resolveClientIpReference({ remoteAddress, forwardedFor, trustedProxyCount }: ResolveClientIpInput): string | null {
	const peer = normalizeIpReference(remoteAddress);
	if (trustedProxyCount <= 0 || !forwardedFor || peer === null || !isLocalClientAddress(peer)) return peer;

	const hops: string[] = [];
	for (const hop of forwardedFor.split(",")) {
		const trimmed = hop.trim();
		if (trimmed.length > 0) hops.push(trimmed);
	}
	const clientIndex = hops.length - trustedProxyCount;
	if (clientIndex < 0) return peer;

	return normalizeIpReference(hops[clientIndex]) ?? peer;
}

function toRateLimitKeyReference(ip: string): string {
	if (isIP(ip) !== 6) return ip;

	const [head = "", tail] = ip.split("::");
	const headGroups = head === "" ? [] : head.split(":");
	const tailGroups = tail === undefined || tail === "" ? [] : tail.split(":");
	const zeroCount = tail === undefined ? 0 : Math.max(0, 8 - headGroups.length - tailGroups.length);

	let key = "";
	for (let position = 0; position < 4; position++) {
		let group = "0";
		if (position < headGroups.length) group = headGroups[position] ?? "0";
		else if (position >= headGroups.length + zeroCount) group = tailGroups[position - headGroups.length - zeroCount] ?? "0";
		key += `${position === 0 ? "" : ":"}${Number.parseInt(group, 16).toString(16)}`;
	}

	return `${key}::/64`;
}

const NORMALIZE_CORPUS: Array<string | null | undefined> = [
	"203.0.113.9",
	" 203.0.113.9 ",
	"\t198.51.100.7\n",
	"\u00a0203.0.113.9\u00a0",
	"0.0.0.0",
	"255.255.255.255",
	"01.2.3.4",
	"00.0.0.0",
	"256.1.1.1",
	"1.1.1.256",
	"1.2.3.04",
	"999.1.1.1",
	"1.2.3",
	"1.2.3.4.5",
	"1..2.3",
	"1.2.3.4.",
	"::ffff:203.0.113.9",
	"::FFFF:203.0.113.9",
	"::ffff:01.2.3.4",
	"::ffff:999.1.1.1",
	"::ffff:1.2.3.4x",
	"::ffff:0:1.2.3.4",
	"[2001:db8::1]",
	"[2001:db8::1]:8080",
	"[1.2.3.4]",
	"[1.2.3.4]:80",
	"203.0.113.9:8080",
	"2001:db8::1",
	"2001:DB8::1",
	"2001:0db8:0001:0002:ffff:ffff:ffff:ffff",
	"1:2:3:4:5:6:7:8",
	"::1",
	"::",
	"fe80::1%eth0",
	"1::2::3",
	"12345::",
	"gggg::",
	"",
	"   ",
	"not-an-ip",
	null,
	undefined,
];

const RATE_LIMIT_KEY_CORPUS = [
	"203.0.113.9",
	"0.0.0.0",
	"2001:db8:1:2:aaaa:bbbb:cccc:dddd",
	"2001:db8:1:2::1",
	"2001:0db8:0001:0002:ffff:ffff:ffff:ffff",
	"2001:DB8::1",
	"2001:db8::1",
	"::1",
	"::",
	"1::",
	"1:2:3:4:5:6:7::",
	"::1:2:3:4:5:6:7",
	"1:2:3:4:5:6:7:8",
	"1:2:3:4:5:6:7:8::",
	"::ffff:1.2.3.4",
	"1:2:3:4:5:6:1.2.3.4",
	"fe80::1%eth0",
	"not-an-ip",
	"1.2.3.4:80",
	"[2001:db8::1]",
	"",
];

const FORWARDED_CORPUS: ResolveClientIpInput[] = [
	{ remoteAddress: "::ffff:203.0.113.9", forwardedFor: "1.2.3.4", trustedProxyCount: 0 },
	{ remoteAddress: null, forwardedFor: "1.2.3.4", trustedProxyCount: 0 },
	{ remoteAddress: "10.0.0.1", forwardedFor: "203.0.113.9", trustedProxyCount: 1 },
	{ remoteAddress: "10.0.0.1", forwardedFor: "1.2.3.4, 203.0.113.9", trustedProxyCount: 1 },
	{ remoteAddress: "10.0.0.1", forwardedFor: "1.2.3.4, 203.0.113.9, 198.51.100.1", trustedProxyCount: 2 },
	{ remoteAddress: "10.0.0.1", forwardedFor: "1.2.3.4, 203.0.113.9, 198.51.100.1", trustedProxyCount: 3 },
	{ remoteAddress: "10.0.0.1", forwardedFor: "203.0.113.9", trustedProxyCount: 2 },
	{ remoteAddress: "10.0.0.1", forwardedFor: "1.2.3.4, not-an-ip", trustedProxyCount: 1 },
	{ remoteAddress: "10.0.0.1", forwardedFor: "1.2.3.4, [2001:db8::1]", trustedProxyCount: 1 },
	{ remoteAddress: "10.0.0.1", forwardedFor: "1.2.3.4, [2001:db8::1]:8080", trustedProxyCount: 1 },
	{ remoteAddress: "10.0.0.1", forwardedFor: "203.0.113.9:8080", trustedProxyCount: 1 },
	{ remoteAddress: "10.0.0.1", forwardedFor: "1.2.3.4, 2001:db8::1", trustedProxyCount: 1 },
	{ remoteAddress: "10.0.0.1", forwardedFor: "1.2.3.4, ::ffff:203.0.113.9", trustedProxyCount: 1 },
	{ remoteAddress: "10.0.0.1", forwardedFor: " , 1.2.3.4,, 203.0.113.9 ,", trustedProxyCount: 1 },
	{ remoteAddress: "10.0.0.1", forwardedFor: "1.2.3.4,,203.0.113.9", trustedProxyCount: 2 },
	{ remoteAddress: "10.0.0.1", forwardedFor: "\t203.0.113.9\t,\t198.51.100.1 ", trustedProxyCount: 1 },
	{ remoteAddress: "10.0.0.1", forwardedFor: "", trustedProxyCount: 1 },
	{ remoteAddress: "10.0.0.1", forwardedFor: "   ", trustedProxyCount: 1 },
	{ remoteAddress: "10.0.0.1", forwardedFor: ",,", trustedProxyCount: 1 },
	{ remoteAddress: "10.0.0.1", forwardedFor: null, trustedProxyCount: 1 },
	{ remoteAddress: null, forwardedFor: "203.0.113.9", trustedProxyCount: 1 },
	{ remoteAddress: "[2001:db8::5]", forwardedFor: "203.0.113.9", trustedProxyCount: 0 },
];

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

describe("resolveClientIp proxy trust", () => {
	test("honours a forwarded chain from a loopback peer", () => {
		expect(resolveClientIp({ remoteAddress: "127.0.0.1", forwardedFor: "203.0.113.9", trustedProxyCount: 1 })).toBe("203.0.113.9");
	});

	test("honours a forwarded chain from a private peer", () => {
		expect(resolveClientIp({ remoteAddress: "192.168.1.10", forwardedFor: "203.0.113.9", trustedProxyCount: 1 })).toBe("203.0.113.9");
	});

	test("honours a forwarded chain from a shared-address-space (CGNAT/VPN) peer", () => {
		expect(resolveClientIp({ remoteAddress: "100.64.0.9", forwardedFor: "203.0.113.9", trustedProxyCount: 1 })).toBe("203.0.113.9");
	});

	test("ignores a forwarded chain from a public peer", () => {
		expect(resolveClientIp({ remoteAddress: "198.51.100.7", forwardedFor: "127.0.0.1", trustedProxyCount: 1 })).toBe("198.51.100.7");
	});

	test("ignores a forwarded chain from an unparseable peer", () => {
		expect(resolveClientIp({ remoteAddress: "not-an-ip", forwardedFor: "127.0.0.1", trustedProxyCount: 1 })).toBeNull();
	});
});

describe("resolveRequestClientIp forwarded header reads", () => {
	const originalTrustedProxyCount = serverConfig.network.trustedProxyCount;
	const peerServer = { requestIP: (_request: Request) => ({ address: "10.0.0.1" }) };

	afterEach(() => {
		serverConfig.network.trustedProxyCount = originalTrustedProxyCount;
	});

	function requestWithForwardedFor(forwardedFor: string | null, headerReads: string[]): Request {
		const request = new Request("http://localhost/");
		Object.defineProperty(request, "headers", {
			value: {
				get: (name: string) => {
					headerReads.push(name);

					return name.toLowerCase() === "x-forwarded-for" ? forwardedFor : null;
				},
			},
		});

		return request;
	}

	test("never reads X-Forwarded-For when no proxy is trusted and returns the peer", () => {
		serverConfig.network.trustedProxyCount = 0;
		const headerReads: string[] = [];

		expect(resolveRequestClientIp(requestWithForwardedFor("203.0.113.9", headerReads), peerServer)).toBe("10.0.0.1");
		expect(headerReads).toEqual([]);
	});

	test("reads X-Forwarded-For once behind one trusted proxy and returns its hop", () => {
		serverConfig.network.trustedProxyCount = 1;
		const headerReads: string[] = [];

		expect(resolveRequestClientIp(requestWithForwardedFor("203.0.113.9", headerReads), peerServer)).toBe("203.0.113.9");
		expect(headerReads).toEqual(["x-forwarded-for"]);
	});

	test("reads X-Forwarded-For behind two trusted proxies and returns the attested hop", () => {
		serverConfig.network.trustedProxyCount = 2;
		const headerReads: string[] = [];

		expect(resolveRequestClientIp(requestWithForwardedFor("1.2.3.4, 203.0.113.9, 198.51.100.1", headerReads), peerServer)).toBe(
			"203.0.113.9",
		);
		expect(headerReads).toEqual(["x-forwarded-for"]);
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

	test("returns a dotted string that is not an IPv6 literal unchanged", () => {
		expect(toRateLimitKey("999.1.1.1")).toBe("999.1.1.1");
		expect(toRateLimitKey("1.2.3.4:80")).toBe("1.2.3.4:80");
		expect(toRateLimitKey("1.2.3.4:")).toBe("1.2.3.4:");
		expect(toRateLimitKey("1.2.3:4:5:6:7:8")).toBe("1.2.3:4:5:6:7:8");
		expect(toRateLimitKey("example.com")).toBe("example.com");
		expect(toRateLimitKey("")).toBe("");
	});

	test("still maps an IPv4-mapped IPv6 literal to its /64 key", () => {
		expect(toRateLimitKey("::ffff:1.2.3.4")).toBe("0:0:0:0::/64");
		expect(toRateLimitKey("1:2:3:4:5:6:1.2.3.4")).toBe("1:2:3:4::/64");
	});

	test("keeps each IPv6 address on its own /64 key when addresses repeat in alternation", () => {
		expect(toRateLimitKey("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
		expect(toRateLimitKey("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
		expect(toRateLimitKey("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
		expect(toRateLimitKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
		expect(toRateLimitKey("192.0.2.10")).toBe("192.0.2.10");
		expect(toRateLimitKey("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
		expect(toRateLimitKey("1:2:3:4:5:6:1.2.3.4")).toBe("1:2:3:4::/64");
		expect(toRateLimitKey("1:2:3:4:5:6:1.2.3.4")).toBe("1:2:3:4::/64");
		expect(toRateLimitKey("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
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
		// Shared address space (RFC 6598) is the network a Tailscale or
		// carrier-NAT client lives on, and IPv4 link-local is the twin of
		// fe80::/10: both are local by the one shared definition.
		["100.64.0.1", true],
		["100.127.255.254", true],
		["100.128.0.1", false],
		["169.254.7.7", true],
		["169.255.0.1", false],
		["2001:4860:4860::8888", false],
		["fec0::1", false],
		["not-an-ip", false],
		[null, false],
	])("classifies %s as local: %p", (address, expected) => {
		expect(isLocalClientAddress(address)).toBe(expected);
	});
});

describe("loopback client address", () => {
	test.each([
		["127.0.0.1", true],
		["127.255.0.9", true],
		["::1", true],
		["::ffff:127.0.0.1", true],
		["192.168.1.20", false],
		["10.0.0.5", false],
		["172.16.0.1", false],
		["fd00::1", false],
		["fe80::1", false],
		["203.0.113.9", false],
		["not-an-ip", false],
		[null, false],
	])("classifies %s as loopback: %p", (address, expected) => {
		expect(isLoopbackClientAddress(address)).toBe(expected);
	});
});

describe("forwarded chain loopback check", () => {
	test.each([
		[null, true],
		["", true],
		[" , ", true],
		["127.0.0.1", true],
		["127.0.0.1, ::1", true],
		["::ffff:127.0.0.1", true],
		["127.0.0.1, 192.168.1.5", false],
		["203.0.113.9", false],
		["127.0.0.1, not-an-ip", false],
	])("classifies %p as loopback-only: %p", (forwardedFor, expected) => {
		expect(isLoopbackOnlyForwardedChain(forwardedFor)).toBe(expected);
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

describe("client ip parity with the previous implementation", () => {
	test("matches the previous implementation across the corpus", () => {
		for (const value of NORMALIZE_CORPUS) expect(normalizeIp(value)).toBe(normalizeIpReference(value));
		for (const value of RATE_LIMIT_KEY_CORPUS) expect(toRateLimitKey(value)).toBe(toRateLimitKeyReference(value));
		for (const input of FORWARDED_CORPUS) expect(resolveClientIp(input)).toBe(resolveClientIpReference(input));
	});
});

test("the IPv6 rate-limit key is exactly the /64 prefix of the address", () => {
	const HEXTETS = ["0", "1", "10", "abcd", "db8", "ffff", "2001", "fe80"];
	const hextet = (random: () => number) => HEXTETS[Math.floor(random() * HEXTETS.length)] ?? "0";
	const suffix = (random: () => number) => Array.from({ length: 4 }, () => hextet(random)).join(":");

	checkProperty(
		custom((random) => {
			const prefix = Array.from({ length: 4 }, () => hextet(random));
			const other = [...prefix];
			const changed = Math.floor(random() * 4);
			other[changed] = hextet(random);
			if (other[changed] === prefix[changed]) other[changed] = prefix[changed] === "0" ? "1" : "0";

			return {
				samePrefixA: `${prefix.join(":")}:${suffix(random)}`,
				samePrefixB: `${prefix.join(":")}:${suffix(random)}`,
				otherPrefix: `${other.join(":")}:${suffix(random)}`,
				expectedKey: `${prefix.join(":")}::/64`,
			};
		}),
		({ samePrefixA, samePrefixB, otherPrefix, expectedKey }) => {
			expect(toRateLimitKey(samePrefixA)).toBe(expectedKey);
			expect(toRateLimitKey(samePrefixB)).toBe(expectedKey);
			expect(toRateLimitKey(otherPrefix)).not.toBe(expectedKey);
			expect(isSameNetwork(samePrefixA, samePrefixB)).toBe(true);
			expect(isSameNetwork(samePrefixA, otherPrefix)).toBe(false);
			expect(isSameNetwork(otherPrefix, samePrefixA)).toBe(false);
		},
		{ runs: 300, seed: 0x49503634 },
	);
});
