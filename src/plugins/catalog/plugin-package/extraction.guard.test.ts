import { describe, expect, test } from "bun:test";
import { isAbsolute, relative, sep } from "node:path";

import { checkProperty, custom } from "../../../../tests/helpers/property.helper";
import { assertSafeDestination, conflictingEntry, createEntryCounter, invalidSymlink } from "./extraction.guard";

describe("extraction guard error params", () => {
	test("names the offending path in an unsafe-path error", () => {
		expect(() => assertSafeDestination("/work/root", "../escape.txt")).toThrow(
			expect.objectContaining({
				category: "validation",
				code: "plugin.package_path_unsafe",
				params: { path: "../escape.txt" },
			}),
		);
	});

	test("names the conflicting path in a conflicting-entry error", () => {
		expect(conflictingEntry("plugin/lnk")).toMatchObject({
			category: "validation",
			code: "plugin.package_path_conflict",
			params: { path: "plugin/lnk" },
		});
	});

	test("names the symlink in an invalid-symlink error", () => {
		expect(invalidSymlink("plugin/link.mjs", "an absolute symlink")).toMatchObject({
			category: "validation",
			code: "plugin.package_symlink_invalid",
			params: { path: "plugin/link.mjs" },
		});
	});
});

describe("extraction guard properties", () => {
	const SAFE_SEGMENTS = ["a", "b", ".", "", "x y", "...", "file.mkv", "nested"];
	const workRoot = (random: () => number) => `/srv/work-${Math.floor(random() * 1000)}`;

	test("every accepted entry path stays under the work root", () => {
		checkProperty(
			custom((random) => {
				const root = workRoot(random);
				const depth = Math.floor(random() * 4);
				const segments = [
					"plugin",
					...Array.from({ length: depth }, () => SAFE_SEGMENTS[Math.floor(random() * SAFE_SEGMENTS.length)] ?? "a"),
				];

				return { root, entryPath: segments.join(random() < 0.3 ? "\\" : "/") };
			}),
			({ root, entryPath }) => {
				const target = assertSafeDestination(root, entryPath);
				const fromRoot = relative(root, target);

				expect(fromRoot === "" || (fromRoot.split(sep)[0] !== ".." && !isAbsolute(fromRoot))).toBe(true);
			},
		);
	});

	test("an absolute, parent or NUL segment is always refused", () => {
		checkProperty(
			custom((random) => {
				const root = workRoot(random);
				const segments = Array.from(
					{ length: Math.floor(random() * 3) },
					() => SAFE_SEGMENTS[Math.floor(random() * SAFE_SEGMENTS.length)] ?? "a",
				);
				const injection = Math.floor(random() * 3);
				if (injection === 0) return { root, entryPath: `/${segments.join("/")}` };
				if (injection === 1) {
					segments.splice(Math.floor(random() * (segments.length + 1)), 0, "..");

					return { root, entryPath: segments.join("/") };
				}

				return { root, entryPath: `${segments.join("/")}\0suffix` };
			}),
			({ root, entryPath }) => {
				expect(() => assertSafeDestination(root, entryPath)).toThrow(
					expect.objectContaining({ category: "validation", code: "plugin.package_path_unsafe" }),
				);
			},
		);
	});

	test("an entry counter allows exactly its limit and refuses every entry after it", () => {
		checkProperty(
			custom((random) => 1 + Math.floor(random() * 100)),
			(limit) => {
				const countEntry = createEntryCounter(limit);
				for (let index = 0; index < limit; index++) countEntry();

				expect(() => countEntry()).toThrow(expect.objectContaining({ category: "validation", code: "plugin.package_unpacked_too_large" }));
				expect(() => countEntry()).toThrow(expect.objectContaining({ category: "validation", code: "plugin.package_unpacked_too_large" }));
			},
		);
	});
});
