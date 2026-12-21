import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { adminStatsRepository } from "@/repositories/admin/admin-stats.repository";
import { DomainError } from "@/utils/errors/domain.errors";
import { workerService } from "@/workers/worker.service";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { adminService } from "./admin.service";
import { setPluginCspEnabled, setPluginsEnabled } from "./plugins/plugin-state.service";

useTestDatabase();

const stubs: Array<{ restore(): void }> = [];
afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	setSystemTime();
});

describe("setPluginsEnabled", () => {
	test("attempts every plugin and reports each outcome, so one failure does not stop the rest", async () => {
		const setEnabled = stubMethod(pluginManager, "setEnabled", (pluginId: string) =>
			pluginId === "org.example.broken"
				? Promise.reject(new DomainError("not_found", "Plugin not found: org.example.broken"))
				: Promise.resolve(),
		);
		stubs.push(setEnabled);

		const result = await setPluginsEnabled({
			ids: ["org.example.a", "org.example.broken", "org.example.b"],
			patch: { enabled: true },
		});

		expect(result.results).toHaveLength(3);
		expect(result.results[0]).toEqual({ id: "org.example.a", status: "ok" });
		expect(result.results[1]).toMatchObject({ id: "org.example.broken", status: "error", code: "not_found", error: "not_found" });
		expect(result.results[2]).toEqual({ id: "org.example.b", status: "ok" });
	});

	test("reports a third-party failure as a stable code, never its message", async () => {
		stubs.push(stubMethod(pluginManager, "setEnabled", () => Promise.reject(new Error("ENOENT: /home/operator/plugins/broken/index.js"))));

		const result = await setPluginsEnabled({ ids: ["org.example.broken"], patch: { enabled: true } });

		expect(result.results).toEqual([{ id: "org.example.broken", status: "error", error: "internal" }]);
	});
});

describe("setPluginCspEnabled", () => {
	test("reports a plugin that is not loaded as not found", async () => {
		// Plugin runtime boundary: no plugin is loaded, so the write is stubbed and the lookup comes back empty.
		const setCsp = stubMethod(pluginManager, "setPluginCspDisabled", () => Promise.resolve());
		stubs.push(setCsp);
		const details = stubMethod(pluginManager, "getPackageDetails", () => Promise.resolve({ capabilities: [], cspDisabled: false }));
		stubs.push(details);

		// The plugin is not loaded in this test, so the status lookup comes back empty and the method reports it.
		await expect(setPluginCspEnabled("org.example.csp", false)).rejects.toMatchObject({ code: "plugin.not_found" });
	});
});

describe("adminService.stats stale-while-revalidate", () => {
	test("serves the stale snapshot on every poll until one background refresh replaces it", async () => {
		const now = Date.parse("2026-01-01T12:00:00.000Z");
		setSystemTime(new Date(now));
		let releaseRefresh: (() => void) | undefined;
		const refreshGate = new Promise<void>((resolve) => {
			releaseRefresh = resolve;
		});
		let metadataReads = 0;
		const row = (total: number) => ({
			totalCount: total,
			moviesCount: 0,
			tvShowsCount: 0,
			lowConfidenceCount: 0,
			missingTranslationCount: 0,
		});
		stubs.push(
			stubMethod(adminStatsRepository, "getMetadataStats", async () => {
				metadataReads++;

				return metadataReads === 1 ? row(1) : await refreshGate.then(() => row(2));
			}),
			stubMethod(adminStatsRepository, "getMediaStats", () =>
				Promise.resolve({
					totalFiles: 0,
					totalSize: 0,
					moviesCount: 0,
					episodesCount: 0,
					withQualityCount: 0,
				}),
			),
			stubMethod(adminStatsRepository, "getMarkerStats", () =>
				Promise.resolve({
					totalCount: 0,
					introsCount: 0,
					creditsCount: 0,
					highlightsCount: 0,
					fromPluginsCount: 0,
				}),
			),
			stubMethod(workerService, "getStats", () => Promise.resolve([])),
		);

		const initial = await adminService.statsWithFreshness();
		expect(initial.stale).toBe(false);
		expect(initial.value.metadata?.totalCount).toBe(1);
		expect(metadataReads).toBe(1);

		setSystemTime(new Date(now + 31_000));
		const first = await adminService.statsWithFreshness();
		const refresh = adminService.peekStatsRefresh();
		const second = await adminService.statsWithFreshness();
		expect(first.stale).toBe(true);
		expect(first.value.metadata?.totalCount).toBe(1);
		expect(second.stale).toBe(true);
		expect(second.value.metadata?.totalCount).toBe(1);
		if (!refresh) throw new Error("Expected a background refresh");
		expect(adminService.peekStatsRefresh()).toBe(refresh);
		expect(metadataReads).toBe(1);

		releaseRefresh?.();
		await refresh;
		const afterRefresh = await adminService.statsWithFreshness();
		expect(afterRefresh.stale).toBe(false);
		expect(afterRefresh.value.metadata?.totalCount).toBe(2);
		expect(metadataReads).toBe(2);
	});
});

test("concurrent stats reads share one cached aggregate snapshot", async () => {
	adminService.invalidateStatsCache();
	const media = { totalFiles: 12, totalSize: 819, moviesCount: 8, episodesCount: 4, withQualityCount: 2 };
	let mediaReads = 0;
	stubs.push(
		stubMethod(adminStatsRepository, "getMediaStats", () => {
			mediaReads++;

			return Promise.resolve(media);
		}),
	);

	const [first, second] = await Promise.all([adminService.stats(), adminService.stats()]);

	expect(mediaReads).toBe(1);
	expect(first.media).toEqual(media);
	expect(second.media).toEqual(media);
});

test("a catalog write invalidation makes the next stats read recompute the counters", async () => {
	adminService.invalidateStatsCache();
	let reads = 0;
	stubs.push(
		stubMethod(adminStatsRepository, "getMediaStats", () => {
			reads++;

			return Promise.resolve({
				totalFiles: reads === 1 ? 7 : 9,
				totalSize: 819,
				moviesCount: 4,
				episodesCount: 2,
				withQualityCount: 1,
			});
		}),
	);

	const before = await adminService.stats();
	adminService.invalidateStatsCache();
	const after = await adminService.stats();

	expect(before).toMatchObject({ media: { totalFiles: 7 } });
	expect(after).toMatchObject({ media: { totalFiles: 9 } });
	expect(reads).toBe(2);
});
