import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { MediaAnalysis, MediaAnalyzer } from "@reelvault/sdk/plugin";

import { systemResourcesService } from "@/config/system-resources.service";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { MediaAnalysisFanout } from "./media-analysis.fanout";

function createAnalyzer(id: string, analyze: MediaAnalyzer["analyze"]): MediaAnalyzer {
	return { id, name: id.toUpperCase(), version: "1.0.0", analyze };
}

const media = { id: "file-1", metadataId: "metadata-1", fileName: "movie.mkv", available: true };

describe("MediaAnalysisFanout", () => {
	let fanout: MediaAnalysisFanout;
	const activeStubs: Array<{ restore(): void }> = [];

	beforeEach(() => {
		fanout = new MediaAnalysisFanout();
	});

	afterEach(() => {
		fanout.clear();
		for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	});

	test("assertRegisterable names the plugin that owns a duplicate analyzer", () => {
		fanout.register("owner", [createAnalyzer("dup", () => ({}))]);

		expect(() => fanout.assertRegisterable([createAnalyzer("dup", () => ({}))])).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.entity_conflict", params: { id: "dup", plugin: "owner" } }),
		);
		fanout.assertRegisterable([createAnalyzer("fresh", () => ({}))]);
	});

	test("removeForPlugin frees ids so another plugin can register them", () => {
		fanout.register("plugin-a", [createAnalyzer("shared", () => ({}))]);
		fanout.removeForPlugin("plugin-a");
		fanout.register("plugin-b", [createAnalyzer("shared", () => ({}))]);

		expect(() => fanout.assertRegisterable([createAnalyzer("shared", () => ({}))])).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.entity_conflict",
				params: { id: "shared", plugin: "plugin-b" },
			}),
		);
	});

	test("reports no analyzers until one registers and none again after removal", () => {
		expect(fanout.hasAnalyzers()).toBeFalse();

		fanout.register("p", [createAnalyzer("a", () => ({}))]);
		expect(fanout.hasAnalyzers()).toBeTrue();

		fanout.removeForPlugin("p");
		expect(fanout.hasAnalyzers()).toBeFalse();
	});

	test("merges the fields of every analyzer and keeps the others when one throws", async () => {
		fanout.register("p", [
			createAnalyzer("a-source", () => ({ source: "WEB-DL" })),
			createAnalyzer("broken", () => {
				throw new Error("analysis failed");
			}),
			createAnalyzer("z-quality", () => ({ qualityTag: "2160p" })),
		]);

		await expect(fanout.analyze(media)).resolves.toEqual({ source: "WEB-DL", qualityTag: "2160p" });
	});

	test("a later analyzer's value wins over an earlier one for the same field", async () => {
		fanout.register("p", [createAnalyzer("first", () => ({ source: "WEB-DL" })), createAnalyzer("second", () => ({ source: "BluRay" }))]);

		await expect(fanout.analyze(media)).resolves.toEqual({ source: "BluRay" });
	});

	test("trims values and turns whitespace-only values into null", async () => {
		fanout.register("p", [createAnalyzer("trims", () => ({ source: "  WEB-DL  ", edition: "   " }))]);

		await expect(fanout.analyze(media)).resolves.toEqual({ source: "WEB-DL", edition: null });
	});

	test("an undefined field does not overwrite a value an earlier analyzer set", async () => {
		fanout.register("p", [
			createAnalyzer("probe", () => ({ qualityTag: "2160p" })),
			createAnalyzer("sparse", () => ({ qualityTag: undefined, source: "BluRay" })),
		]);

		await expect(fanout.analyze(media)).resolves.toEqual({ qualityTag: "2160p", source: "BluRay" });
	});

	test("bounds in-flight analyzers across concurrent analyses to the shared budget", async () => {
		const budget = 4;
		activeStubs.push(stubMethod(systemResourcesService, "getIoConcurrency", () => budget));
		let active = 0;
		let maxActive = 0;
		let releaseGate: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			releaseGate = () => resolve();
		});
		const holdGate = async (): Promise<MediaAnalysis> => {
			active++;
			maxActive = Math.max(maxActive, active);
			await gate;
			active--;

			return {};
		};
		fanout.register(
			"p",
			Array.from({ length: 8 }, (_, index) => createAnalyzer(`gated-${index}`, holdGate)),
		);

		const analyses = Array.from({ length: 8 }, () => fanout.analyze(media));
		try {
			// Eight analyses × four pooled analyzers would be 32 bodies in flight
			// without the shared budget; with it the count never passes the budget.
			expect(maxActive).toBe(budget);
		} finally {
			releaseGate();
			await Promise.all(analyses);
		}
	});
});
