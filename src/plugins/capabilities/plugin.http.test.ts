import { afterEach, describe, expect, it } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import {
	assertPluginHttpQuota,
	fetchForPlugin,
	getPluginHttpQuotaUsage,
	guardedPluginFetch,
	isDeclaredHostAllowed,
	isHostAllowed,
} from "./plugin.http";

describe("isHostAllowed", () => {
	it("allows everything when the allowlist is empty", () => {
		expect(isHostAllowed("api.tmdb.org", "")).toBeTrue();
		expect(isHostAllowed("evil.example.com", "  ")).toBeTrue();
	});

	it("enforces exact hosts and covers their subdomains", () => {
		const list = "api.themoviedb.org, image.tmdb.org";
		expect(isHostAllowed("api.themoviedb.org", list)).toBeTrue();
		expect(isHostAllowed("image.tmdb.org", list)).toBeTrue();
		expect(isHostAllowed("evil.themoviedb.org", list)).toBeFalse();
		expect(isHostAllowed("themoviedb.org", list)).toBeFalse();
	});

	it("covers subdomains of a bare-domain entry", () => {
		expect(isHostAllowed("api.themoviedb.org", "themoviedb.org")).toBeTrue();
		expect(isHostAllowed("notthemoviedb.org", "themoviedb.org")).toBeFalse();
	});

	it("is case-insensitive and trims entries", () => {
		expect(isHostAllowed("API.TMDB.ORG", " api.tmdb.org , other.org ")).toBeTrue();
	});

	it("does not convert between unicode and punycode spellings", () => {
		expect(isHostAllowed("münchen.de", "münchen.de")).toBeTrue();
		expect(isHostAllowed("xn--mnchen-3ya.de", "münchen.de")).toBeFalse();
	});

	it("treats a trailing dot as part of the host name", () => {
		expect(isHostAllowed("api.tmdb.org.", "api.tmdb.org")).toBeFalse();
		expect(isHostAllowed("api.tmdb.org", "api.tmdb.org.")).toBeFalse();
	});

	it("matches bracketed IPv6 literals exactly", () => {
		expect(isHostAllowed("[2606:4700:4700::1111]", "[2606:4700:4700::1111]")).toBeTrue();
		expect(isHostAllowed("[::1]", "::1")).toBeFalse();
	});

	it("refuses a host the changed allowlist no longer names", () => {
		const host = "api.tmdb.org";

		expect(isHostAllowed(host, "api.tmdb.org")).toBeTrue();
		expect(isHostAllowed(host, "image.tmdb.org")).toBeFalse();
		expect(isHostAllowed(host, "api.tmdb.org")).toBeTrue();
	});
});

describe("isDeclaredHostAllowed", () => {
	it("denies every host for an empty declared list while a legacy manifest without a list stays unrestricted", () => {
		expect(isDeclaredHostAllowed(new URL("http://api.example.com:8080/x"), [])).toBeFalse();
		expect(isDeclaredHostAllowed(new URL("https://api.example.com/x"), undefined)).toBeTrue();
	});

	it("requires the scheme an entry writes", () => {
		const declared = ["https://api.example.com"];

		expect(isDeclaredHostAllowed(new URL("https://api.example.com/x"), declared)).toBeTrue();
		expect(isDeclaredHostAllowed(new URL("http://api.example.com/x"), declared)).toBeFalse();
	});

	it("requires the port an entry writes", () => {
		const declared = ["api.example.com:8443"];

		expect(isDeclaredHostAllowed(new URL("https://api.example.com:8443/x"), declared)).toBeTrue();
		expect(isDeclaredHostAllowed(new URL("http://api.example.com:8443/x"), declared)).toBeTrue();
		expect(isDeclaredHostAllowed(new URL("https://api.example.com/x"), declared)).toBeFalse();
		expect(isDeclaredHostAllowed(new URL("https://api.example.com:9443/x"), declared)).toBeFalse();
	});

	it("treats an omitted scheme and port as any scheme and port", () => {
		const declared = ["api.example.com"];

		expect(isDeclaredHostAllowed(new URL("https://api.example.com/x"), declared)).toBeTrue();
		expect(isDeclaredHostAllowed(new URL("http://api.example.com/x"), declared)).toBeTrue();
		expect(isDeclaredHostAllowed(new URL("http://api.example.com:8080/x"), declared)).toBeTrue();
	});

	it("covers subdomains of a declared host but not sibling domains", () => {
		const declared = ["https://themoviedb.org"];

		expect(isDeclaredHostAllowed(new URL("https://themoviedb.org/x"), declared)).toBeTrue();
		expect(isDeclaredHostAllowed(new URL("https://api.themoviedb.org/x"), declared)).toBeTrue();
		expect(isDeclaredHostAllowed(new URL("https://notthemoviedb.org/x"), declared)).toBeFalse();
	});

	it("requires both the scheme and the port when an entry writes both", () => {
		const declared = ["https://api.example.com:8443"];

		expect(isDeclaredHostAllowed(new URL("https://api.example.com:8443/x"), declared)).toBeTrue();
		expect(isDeclaredHostAllowed(new URL("http://api.example.com:8443/x"), declared)).toBeFalse();
		expect(isDeclaredHostAllowed(new URL("https://api.example.com/x"), declared)).toBeFalse();
	});

	it("matches IPv4 literals exactly and refuses neighbouring addresses", () => {
		const declared = ["1.1.1.1"];

		expect(isDeclaredHostAllowed(new URL("https://1.1.1.1/x"), declared)).toBeTrue();
		expect(isDeclaredHostAllowed(new URL("https://11.1.1.1/x"), declared)).toBeFalse();
	});

	it("matches bracketed IPv6 literals including a written port", () => {
		expect(isDeclaredHostAllowed(new URL("https://[2606:4700:4700::1111]/x"), ["[2606:4700:4700::1111]"])).toBeTrue();
		expect(isDeclaredHostAllowed(new URL("https://[2606:4700:4700::2222]/x"), ["[2606:4700:4700::1111]"])).toBeFalse();
		expect(isDeclaredHostAllowed(new URL("https://[::1]:8443/x"), ["[::1]:8443"])).toBeTrue();
		expect(isDeclaredHostAllowed(new URL("https://[::1]/x"), ["[::1]:8443"])).toBeFalse();
	});

	it("matches unicode and punycode spellings of the same host", () => {
		expect(isDeclaredHostAllowed(new URL("https://xn--mnchen-3ya.de/x"), ["münchen.de"])).toBeTrue();
		expect(isDeclaredHostAllowed(new URL("https://münchen.de/x"), ["xn--mnchen-3ya.de"])).toBeTrue();
	});

	it("treats a trailing dot as part of the declared host", () => {
		expect(isDeclaredHostAllowed(new URL("https://api.example.com./x"), ["api.example.com."])).toBeTrue();
		expect(isDeclaredHostAllowed(new URL("https://api.example.com/x"), ["api.example.com."])).toBeFalse();
		expect(isDeclaredHostAllowed(new URL("https://api.example.com./x"), ["api.example.com"])).toBeFalse();
	});

	it("equals an omitted default port to the written default port", () => {
		expect(isDeclaredHostAllowed(new URL("https://api.example.com/x"), ["https://api.example.com:443"])).toBeTrue();
		expect(isDeclaredHostAllowed(new URL("http://api.example.com/x"), ["api.example.com:443"])).toBeFalse();
	});

	it("is case-insensitive for the declared scheme and host", () => {
		expect(isDeclaredHostAllowed(new URL("https://api.example.com/x"), ["HTTPS://API.EXAMPLE.COM"])).toBeTrue();
		expect(isDeclaredHostAllowed(new URL("https://API.EXAMPLE.COM/x"), ["api.example.com"])).toBeTrue();
	});

	it("grants nothing for an empty or malformed entry", () => {
		expect(isDeclaredHostAllowed(new URL("https://api.example.com/x"), [""])).toBeFalse();
		expect(isDeclaredHostAllowed(new URL("https://api.example.com/x"), ["https://"])).toBeFalse();
	});

	it("does not let a wildcard-shaped entry grant subdomains", () => {
		expect(isDeclaredHostAllowed(new URL("https://api.example.com/x"), ["*.example.com"])).toBeFalse();
	});

	it("decides a replaced declared list by its own entries", () => {
		const url = new URL("https://api.example.com/x");
		const first = ["api.example.com"];
		const second = ["other.example.com"];

		expect(isDeclaredHostAllowed(url, first)).toBeTrue();
		expect(isDeclaredHostAllowed(url, second)).toBeFalse();
		expect(isDeclaredHostAllowed(url, first)).toBeTrue();
	});

	it("sees a host appended to the declared list", () => {
		const declared = ["api.example.com"];
		const url = new URL("https://cdn.example.com/x");

		expect(isDeclaredHostAllowed(url, declared)).toBeFalse();
		declared.push("cdn.example.com");
		expect(isDeclaredHostAllowed(url, declared)).toBeTrue();
	});
});

describe("guardedPluginFetch", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	it("rejects local hosts before any request", async () => {
		await expect(guardedPluginFetch("http://localhost/x")).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.http.private_address",
		});
	});

	it.each(["printer.local", "api.localhost", "vault.internal", "nas.home.arpa"])(
		"rejects the local hostname %s before any request",
		async (hostname) => {
			await expect(guardedPluginFetch(`http://${hostname}/x`)).rejects.toMatchObject({
				category: "forbidden",
				code: "plugin.http.private_address",
			});
		},
	);

	it("caps every plugin fetch with a 30 second abort timeout", async () => {
		let capturedMs = -1;
		const timeoutStub = stubMethod(AbortSignal, "timeout", (ms: number) => {
			capturedMs = ms;
			return new AbortController().signal;
		});
		const fetchStub = stubMethod(globalThis, "fetch", () => Promise.resolve(new Response("ok")));
		try {
			await guardedPluginFetch("http://1.1.1.1/media");
		} finally {
			timeoutStub.restore();
			fetchStub.restore();
		}
		expect(capturedMs).toBe(30_000);
	});

	it("stops after five redirects and refuses the fetch", async () => {
		let calls = 0;
		const fetchStub = stubMethod(globalThis, "fetch", () => {
			calls++;
			return Promise.resolve(new Response(null, { status: 302, headers: { location: "/next" } }));
		});

		try {
			await expect(guardedPluginFetch("http://1.1.1.1/start")).rejects.toMatchObject({
				code: "download.too_many_redirects",
			});
		} finally {
			fetchStub.restore();
		}
		expect(calls).toBe(6);
	});

	it("enforces the plugins.http.allowedDomains allowlist", async () => {
		const stub = stubMethod(systemSettingsStore, "get", () => "allowed.example");
		try {
			await expect(guardedPluginFetch("http://evil.example/x")).rejects.toMatchObject({
				category: "forbidden",
				code: "plugin.http.host_not_allowed",
			});
		} finally {
			stub.restore();
		}
	});

	it("refuses a host outside the manifest's declared list", async () => {
		await expect(guardedPluginFetch("http://undeclared.example/x", undefined, ["1.1.1.1"])).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.http.host_not_declared",
		});
	});

	it("refuses every host when the manifest declares an empty host list", async () => {
		await expect(guardedPluginFetch("http://1.1.1.1/media", undefined, [])).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.http.host_not_declared",
		});
	});

	it("allows a host declared by the manifest", async () => {
		const calls: string[] = [];
		const fetchStub = stubMethod(globalThis, "fetch", (input: RequestInfo | URL) => {
			if (input instanceof URL) calls.push(input.href);
			else if (typeof input === "string") calls.push(input);
			else calls.push(input.url);

			return Promise.resolve(new Response("ok"));
		});

		try {
			await guardedPluginFetch("http://1.1.1.1/media", undefined, ["1.1.1.1"]);
		} finally {
			fetchStub.restore();
		}
		expect(calls).toEqual(["http://1.1.1.1/media"]);
	});

	it("allows plain http to a public address", async () => {
		const calls: string[] = [];
		globalThis.fetch = ((input: RequestInfo | URL) => {
			if (input instanceof URL) calls.push(input.href);
			else if (typeof input === "string") calls.push(input);
			else calls.push(input.url);

			return Promise.resolve(new Response("ok"));
		}) as typeof fetch;

		await guardedPluginFetch("http://1.1.1.1/media");
		expect(calls).toEqual(["http://1.1.1.1/media"]);
	});
});

describe("guardedPluginFetch declared host grants", () => {
	it("allows a host whose manifest entry writes a scheme and refuses the other scheme", async () => {
		const fetchStub = stubMethod(globalThis, "fetch", () => Promise.resolve(new Response("ok")));

		try {
			const response = await guardedPluginFetch("https://1.1.1.1/media", undefined, ["https://1.1.1.1"]);
			expect(response.status).toBe(200);

			await expect(guardedPluginFetch("http://1.1.1.1/media", undefined, ["https://1.1.1.1"])).rejects.toMatchObject({
				category: "forbidden",
				code: "plugin.http.host_not_declared",
			});
		} finally {
			fetchStub.restore();
		}
	});

	it("allows a host whose manifest entry writes a port and refuses the default port", async () => {
		const fetchStub = stubMethod(globalThis, "fetch", () => Promise.resolve(new Response("ok")));

		try {
			const response = await guardedPluginFetch("https://1.1.1.1:8443/media", undefined, ["1.1.1.1:8443"]);
			expect(response.status).toBe(200);

			await expect(guardedPluginFetch("https://1.1.1.1/media", undefined, ["1.1.1.1:8443"])).rejects.toMatchObject({
				category: "forbidden",
				code: "plugin.http.host_not_declared",
			});
		} finally {
			fetchStub.restore();
		}
	});
});

describe("fetchForPlugin redirect quota", () => {
	it("charges every followed redirect against the manifest request budget", async () => {
		const pluginId = "org.reelvault.http-redirect-quota";
		let calls = 0;
		const fetchStub = stubMethod(globalThis, "fetch", () => {
			calls++;

			return Promise.resolve(new Response(null, { status: 302, headers: { location: "/next" } }));
		});
		const gate = {
			useCapability: () => undefined,
			getQuotas: () => ({ httpRequestsPerMinute: 2 }),
			getHttpHosts: () => ["1.1.1.1"] as const,
		};
		try {
			await expect(fetchForPlugin(pluginId, gate, "http://1.1.1.1/start")).rejects.toMatchObject({
				category: "too_many_requests",
				code: "plugin.http.rate_limited",
				params: { plugin: pluginId, max: 2, retryAfterSeconds: 60 },
			});
			expect(calls).toBe(2);
			expect(getPluginHttpQuotaUsage(pluginId, 2)).toEqual({ requests: 2, resetSeconds: 60 });
		} finally {
			fetchStub.restore();
		}
	});
});

describe("assertPluginHttpQuota", () => {
	it("allows the declared number of requests and refuses the next one", () => {
		const pluginId = "org.reelvault.http-quota";

		assertPluginHttpQuota(pluginId, 2);
		assertPluginHttpQuota(pluginId, 2);

		expect(() => assertPluginHttpQuota(pluginId, 2)).toThrow(
			expect.objectContaining({ category: "too_many_requests", code: "plugin.http.rate_limited" }),
		);
	});

	it("applies the default sixty-per-minute quota when the manifest omits a request quota", () => {
		const pluginId = "org.reelvault.http-default-quota";
		for (let index = 0; index < 60; index += 1) assertPluginHttpQuota(pluginId, undefined);

		expect(() => assertPluginHttpQuota(pluginId, undefined)).toThrow(
			expect.objectContaining({
				category: "too_many_requests",
				code: "plugin.http.rate_limited",
				params: { plugin: pluginId, max: 60, retryAfterSeconds: 60 },
			}),
		);
	});
});

describe("getPluginHttpQuotaUsage", () => {
	it("reports the requests spent in the window without consuming one", () => {
		const pluginId = "org.reelvault.http-usage-count";
		const clock = stubMethod(Date, "now", () => 1_000_000);
		try {
			assertPluginHttpQuota(pluginId, 3);
			assertPluginHttpQuota(pluginId, 3);

			expect(getPluginHttpQuotaUsage(pluginId, 3)).toEqual({ requests: 2, resetSeconds: 60 });

			// Reading twice spends nothing: the third and last request still passes.
			getPluginHttpQuotaUsage(pluginId, 3);
			assertPluginHttpQuota(pluginId, 3);
			expect(getPluginHttpQuotaUsage(pluginId, 3)).toEqual({ requests: 3, resetSeconds: 60 });
		} finally {
			clock.restore();
		}
	});

	it("reports the seconds left in the current window", () => {
		const pluginId = "org.reelvault.http-usage-window";
		let now = 1_000_000;
		const clock = stubMethod(Date, "now", () => now);
		try {
			assertPluginHttpQuota(pluginId, 5);
			now += 15_000;

			expect(getPluginHttpQuotaUsage(pluginId, 5)).toEqual({ requests: 1, resetSeconds: 45 });
		} finally {
			clock.restore();
		}
	});

	it("reports no requests and no reset before a plugin's first request", () => {
		expect(getPluginHttpQuotaUsage("org.reelvault.http-usage-unused", 5)).toEqual({ requests: 0 });
	});

	it("reports spending against the default quota when the manifest omits one", () => {
		const pluginId = "org.reelvault.http-usage-default";
		assertPluginHttpQuota(pluginId, undefined);

		expect(getPluginHttpQuotaUsage(pluginId, undefined)).toEqual({ requests: 1, resetSeconds: 60 });
	});
});
