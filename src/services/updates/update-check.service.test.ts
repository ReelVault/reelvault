import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import type { AdminUpdateRelease } from "@reelvault/sdk/common";

import { SERVER_VERSION } from "@/config/version.constants";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { buildReleaseFetcher, UpdateCheckService } from "./update-check.service";
import type { PersistedUpdateCheckState, UpdateCheckStateStore } from "./update-check.store";

const SERVER_PAYLOAD = {
	tag_name: "v99.0.0",
	name: "ReelVault Server v99.0.0",
	html_url: "https://github.com/ReelVault/reelvault/releases/tag/v99.0.0",
	published_at: "2026-09-25T00:00:00Z",
	body: "## Changes\n- bug fixes",
	assets: [
		{ name: "ReelVault-Server-99.0.0-linux-x64.tar.gz", browser_download_url: "https://example.com/linux.tar.gz", size: 123 },
		{ name: "SHA256SUMS.txt", browser_download_url: "https://example.com/SHA256SUMS.txt", size: 456 },
		{ name: "garbage", size: "not-a-number" },
	],
};

const WEB_PAYLOAD = {
	tag_name: "v0.2.0",
	name: "ReelVault Web v0.2.0",
	html_url: "https://github.com/ReelVault/website/releases/tag/v0.2.0",
	published_at: "2026-09-25T00:00:00Z",
	body: "## UI changes",
	assets: [{ name: "reelvault-web-0.2.0.zip", browser_download_url: "https://example.com/web.zip", size: 789 }],
};

const SERVER_URL = "https://api.github.com/repos/ReelVault/reelvault/releases/latest";
const WEB_URL = "https://api.github.com/repos/ReelVault/website/releases/latest";

interface FakeResponse {
	status: number;
	body: unknown;
	headers?: Record<string, string>;
}

function serviceWith(responses: Map<string, () => FakeResponse>, store: UpdateCheckStateStore | null = null): UpdateCheckService {
	return new UpdateCheckService((url) => {
		const responder = responses.get(url);
		if (!responder) return Promise.resolve(new Response("not found", { status: 404 }));

		const response = responder();
		const init: ResponseInit = { status: response.status, ...(response.headers ? { headers: response.headers } : {}) };

		return Promise.resolve(new Response(JSON.stringify(response.body), init));
	}, store);
}

function release(version: string): AdminUpdateRelease {
	return {
		version,
		name: `ReelVault ${version}`,
		url: "",
		publishedAt: null,
		notes: null,
		minServerVersion: null,
		assets: [],
	};
}

const stubs: Array<{ restore(): void }> = [];
afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

describe("UpdateCheckService request headers", () => {
	test("sends a User-Agent so GitHub accepts the release check", async () => {
		let sentHeaders: Record<string, string> | undefined;
		const service = new UpdateCheckService(
			buildReleaseFetcher((_url, init) => {
				sentHeaders = init.headers;
				return Promise.resolve(new Response(JSON.stringify(SERVER_PAYLOAD), { status: 200 }));
			}),
		);

		await service.checkLatest(true);

		expect(sentHeaders).toMatchObject({ "user-agent": `ReelVault/${SERVER_VERSION}` });
	});

	test("sends a configured GitHub token as bearer authorization", async () => {
		let sentHeaders: Record<string, string> | undefined;
		const service = new UpdateCheckService(
			buildReleaseFetcher((_url, init) => {
				sentHeaders = init.headers;
				return Promise.resolve(new Response(JSON.stringify(SERVER_PAYLOAD), { status: 200 }));
			}, "ghp_test_token"),
		);

		await service.checkLatest(true);

		expect(sentHeaders).toMatchObject({ authorization: "Bearer ghp_test_token" });
	});
});

describe("UpdateCheckService (two sources)", () => {
	test("maps both release payloads and detects per-component updates", async () => {
		const service = serviceWith(
			new Map<string, () => { status: number; body: unknown }>([
				[SERVER_URL, () => ({ status: 200, body: SERVER_PAYLOAD })],
				[WEB_URL, () => ({ status: 200, body: WEB_PAYLOAD })],
			]),
		);

		await service.checkLatest(true);
		const state = service.getState();

		expect(state.serverLatest?.version).toBe("99.0.0");
		expect(state.webLatest?.version).toBe("0.2.0");
		expect(state.serverUpdateAvailable).toBe(true);
		expect(state.lastCheckedAt).not.toBeNull();
		expect(state.serverLastError).toBeNull();
		expect(state.webLastError).toBeNull();
	});

	test("reads minServerVersion from the web release.json manifest", async () => {
		const webWithManifest = {
			...WEB_PAYLOAD,
			assets: [...WEB_PAYLOAD.assets, { name: "release.json", browser_download_url: "https://example.com/release.json", size: 40 }],
		};
		const service = serviceWith(
			new Map<string, () => { status: number; body: unknown }>([
				[SERVER_URL, () => ({ status: 200, body: SERVER_PAYLOAD })],
				[WEB_URL, () => ({ status: 200, body: webWithManifest })],
				["https://example.com/release.json", () => ({ status: 200, body: { minServerVersion: "1.1.0" } })],
			]),
		);

		await service.checkLatest(true);

		expect(service.getState().webLatest?.minServerVersion).toBe("1.1.0");
	});

	test("a broken manifest degrades to no compatibility constraint", async () => {
		const webWithManifest = {
			...WEB_PAYLOAD,
			assets: [{ name: "release.json", browser_download_url: "https://example.com/release.json", size: 40 }],
		};
		const service = serviceWith(
			new Map<string, () => { status: number; body: unknown }>([
				[SERVER_URL, () => ({ status: 200, body: SERVER_PAYLOAD })],
				[WEB_URL, () => ({ status: 200, body: webWithManifest })],
				["https://example.com/release.json", () => ({ status: 500, body: "boom" })],
			]),
		);

		await service.checkLatest(true);

		expect(service.getState().webLatest?.minServerVersion).toBeNull();
		expect(service.getState().webLastError).toBeNull();
	});

	test("keeps per-source lastError and degrades independently", async () => {
		const service = serviceWith(
			new Map<string, () => { status: number; body: unknown }>([
				[SERVER_URL, () => ({ status: 403, body: { message: "rate limited" } })],
				[WEB_URL, () => ({ status: 200, body: WEB_PAYLOAD })],
			]),
		);

		await service.checkLatest(true);
		const state = service.getState();

		expect(state.serverLatest).toBeNull();
		expect(state.serverLastError).toBe("update.check_failed");
		expect(state.webLatest?.version).toBe("0.2.0");
		expect(state.webLastError).toBeNull();
	});

	test("a garbage tag never counts as an available update", async () => {
		const service = serviceWith(
			new Map<string, () => { status: number; body: unknown }>([
				[SERVER_URL, () => ({ status: 200, body: { tag_name: "not-a-release" } })],
				[WEB_URL, () => ({ status: 404, body: {} })],
			]),
		);

		await service.checkLatest(true);
		const state = service.getState();

		expect(state.serverLatest?.version).toBe("not-a-release");
		expect(state.serverUpdateAvailable).toBe(false);
		expect(state.webLatest).toBeNull();
		expect(state.webLastError).toBe("update.check_failed");
	});
});

describe("UpdateCheckService compatibility manifest", () => {
	test("an invalid minServerVersion fails the web check instead of silently dropping the constraint", async () => {
		const webWithManifest = {
			...WEB_PAYLOAD,
			assets: [{ name: "release.json", browser_download_url: "https://example.com/release.json", size: 40 }],
		};
		const service = serviceWith(
			new Map<string, () => { status: number; body: unknown }>([
				[SERVER_URL, () => ({ status: 200, body: SERVER_PAYLOAD })],
				[WEB_URL, () => ({ status: 200, body: webWithManifest })],
				["https://example.com/release.json", () => ({ status: 200, body: { minServerVersion: "not-a-version" } })],
			]),
		);

		await service.checkLatest(true);
		const state = service.getState();

		expect(state.webLatest).toBeNull();
		expect(state.webLastError).toBe("update.check_failed");
		expect(state.serverLatest?.version).toBe("99.0.0");
		expect(state.serverLastError).toBeNull();
	});
});

describe("UpdateCheckService failed check retry", () => {
	test("retries a failed check after the retry delay instead of waiting out the six-hour TTL", async () => {
		setSystemTime(new Date("2026-01-01T00:00:00Z"));
		try {
			let serverAttempts = 0;
			const service = serviceWith(
				new Map<string, () => { status: number; body: unknown }>([
					[
						SERVER_URL,
						() => {
							serverAttempts++;

							return serverAttempts === 1 ? { status: 503, body: {} } : { status: 200, body: SERVER_PAYLOAD };
						},
					],
					[WEB_URL, () => ({ status: 200, body: WEB_PAYLOAD })],
				]),
			);

			await service.checkLatest(true);
			expect(service.getState().serverLastError).toBe("update.check_failed");

			setSystemTime(new Date("2026-01-01T00:16:00Z"));
			await service.checkLatest();
			await waitFor(() => service.getState().serverLastError === null);

			expect(service.getState().serverLatest?.version).toBe("99.0.0");
		} finally {
			setSystemTime();
		}
	});
});

describe("UpdateCheckService cache and background refresh", () => {
	test("serves the cached releases while the TTL is fresh", async () => {
		setSystemTime(new Date("2026-01-01T00:00:00Z"));
		try {
			let fetchCount = 0;
			const service = new UpdateCheckService(() => {
				fetchCount += 1;

				return Promise.resolve(new Response(JSON.stringify(SERVER_PAYLOAD), { status: 200 }));
			});

			await service.checkLatest(true);
			await service.checkLatest();
			expect(fetchCount).toBe(2); // one fetch per source

			setSystemTime(new Date("2026-01-01T00:01:01Z"));
			await service.checkLatest(true);
			expect(fetchCount).toBe(4);
		} finally {
			setSystemTime();
		}
	});

	test("a stale status read returns immediately while the refresh runs in the background", async () => {
		let releaseAll = false;
		const pendingResolvers: Array<(response: Response) => void> = [];
		const service = new UpdateCheckService(() => {
			if (releaseAll) return Promise.resolve(new Response(JSON.stringify(SERVER_PAYLOAD), { status: 200 }));

			return new Promise<Response>((resolve) => {
				pendingResolvers.push(resolve);
			});
		});

		// The refresh is still pending here, so this call resolves only if the stale read does not wait for it.
		await service.checkLatest();
		expect(service.getState().lastCheckedAt).toBeNull();

		releaseAll = true;
		for (const resolve of pendingResolvers.splice(0)) resolve(new Response(JSON.stringify(SERVER_PAYLOAD), { status: 200 }));

		// A forced read drains the shared background refresh and lands fresh state.
		await service.checkLatest(true);
		expect(service.getState().lastCheckedAt).not.toBeNull();
	});

	test("a background refresh failure is logged and clears the in-flight refresh", async () => {
		setSystemTime(new Date("2026-01-01T00:00:00Z"));
		try {
			const failure = new Error("log writer unavailable");
			let fetchCount = 0;
			const service = new UpdateCheckService(() => {
				fetchCount += 1;

				return Promise.resolve(new Response(JSON.stringify(SERVER_PAYLOAD), { status: 200 }));
			});
			// The tracked refresh is fire-and-forget: the warning is its only observable outcome.
			const warnings: unknown[][] = [];
			stubs.push(
				stubMethod(service.logger, "warn", (...args: unknown[]) => {
					warnings.push(args);
				}),
			);
			// The completion log is the last step of a refresh; throwing there stands in for any
			// failure in the tail after both releases were fetched.
			const infoStub = stubMethod(service.logger, "info", () => {
				throw failure;
			});
			stubs.push(infoStub);

			await service.checkLatest();
			await waitFor(() => warnings.length === 1);

			expect(warnings).toEqual([["Background update check failed — keeping previous state", { error: "log writer unavailable" }]]);
			expect(service.getState().serverLatest?.version).toBe("99.0.0");

			// A wedged in-flight promise would swallow the next stale read instead of refreshing.
			infoStub.restore();
			setSystemTime(new Date("2026-01-01T07:00:00Z"));
			await service.checkLatest();
			await waitFor(() => service.getState().lastCheckedAt === "2026-01-01T07:00:00.000Z");

			expect(fetchCount).toBe(4);
		} finally {
			setSystemTime();
		}
	});
});

describe("UpdateCheckService rate limiting", () => {
	test("records a rate-limited check and waits for GitHub's reset", async () => {
		setSystemTime(new Date("2026-01-01T00:00:00Z"));
		try {
			const resetAt = Math.floor(Date.parse("2026-01-01T00:10:00Z") / 1000);
			let serverAttempts = 0;
			const service = serviceWith(
				new Map<string, () => FakeResponse>([
					[
						SERVER_URL,
						() => {
							serverAttempts += 1;

							return serverAttempts === 1
								? {
										status: 403,
										body: { message: "API rate limit exceeded" },
										headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetAt) },
									}
								: { status: 200, body: SERVER_PAYLOAD };
						},
					],
					[WEB_URL, () => ({ status: 200, body: WEB_PAYLOAD })],
				]),
			);

			await service.checkLatest(true);
			expect(service.getState().serverLastError).toBe("update.rate_limited");

			setSystemTime(new Date("2026-01-01T00:05:00Z"));
			await service.checkLatest();
			expect(serverAttempts).toBe(1);

			setSystemTime(new Date("2026-01-01T00:10:00Z"));
			await service.checkLatest();
			await waitFor(() => service.getState().serverLastError === null);

			expect(serverAttempts).toBe(2);
		} finally {
			setSystemTime();
		}
	});
});

describe("UpdateCheckService persisted state", () => {
	test("hydrates the last known releases from the store", () => {
		const saved: PersistedUpdateCheckState = {
			serverLatest: release("99.0.0"),
			webLatest: release("0.2.0"),
			lastCheckedAt: "2026-01-01T00:00:00.000Z",
			nextCheckAt: Date.parse("2026-01-01T06:00:00.000Z"),
			serverLastError: null,
			webLastError: null,
		};
		let fetchCount = 0;
		const service = new UpdateCheckService(
			() => {
				fetchCount += 1;

				return Promise.resolve(new Response(JSON.stringify(SERVER_PAYLOAD), { status: 200 }));
			},
			{ load: () => saved, save: async () => undefined },
		);

		const state = service.getState();

		expect(state.serverLatest?.version).toBe("99.0.0");
		expect(state.webLatest?.version).toBe("0.2.0");
		expect(state.lastCheckedAt).toBe("2026-01-01T00:00:00.000Z");
		expect(state.serverUpdateAvailable).toBe(true);
		expect(fetchCount).toBe(0);
	});

	test("saves the checked releases so the next boot can show them", async () => {
		setSystemTime(new Date("2026-01-01T00:00:00Z"));
		try {
			const saves: PersistedUpdateCheckState[] = [];
			const service = serviceWith(
				new Map<string, () => FakeResponse>([
					[SERVER_URL, () => ({ status: 200, body: SERVER_PAYLOAD })],
					[WEB_URL, () => ({ status: 200, body: WEB_PAYLOAD })],
				]),
				{
					load: () => null,
					save: (state) => {
						saves.push(state);

						return Promise.resolve();
					},
				},
			);

			await service.checkLatest(true);

			expect(saves).toHaveLength(1);
			expect(saves[0]?.serverLatest?.version).toBe("99.0.0");
			expect(saves[0]?.webLatest?.version).toBe("0.2.0");
			expect(saves[0]?.lastCheckedAt).toBe("2026-01-01T00:00:00.000Z");
		} finally {
			setSystemTime();
		}
	});
});

describe("UpdateCheckService check scheduling", () => {
	test("a forced check inside the minimum interval reuses the last result", async () => {
		setSystemTime(new Date("2026-01-01T00:00:00Z"));
		try {
			let fetchCount = 0;
			const service = new UpdateCheckService(() => {
				fetchCount += 1;

				return Promise.resolve(new Response(JSON.stringify(SERVER_PAYLOAD), { status: 200 }));
			});

			await service.checkLatest(true);
			await service.checkLatest(true);
			expect(fetchCount).toBe(2);

			setSystemTime(new Date("2026-01-01T00:01:01Z"));
			await service.checkLatest(true);
			expect(fetchCount).toBe(4);
		} finally {
			setSystemTime();
		}
	});

	test("a release without archives is retried sooner than the full TTL", async () => {
		setSystemTime(new Date("2026-01-01T00:00:00Z"));
		try {
			const serverWithoutArchives = { ...SERVER_PAYLOAD, assets: [] };
			let fetchCount = 0;
			const service = new UpdateCheckService((url) => {
				fetchCount += 1;

				return Promise.resolve(new Response(JSON.stringify(url === SERVER_URL ? serverWithoutArchives : WEB_PAYLOAD), { status: 200 }));
			});

			await service.checkLatest(true);
			const afterFirstCheck = fetchCount;

			setSystemTime(new Date("2026-01-01T00:05:00Z"));
			await service.checkLatest();
			expect(fetchCount).toBe(afterFirstCheck);

			setSystemTime(new Date("2026-01-01T00:15:01Z"));
			await service.checkLatest();
			await waitFor(() => fetchCount === afterFirstCheck + 2);
			expect(fetchCount).toBe(afterFirstCheck + 2);
		} finally {
			setSystemTime();
		}
	});
});
