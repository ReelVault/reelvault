import { describe, expect, test } from "bun:test";

import type { RemoteAccessCheck } from "@reelvault/sdk/common";

import { applyDeploymentTier, classifyDeploymentTier } from "./remote-access-tier";

const ALL_CHECKS: RemoteAccessCheck[] = [
	{ id: "public-url", ok: true, code: "remote_access.public_url_set", params: { publicUrl: "https://tv.example.com" } },
	{ id: "https", ok: true, code: "remote_access.https_enabled" },
	{ id: "bind-host", ok: null, code: "remote_access.bind_external", params: { bindHost: "0.0.0.0" } },
	{ id: "trusted-proxy", ok: true, code: "remote_access.trusted_proxy_set", params: { count: 1 } },
	{ id: "reachable", ok: true, code: "remote_access.reachable_ok" },
];

describe("classifyDeploymentTier", () => {
	test.each([
		["no public URL is the Quick tier", null, "quick"],
		["plain HTTP on a LAN address is the Quick tier", "http://192.168.1.20:3030", "quick"],
		["plain HTTP on a local name is the Quick tier", "http://reelvault.local:3030", "quick"],
		["HTTPS on a private address is Home HTTPS", "https://192.168.1.20", "home_https"],
		["HTTPS on a .home.arpa name is Home HTTPS", "https://reelvault.home.arpa", "home_https"],
		["HTTPS on a single-label name is Home HTTPS", "https://reelvault", "home_https"],
		["HTTPS on a public domain is the Remote tier", "https://tv.example.com", "remote"],
		["plain HTTP on a public domain is still the Remote tier, so its HTTPS check fails", "http://tv.example.com", "remote"],
		["HTTPS on a public IP address is the Remote tier", "https://8.8.8.8", "remote"],
		["a public URL that does not parse is the Remote tier", "not a url", "remote"],
	] as const)("%s", (_title, publicUrl, tier) => {
		expect(classifyDeploymentTier(publicUrl)).toBe(tier);
	});
});

describe("applyDeploymentTier", () => {
	test("a server without a public URL shows its bind and proxy checks under the Quick tier", () => {
		const checks = applyDeploymentTier({ publicUrl: null, checks: ALL_CHECKS });

		expect(checks.map((check) => check.id)).toEqual(["deployment-tier", "bind-host", "trusted-proxy"]);
		expect(checks[0]).toEqual({ id: "deployment-tier", ok: null, code: "remote_access.deployment_tier", params: { tier: "quick" } });
	});

	test("a server on a local HTTPS name shows the proxy checks under Home HTTPS", () => {
		const checks = applyDeploymentTier({ publicUrl: "https://reelvault.home.arpa", checks: ALL_CHECKS });

		expect(checks.map((check) => check.id)).toEqual(["deployment-tier", "public-url", "https", "bind-host", "trusted-proxy", "reachable"]);
		expect(checks[0]?.params).toEqual({ tier: "home_https" });
	});

	test("a server on a public domain shows the proxy checks under the Remote tier", () => {
		const checks = applyDeploymentTier({ publicUrl: "https://tv.example.com", checks: ALL_CHECKS });

		expect(checks.map((check) => check.id)).toEqual(["deployment-tier", "public-url", "https", "bind-host", "trusted-proxy", "reachable"]);
		expect(checks[0]?.params).toEqual({ tier: "remote" });
	});
});
