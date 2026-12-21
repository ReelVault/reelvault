import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PromiseTimeoutError } from "@/utils/async/promise.utils";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { removeTree, scanFilesWithStatsDetailed } from "./directory.utils";
import { statWithTimeout as actualStatWithTimeout } from "./file.utils";

// The real stat is captured before the mock lands: the override delegates every
// non-video path (confinement checks) to it and fails only the video stats.
const realStatWithTimeout = actualStatWithTimeout;

type StatFailureMode = "timeout" | "missing" | "none";
let statFailureMode: StatFailureMode = "none";

mockModuleWithRealExports("@/utils/filesystem/file.utils", {
	statWithTimeout: (path: string) => {
		if (statFailureMode === "none" || !path.endsWith(".mp4")) return realStatWithTimeout(path);
		if (statFailureMode === "timeout") return Promise.reject(new PromiseTimeoutError(`stat timed out: ${path}`));
		const missing = new Error(`ENOENT: no such file or directory, stat '${path}'`) as NodeJS.ErrnoException;
		missing.code = "ENOENT";

		return Promise.reject(missing);
	},
});

afterAll(() => restoreModuleMocks());

describe("scanFilesWithStatsDetailed stat failures", () => {
	test("reports incomplete when a video stat times out instead of treating the file as vanished", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-stat-timeout-"));
		await writeFile(join(root, "movie.mp4"), "x");
		statFailureMode = "timeout";

		try {
			expect(await scanFilesWithStatsDetailed(root, ["mp4"])).toEqual({ entries: [], incomplete: true, walkFailed: false });
		} finally {
			statFailureMode = "none";
			await removeTree(root);
		}
	});

	test("stays complete when a video vanishes between listing and stat", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-stat-missing-"));
		await writeFile(join(root, "movie.mp4"), "x");
		statFailureMode = "missing";

		try {
			expect(await scanFilesWithStatsDetailed(root, ["mp4"])).toEqual({ entries: [], incomplete: false, walkFailed: false });
		} finally {
			statFailureMode = "none";
			await removeTree(root);
		}
	});
});
