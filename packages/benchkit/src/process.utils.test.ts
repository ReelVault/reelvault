import { afterEach, describe, expect, test } from "bun:test";

import { waitForHealth } from "./process.utils";

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});

describe("waitForHealth", () => {
	test("aborts an attempt that never answers when the budget runs out", async () => {
		globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new Error("attempt aborted")), { once: true });
			})) as typeof fetch;

		await expect(waitForHealth("http://localhost/health", { timeoutMs: 60, pollMs: 10 })).rejects.toMatchObject({
			message: "Process did not become healthy within 60ms (polled http://localhost/health)",
		});
	});

	test("resolves as soon as the process answers", async () => {
		globalThis.fetch = ((_input: RequestInfo | URL, _init?: RequestInit) => Promise.resolve(new Response("ok"))) as typeof fetch;

		await expect(waitForHealth("http://localhost/health", { timeoutMs: 60, pollMs: 10 })).resolves.toBeUndefined();
	});
});
