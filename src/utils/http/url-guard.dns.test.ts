import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { MemoryCache } from "@/utils/cache/memory.cache";

import { stubFetch } from "../../../tests/helpers/fetch-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";

let resolvedAddresses: string[] = [];
let lookupFailure: Error | undefined;
let lookupCount = 0;

// The guard resolves every hostname before the request, so DNS is the external boundary this file steers.
mockModuleWithRealExports("node:dns/promises", {
	lookup: () => {
		lookupCount++;
		if (lookupFailure) throw lookupFailure;

		return Promise.resolve(resolvedAddresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
	},
});

const { guardedFetch } = await import("./url-guard.utils");

const originalFetch = globalThis.fetch;

function requestedUrl(input: RequestInfo | URL): string {
	if (input instanceof URL) return input.href;
	if (typeof input === "string") return input;

	return input.url;
}

afterEach(() => {
	globalThis.fetch = originalFetch;
	resolvedAddresses = [];
	lookupFailure = undefined;
	lookupCount = 0;
});

afterAll(() => restoreModuleMocks());

describe("guardedFetch resolution", () => {
	test("rejects a host when any resolved address is private", async () => {
		resolvedAddresses = ["8.8.8.8", "127.0.0.1"];
		const calls = stubFetch();

		await expect(guardedFetch("https://mixed.example/file")).rejects.toMatchObject({
			category: "validation",
			code: "download.host_blocked",
		});
		expect(calls).toEqual([]);
	});

	test("pins a dual-stack host to its IPv4 address", async () => {
		resolvedAddresses = ["2606:4700:4700::1111", "8.8.8.8"];
		const calls = stubFetch();

		await guardedFetch("https://dual.example/file");

		expect(calls.map((call) => call.url)).toEqual(["https://8.8.8.8/file"]);
	});

	test("rejects a host whose resolution fails", async () => {
		lookupFailure = Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
		const calls = stubFetch();

		await expect(guardedFetch("https://missing.example/file")).rejects.toMatchObject({
			category: "validation",
			code: "download.host_unresolved",
		});
		expect(calls).toEqual([]);
	});

	test("rejects a host that resolves to no address", async () => {
		resolvedAddresses = [];
		const calls = stubFetch();

		await expect(guardedFetch("https://empty.example/file")).rejects.toMatchObject({
			category: "validation",
			code: "download.host_blocked",
		});
		expect(calls).toEqual([]);
	});

	test("resolves a host once for a burst of fetches while its DNS cache entry is fresh", async () => {
		resolvedAddresses = ["8.8.8.8"];
		const dnsCache = new MemoryCache<string[]>({ ttlMs: 60_000, maxSize: 200 });
		const calls = stubFetch();

		for (let index = 0; index < 10; index++) {
			await guardedFetch(`https://burst.example/img${index}.jpg`, { dnsCache });
		}

		expect(calls).toHaveLength(10);
		expect(calls[0]?.url).toBe("https://8.8.8.8/img0.jpg");
		expect(calls[9]?.url).toBe("https://8.8.8.8/img9.jpg");
		expect(lookupCount).toBe(1);
	});

	test("re-resolves a host after its DNS cache entry expires", async () => {
		resolvedAddresses = ["8.8.8.8"];
		const dnsCache = new MemoryCache<string[]>({ ttlMs: 50, maxSize: 200 });
		const calls = stubFetch();

		await guardedFetch("https://expiring.example/file", { dnsCache });
		expect(lookupCount).toBe(1);
		await new Promise<void>((resolve) => {
			setTimeout(() => resolve(), 200);
		});
		await guardedFetch("https://expiring.example/file", { dnsCache });

		expect(calls.map((call) => call.url)).toEqual(["https://8.8.8.8/file", "https://8.8.8.8/file"]);
		expect(lookupCount).toBe(2);
	});

	test("rejects a cached host whose addresses are private on a cache hit", async () => {
		resolvedAddresses = ["127.0.0.1"];
		const dnsCache = new MemoryCache<string[]>({ ttlMs: 60_000, maxSize: 200 });
		const calls = stubFetch();

		await expect(guardedFetch("https://rebinding.example/file", { dnsCache })).rejects.toMatchObject({
			category: "validation",
			code: "download.host_blocked",
		});
		resolvedAddresses = ["8.8.8.8"];
		await expect(guardedFetch("https://rebinding.example/file", { dnsCache })).rejects.toMatchObject({
			category: "validation",
			code: "download.host_blocked",
		});

		expect(calls).toEqual([]);
		expect(lookupCount).toBe(1);
	});

	test("retries resolution after a failed lookup instead of caching the failure", async () => {
		lookupFailure = Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
		const dnsCache = new MemoryCache<string[]>({ ttlMs: 60_000, maxSize: 200 });
		const calls = stubFetch();

		await expect(guardedFetch("https://retry.example/file", { dnsCache })).rejects.toMatchObject({
			category: "validation",
			code: "download.host_unresolved",
		});
		lookupFailure = undefined;
		resolvedAddresses = ["8.8.8.8"];
		await guardedFetch("https://retry.example/file", { dnsCache });

		expect(calls.map((call) => call.url)).toEqual(["https://8.8.8.8/file"]);
		expect(lookupCount).toBe(2);
	});
});

describe("guardedFetch address fallback", () => {
	test("falls back to the next vetted address when the pinned connection is refused", async () => {
		resolvedAddresses = ["8.8.8.8", "1.1.1.1"];
		const urls: string[] = [];
		globalThis.fetch = ((input: RequestInfo | URL) => {
			urls.push(requestedUrl(input));
			if (urls.length === 1) return Promise.reject(new Error("connect ECONNREFUSED"));

			return Promise.resolve(new Response("ok"));
		}) as typeof fetch;

		const response = await guardedFetch("https://multi.example/file");

		expect(response.status).toBe(200);
		expect(urls).toEqual(["https://8.8.8.8/file", "https://1.1.1.1/file"]);
	});

	test("returns an error status from the pinned address without trying the next address", async () => {
		resolvedAddresses = ["8.8.8.8", "1.1.1.1"];
		const urls: string[] = [];
		globalThis.fetch = ((input: RequestInfo | URL) => {
			urls.push(requestedUrl(input));

			return Promise.resolve(new Response("broken", { status: 500 }));
		}) as typeof fetch;

		const response = await guardedFetch("https://multi.example/file");

		expect(response.status).toBe(500);
		expect(urls).toEqual(["https://8.8.8.8/file"]);
	});
});
