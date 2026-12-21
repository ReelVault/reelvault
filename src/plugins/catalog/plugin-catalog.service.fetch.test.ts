import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { strToU8, zipSync } from "fflate";

import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { pluginRepositoriesRepository } from "@/repositories/plugins/plugin-repositories.repository";

import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { pluginCatalogService } from "./plugin-catalog.service";

// The network reads that feed `fetchManifest` and the archive download are mocked;
// repository state and the catalog service's cache run for real.
type FetchImpl = (url: string) => Promise<Response>;
let fetchImpl: FetchImpl = async () => new Response();
mockModuleWithRealExports("@/utils/http/url-guard.utils", {
	guardedFetch: (url: string) => fetchImpl(url),
});

interface FakeDownload {
	directory: string;
	filePath: string;
	checksum: string;
	size: number;
	cleanup(): Promise<void>;
}
let downloadImpl: () => Promise<FakeDownload> = async () => ({
	directory: "",
	filePath: "",
	checksum: "",
	size: 0,
	cleanup: () => Promise.resolve(),
});
mockModuleWithRealExports("@/plugins/catalog/plugin-package/download.fetcher", {
	downloadArchive: () => downloadImpl(),
});

afterAll(() => restoreModuleMocks());

useTestDatabase();

const sha = (digit: string): string => `sha256-${digit.repeat(64)}`;

function manifestEntry(id: string) {
	return {
		id,
		name: id,
		version: "1.0.0",
		category: "other",
		downloadUrl: "https://example.com/pkg.bin",
		checksum: sha("0"),
	};
}

const activeStubs: MethodStub[] = [];
const tempDirs: string[] = [];

function packageArchive(manifest: Record<string, unknown>): string {
	const dir = mkdtempSync(join(tmpdir(), "rv-catalog-package-"));
	tempDirs.push(dir);
	const path = join(dir, "package.zip");
	const entries: Record<string, Uint8Array> = {
		"plugin.json": strToU8(JSON.stringify(manifest)),
		"index.mjs": strToU8("export default { setup: async () => undefined };\n"),
	};
	writeFileSync(path, zipSync(entries, { level: 0 }));

	return path;
}

beforeEach(() => {
	fetchImpl = async () => new Response();
	downloadImpl = async () => ({
		directory: "",
		filePath: "",
		checksum: "",
		size: 0,
		cleanup: () => Promise.resolve(),
	});
});

afterEach(() => {
	for (const stub of activeStubs.toReversed()) stub.restore();
	activeStubs.length = 0;
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("pluginCatalogService catalog install package verification", () => {
	const entry = manifestEntry("org.example.checked");
	const manifestFor = (overrides: Record<string, unknown> = {}) => ({
		id: entry.id,
		name: entry.name,
		version: entry.version,
		entry: "./index.mjs",
		capabilities: ["eventHandler"],
		...overrides,
	});

	test("refuses a package whose manifest id or version differs from the selected catalog entry", async () => {
		const row = await pluginRepositoriesRepository.create({ name: "repo-verify", url: "https://example.com/verify.json" });
		const download = {
			directory: "/nonexistent",
			filePath: packageArchive(manifestFor({ id: "org.example.other", version: "9.9.9" })),
			checksum: entry.checksum,
			size: 1,
			cleanup: () => Promise.resolve(),
		};
		downloadImpl = async () => download;
		let installs = 0;
		activeStubs.push(
			stubMethod(pluginCatalogService, "fetchManifest", () =>
				Promise.resolve({ manifest: { apiVersion: 1, name: "Test", plugins: [entry] }, fetchedAt: Date.now() }),
			),
			stubMethod(pluginManager, "installFromDirectory", () => {
				installs++;

				return Promise.reject(new Error("install must not run"));
			}),
		);

		await expect(pluginCatalogService.installFromCatalog({ repositoryId: row.id, pluginId: entry.id })).rejects.toMatchObject({
			category: "validation",
			code: "plugin.manifest_changed",
			params: { expectedVersion: "1.0.0", actualId: "org.example.other", actualVersion: "9.9.9" },
		});
		expect(installs).toBe(0);
	});

	test("refuses a package whose manifest checksum differs from the catalog checksum", async () => {
		const row = await pluginRepositoriesRepository.create({ name: "repo-checksum", url: "https://example.com/checksum.json" });
		downloadImpl = async () => ({
			directory: "/nonexistent",
			filePath: packageArchive(manifestFor({ checksum: sha("1") })),
			checksum: entry.checksum,
			size: 1,
			cleanup: () => Promise.resolve(),
		});
		let installs = 0;
		activeStubs.push(
			stubMethod(pluginCatalogService, "fetchManifest", () =>
				Promise.resolve({ manifest: { apiVersion: 1, name: "Test", plugins: [entry] }, fetchedAt: Date.now() }),
			),
			stubMethod(pluginManager, "installFromDirectory", () => {
				installs++;

				return Promise.reject(new Error("install must not run"));
			}),
		);

		await expect(pluginCatalogService.installFromCatalog({ repositoryId: row.id, pluginId: entry.id })).rejects.toMatchObject({
			code: "plugin.checksum_mismatch",
		});
		expect(installs).toBe(0);
	});

	test("installs a package whose manifest matches the selected id and version", async () => {
		const row = await pluginRepositoriesRepository.create({ name: "repo-match", url: "https://example.com/match.json" });
		downloadImpl = async () => ({
			directory: "/nonexistent",
			filePath: packageArchive(manifestFor()),
			checksum: entry.checksum,
			size: 1,
			cleanup: () => Promise.resolve(),
		});
		let installedId: string | undefined;
		activeStubs.push(
			stubMethod(pluginCatalogService, "fetchManifest", () =>
				Promise.resolve({ manifest: { apiVersion: 1, name: "Test", plugins: [entry] }, fetchedAt: Date.now() }),
			),
			stubMethod(pluginManager, "installFromDirectory", (_directory: string, options: { source?: string }) => {
				installedId = options.source;

				return Promise.resolve({
					pluginId: entry.id,
					version: entry.version,
					upgraded: false,
					direction: "install" as const,
					state: "enabled" as const,
				});
			}),
		);

		await expect(pluginCatalogService.installFromCatalog({ repositoryId: row.id, pluginId: entry.id })).resolves.toMatchObject({
			pluginId: entry.id,
			version: entry.version,
		});
		expect(installedId).toBe(`catalog:${row.id}:${entry.id}@${entry.version}`);
	});
});

describe("pluginCatalogService manifest cache", () => {
	test("reuses a cached manifest until the 15-minute freshness window closes", async () => {
		await pluginRepositoriesRepository.create({ name: "repo-ttl", url: "https://example.com/ttl.json" });
		activeStubs.push(stubMethod(pluginManager, "getInstalledRecords", () => Promise.resolve([])));
		let fetches = 0;
		fetchImpl = () => {
			fetches++;

			return Promise.resolve(new Response(JSON.stringify({ apiVersion: 1, name: "Test", plugins: [manifestEntry(`plugin-${fetches}`)] })));
		};
		let now = 1_000_000;
		activeStubs.push(stubMethod(Date, "now", () => now));

		const first = await pluginCatalogService.getCatalog();
		expect(first.plugins.map((entry) => entry.id)).toEqual(["plugin-1"]);

		now += 14 * 60_000;
		const withinWindow = await pluginCatalogService.getCatalog();
		expect(withinWindow.plugins.map((entry) => entry.id)).toEqual(["plugin-1"]);

		now += 60_000;
		const atWindow = await pluginCatalogService.getCatalog();
		expect(atWindow.plugins.map((entry) => entry.id)).toEqual(["plugin-2"]);
	});

	test("invalidates the cached manifest when the URL and token change", async () => {
		const row = await pluginRepositoriesRepository.create({ name: "repo-cache", url: "https://example.com/first.json" });
		activeStubs.push(stubMethod(pluginManager, "getInstalledRecords", () => Promise.resolve([])));
		fetchImpl = async (url) =>
			new Response(
				JSON.stringify({
					apiVersion: 1,
					name: "Test",
					plugins: [manifestEntry(url.includes("second") ? "plugin-second" : "plugin-first")],
				}),
			);

		const first = await pluginCatalogService.getCatalog();
		expect(first.plugins.map((entry) => entry.id)).toEqual(["plugin-first"]);

		await pluginCatalogService.updateRepository(row.id, { url: "https://example.com/second.json", token: "secret" });

		const second = await pluginCatalogService.getCatalog();
		expect(second.plugins.map((entry) => entry.id)).toEqual(["plugin-second"]);
	});
});

describe("pluginCatalogService concurrent manifest loads", () => {
	test("fetches the manifest once for concurrent cold catalog reads", async () => {
		const row = await pluginRepositoriesRepository.create({ name: "repo-shared", url: "https://example.com/shared.json" });
		let installedReads = 0;
		activeStubs.push(
			stubMethod(pluginManager, "getInstalledRecords", () => {
				installedReads++;

				return Promise.resolve([]);
			}),
		);
		let fetches = 0;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		fetchImpl = async () => {
			fetches++;
			await gate;

			return new Response(JSON.stringify({ apiVersion: 1, name: "Test", plugins: [manifestEntry("plugin-shared")] }));
		};

		const pending = Promise.all(Array.from({ length: 20 }, () => pluginCatalogService.getCatalog()));
		// All 20 readers are past the install-state read and the first fetch is parked on the gate.
		await waitFor(() => installedReads === 20 && fetches >= 1);
		release();
		const results = await pending;

		for (const catalog of results) {
			expect(catalog.plugins.map((entry) => entry.id)).toEqual(["plugin-shared"]);
			expect(catalog.unavailableRepositories).toEqual([]);
		}
		expect(fetches).toBe(1);

		const stored = await pluginRepositoriesRepository.findById(row.id);
		expect(stored?.lastError).toBeNull();
		expect(stored?.lastRefreshedAt).toBeInstanceOf(Date);
	});

	test("retries the manifest fetch after a shared failed load", async () => {
		const row = await pluginRepositoriesRepository.create({ name: "repo-shared-fail", url: "https://example.com/shared-fail.json" });
		let installedReads = 0;
		activeStubs.push(
			stubMethod(pluginManager, "getInstalledRecords", () => {
				installedReads++;

				return Promise.resolve([]);
			}),
		);
		let fetches = 0;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		fetchImpl = async () => {
			fetches++;
			await gate;

			return new Response("unavailable", { status: 503 });
		};

		const pending = Promise.all(Array.from({ length: 3 }, () => pluginCatalogService.getCatalog()));
		await waitFor(() => installedReads === 3 && fetches >= 1);
		release();
		const results = await pending;

		for (const catalog of results) {
			expect(catalog.plugins).toEqual([]);
			expect(catalog.unavailableRepositories).toEqual([
				{ repositoryId: row.id, repositoryName: "repo-shared-fail", errorCode: "plugin.repository_fetch_failed" },
			]);
		}
		expect(fetches).toBe(1);

		fetchImpl = () => {
			fetches++;

			return Promise.resolve(new Response(JSON.stringify({ apiVersion: 1, name: "Test", plugins: [manifestEntry("plugin-retried")] })));
		};
		const retry = await pluginCatalogService.getCatalog();

		expect(retry.plugins.map((entry) => entry.id)).toEqual(["plugin-retried"]);
		expect(retry.unavailableRepositories).toEqual([]);
		expect(fetches).toBe(2);
	});
});

describe("pluginCatalogService catalog refresh", () => {
	test("reports a failed manifest fetch with its HTTP status", async () => {
		const row = await pluginRepositoriesRepository.create({ name: "repo-fail", url: "https://example.com/fail.json" });
		fetchImpl = async () => new Response("unavailable", { status: 503 });

		await expect(pluginCatalogService.refreshRepository(row.id)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.repository_fetch_failed",
			params: { status: 503 },
		});
	});

	test("removes the downloaded archive when the checksum does not match", async () => {
		const row = await pluginRepositoriesRepository.create({ name: "repo-cleanup", url: "https://example.com/cleanup.json" });
		let cleaned = false;
		downloadImpl = async () => ({
			directory: "/nonexistent/staging",
			filePath: "/nonexistent/staging/package.bin",
			checksum: sha("1"),
			size: 0,
			cleanup: () => {
				cleaned = true;

				return Promise.resolve();
			},
		});
		activeStubs.push(
			stubMethod(pluginCatalogService, "fetchManifest", () =>
				Promise.resolve({
					manifest: { apiVersion: 1, name: "Test", plugins: [manifestEntry("org.example.checked")] },
					fetchedAt: Date.now(),
				}),
			),
		);

		await expect(pluginCatalogService.installFromCatalog({ repositoryId: row.id, pluginId: "org.example.checked" })).rejects.toMatchObject({
			code: "plugin.checksum_mismatch",
		});
		expect(cleaned).toBe(true);
	});

	test("keeps the install error when the downloaded archive cleanup also fails", async () => {
		const row = await pluginRepositoriesRepository.create({ name: "repo-cleanup-fail", url: "https://example.com/cleanup-fail.json" });
		const cleanupFailure = new Error("archive cleanup failed");
		const warnings: Array<{ message: string; meta: Record<string, unknown> | undefined }> = [];
		activeStubs.push(
			stubMethod(pluginCatalogService.logger, "warn", (message: string, meta?: Record<string, unknown>) => {
				warnings.push({ message, meta });
			}),
		);
		downloadImpl = async () => ({
			directory: "/nonexistent/staging",
			filePath: "/nonexistent/staging/package.bin",
			checksum: sha("1"),
			size: 0,
			cleanup: () => Promise.reject(cleanupFailure),
		});
		activeStubs.push(
			stubMethod(pluginCatalogService, "fetchManifest", () =>
				Promise.resolve({
					manifest: { apiVersion: 1, name: "Test", plugins: [manifestEntry("org.example.cleanup-fail")] },
					fetchedAt: Date.now(),
				}),
			),
		);

		await expect(
			pluginCatalogService.installFromCatalog({ repositoryId: row.id, pluginId: "org.example.cleanup-fail" }),
		).rejects.toMatchObject({
			code: "plugin.checksum_mismatch",
		});
		expect(warnings.map(({ message }) => message)).toEqual(["Failed to remove the downloaded plugin archive"]);
		expect(warnings[0]?.meta?.error).toBe(cleanupFailure);
	});
});
