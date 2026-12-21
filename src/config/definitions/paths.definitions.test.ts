import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";

import { env } from "@/config/env.config";

import { isSafeDataDirectoryPath } from "./paths.definitions";

describe("isSafeDataDirectoryPath", () => {
	test("refuses a filesystem root or a relative path", () => {
		expect(isSafeDataDirectoryPath("/")).toBe(false);
		expect(isSafeDataDirectoryPath("transcodes")).toBe(false);
	});

	test("refuses a control character in the path", () => {
		expect(isSafeDataDirectoryPath("/var/lib/reelvault\nrm -rf /")).toBe(false);
	});

	test("refuses the data directory and any ancestor containing it", () => {
		const dataDir = resolve(env.ROOT_DIR);

		expect(isSafeDataDirectoryPath(dataDir)).toBe(false);
		expect(isSafeDataDirectoryPath(resolve(dataDir, ".."))).toBe(false);
	});

	test("accepts a dedicated directory below the data directory", () => {
		expect(isSafeDataDirectoryPath(join(resolve(env.ROOT_DIR), "transcodes"))).toBe(true);
	});
});
