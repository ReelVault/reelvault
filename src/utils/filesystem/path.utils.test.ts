import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

import { systemSettingsStore } from "@/config/system-settings.store";

import { seededRandom } from "../../../tests/helpers/random.helper";
import {
	createConfinedRealPathResolver,
	getFileNameWithoutExt,
	isCanonicalAbsolutePath,
	isNormalizedRelativePath,
	isSubpath,
	isVideoFile,
	longestMatchingRootIndex,
	normalizePath,
	resolveConfinedRealPath,
	resolveWithin,
	startsWithPathPrefix,
} from "./path.utils";

// The settings store is process-global — never leak overrides into other tests.
afterEach(() => systemSettingsStore.clearRuntimeValues());

describe("isVideoFile", () => {
	test("classifies by the configured extension list", () => {
		expect(isVideoFile("/media/movie.mkv")).toBe(true);
		expect(isVideoFile("/media/movie.MP4")).toBe(true);
		expect(isVideoFile("/media/movie.ts")).toBe(true);
		expect(isVideoFile("/media/notes.txt")).toBe(false);
	});

	test("picks up extension-list changes without a restart", () => {
		expect(isVideoFile("/media/clip.custom")).toBe(false);

		systemSettingsStore.setRuntimeValue("scanning.supportedVideoExtensions", [".custom"]);
		expect(isVideoFile("/media/clip.custom")).toBe(true);
		expect(isVideoFile("/media/movie.mkv")).toBe(false);

		systemSettingsStore.clearRuntimeValues();
		expect(isVideoFile("/media/movie.mkv")).toBe(true);
		expect(isVideoFile("/media/clip.custom")).toBe(false);
	});
});

describe("isCanonicalAbsolutePath", () => {
	test("accepts only the absolute form resolve would return unchanged", () => {
		const canonical = ["/library/bad/movie.mkv", "/library/.hidden/movie.mkv", "/library/file.", "/a"];
		const notCanonical = [
			"/",
			"/library/",
			"/library//bad/movie.mkv",
			"/library/./bad/movie.mkv",
			"/library/bad/../movie.mkv",
			"/library/bad/.",
			"/library/bad/..",
			"relative/movie.mkv",
			String.raw`C:\media\file.mkv`,
			String.raw`/library\bad\movie.mkv`,
			"",
		];

		for (const path of canonical) expect(isCanonicalAbsolutePath(path)).toBe(true);
		for (const path of notCanonical) expect(isCanonicalAbsolutePath(path)).toBe(false);
	});
});

describe("isNormalizedRelativePath", () => {
	test("accepts relative paths whose segments normalization would leave unchanged", () => {
		const normalized = [
			"movie.mkv",
			"nested/movie.mkv",
			"..foo.mp4",
			"nested/..foo/movie.mkv",
			".hidden/movie.mkv",
			String.raw`nested\episode.mkv`,
			"dir~/movie.mkv~",
		];

		for (const path of normalized) expect(isNormalizedRelativePath(path)).toBe(true);
	});

	test("rejects empty and dot segments behind either separator", () => {
		const notNormalized = [
			"",
			".",
			"..",
			"./movie.mkv",
			"nested/./movie.mkv",
			"nested/../movie.mkv",
			"/movie.mkv",
			"movie.mkv/",
			"nested//movie.mkv",
			String.raw`..\movie.mkv`,
			String.raw`.\movie.mkv`,
			String.raw`nested\\movie.mkv`,
			"nested/movie.mkv/..",
		];

		for (const path of notNormalized) expect(isNormalizedRelativePath(path)).toBe(false);
	});
});

describe("startsWithPathPrefix", () => {
	test("matches an exact prefix without folding", () => {
		expect(startsWithPathPrefix("/srv/Root/file.mkv", "/srv/Root", false)).toBe(true);
	});

	test("folds case only when the platform comparison asks for it", () => {
		expect(startsWithPathPrefix("/srv/root/file.mkv", "/srv/Root", false)).toBe(false);
		expect(startsWithPathPrefix("/srv/root/file.mkv", "/srv/Root", true)).toBe(true);
	});

	test("keeps the segment boundary in the prefix under folding", () => {
		expect(startsWithPathPrefix("/srv/root/file.mkv", "/srv/Root/", true)).toBe(true);
		expect(startsWithPathPrefix("/srv/root2/file.mkv", "/srv/Root/", true)).toBe(false);
	});
});

describe("isSubpath", () => {
	test("returns true for a direct child file", () => {
		expect(isSubpath("/home/user/subtitles/movie.vtt", "/home/user/subtitles")).toBe(true);
	});

	test("returns true for a deeply nested child file", () => {
		expect(isSubpath("/home/user/subtitles/nested/dir/movie.vtt", "/home/user/subtitles")).toBe(true);
	});

	test("returns false when candidate is the parent directory itself", () => {
		expect(isSubpath("/home/user/subtitles", "/home/user/subtitles")).toBe(false);
	});

	test("returns false for a sibling directory with similar prefix", () => {
		expect(isSubpath("/home/user/subtitles-other/movie.vtt", "/home/user/subtitles")).toBe(false);
	});

	test("returns false for a parent directory escaping via dot-dot traversal", () => {
		expect(isSubpath("/home/user/subtitles/../secret.txt", "/home/user/subtitles")).toBe(false);
	});

	test("returns false for an entirely different path", () => {
		expect(isSubpath("/var/log/app.log", "/home/user/subtitles")).toBe(false);
	});

	test("keeps a filesystem-root parent without a double separator", () => {
		expect(isSubpath("/var/log/app.log", "/")).toBe(true);
	});
});

describe("isSubpath spelling variants", () => {
	test("contains the root itself under a root parent", () => {
		const cases: Array<readonly [string, string, boolean]> = [
			["/", "/", true],
			["/a", "/", true],
			["/", "/a", false],
		];

		for (const [candidate, parent, expected] of cases) {
			expect(isSubpath(candidate, parent)).toBe(expected);
		}
	});

	test("requires a separator after the parent segment", () => {
		const cases: Array<readonly [string, string, boolean]> = [
			["/srv/root2/file.mkv", "/srv/root", false],
			["/srv/root/file.mkv", "/srv/root", true],
			["/a", "/a/b", false],
		];

		for (const [candidate, parent, expected] of cases) {
			expect(isSubpath(candidate, parent)).toBe(expected);
		}
	});

	test("ignores trailing-slash spelling on either path", () => {
		const cases: Array<readonly [string, string, boolean]> = [
			["/a/b/", "/a/b", false],
			["/a/b", "/a/b/", false],
			["/a/b/c/", "/a/b", true],
			["/a/b/c", "/a/b/", true],
		];

		for (const [candidate, parent, expected] of cases) {
			expect(isSubpath(candidate, parent)).toBe(expected);
		}
	});

	test("resolves relative paths against the same base", () => {
		const cases: Array<readonly [string, string, boolean]> = [
			["a/b", "a", true],
			["a", "a", false],
			["a/b", "b", false],
			["./a/b", "a", true],
			["a/b", "./a", true],
		];

		for (const [candidate, parent, expected] of cases) {
			expect(isSubpath(candidate, parent)).toBe(expected);
		}
	});

	test("resolves dot segments before comparing", () => {
		const cases: Array<readonly [string, string, boolean]> = [
			["/a/b/../b/c", "/a/b", true],
			["/a/./b/c", "/a/b", true],
			["a/../a/b", "a", true],
			["/a/b/.", "/a/b", false],
			["/a/b/..", "/a", false],
			["/a/b/../secret", "/a/b", false],
		];

		for (const [candidate, parent, expected] of cases) {
			expect(isSubpath(candidate, parent)).toBe(expected);
		}
	});
});

describe("isSubpath names, case and separators", () => {
	test("treats dot-prefixed and dotted names as ordinary segments", () => {
		const cases: Array<readonly [string, string, boolean]> = [
			["/a/.hidden/c", "/a", true],
			["/a/.../c", "/a", true],
			["/a/b.", "/a", true],
			["/a/b./c", "/a/b", false],
			[".hidden/b", ".hidden", true],
		];

		for (const [candidate, parent, expected] of cases) {
			expect(isSubpath(candidate, parent)).toBe(expected);
		}
	});

	test("treats backslashes as ordinary characters in POSIX paths", () => {
		const cases: Array<readonly [string, string, boolean]> = [
			[String.raw`/a\b/c`, "/a", false],
			[String.raw`/a/b\c/d`, "/a/b", false],
			["/a/b/c", String.raw`/a\b`, false],
		];

		for (const [candidate, parent, expected] of cases) {
			expect(isSubpath(candidate, parent)).toBe(expected);
		}
	});

	test("resolves an empty path to the working directory", () => {
		const cases: Array<readonly [string, string, boolean]> = [
			["", "/", true],
			["sub/c", "", true],
			["", "sub", false],
		];

		for (const [candidate, parent, expected] of cases) {
			expect(isSubpath(candidate, parent)).toBe(expected);
		}
	});

	test("compares segment case exactly", () => {
		const cases: Array<readonly [string, string, boolean]> = [
			["/a/B/c", "/a/b", false],
			["/A/b/c", "/a/b", false],
			["/a/b/C", "/a/b", true],
		];

		for (const [candidate, parent, expected] of cases) {
			expect(isSubpath(candidate, parent)).toBe(expected);
		}
	});

	test("collapses repeated separators before comparing", () => {
		const cases: Array<readonly [string, string, boolean]> = [
			["/a//b/c", "/a/b", true],
			["/a/b//c", "/a//b", true],
			["/a///b", "/a/b", false],
		];

		for (const [candidate, parent, expected] of cases) {
			expect(isSubpath(candidate, parent)).toBe(expected);
		}
	});
});

describe("resolveWithin", () => {
	test("resolves a name under the root and refuses parent traversal", () => {
		expect(resolveWithin("/var/log", "app.log")).toBe("/var/log/app.log");
		expect(resolveWithin("/var/log", "../etc/passwd")).toBeUndefined();
	});
});

describe("longestMatchingRootIndex", () => {
	test("picks the longest root containing the target over a shorter ancestor", () => {
		expect(longestMatchingRootIndex(["/media", "/media/movies", "/other"], "/media/movies/film.mkv")).toBe(1);
	});

	test("matches a root equal to the target", () => {
		expect(longestMatchingRootIndex(["/media", "/media/movies"], "/media/movies")).toBe(1);
	});

	test("refuses a sibling that only shares a name prefix with a root", () => {
		expect(longestMatchingRootIndex(["/media"], "/media2/film.mkv")).toBeUndefined();
	});

	test("picks the first root when two matching roots tie on length", () => {
		expect(longestMatchingRootIndex(["/media", "/media"], "/media/film.mkv")).toBe(0);
	});

	test("returns undefined when no root contains the target", () => {
		expect(longestMatchingRootIndex(["/media", "/other"], "/elsewhere/film.mkv")).toBeUndefined();
	});
});

describe("getFileNameWithoutExt", () => {
	test("extracts name without extension", () => {
		expect(getFileNameWithoutExt("/media/movies/Avatar (2009).mkv")).toBe("Avatar (2009)");
		expect(getFileNameWithoutExt("archive.tar.gz")).toBe("archive.tar");
		expect(getFileNameWithoutExt("/path/to/noextension")).toBe("noextension");
	});
});

describe("normalizePath", () => {
	test("normalizes multiple slashes and, on Windows, backslashes to single forward slash", () => {
		const windowsPath = String.raw`C:\media\\movies\file.mkv`;
		const expected = sep === "\\" ? "C:/media/movies/file.mkv" : windowsPath;
		expect(normalizePath(windowsPath)).toBe(expected);
		expect(normalizePath("/var///log////app.log")).toBe("/var/log/app.log");
		expect(normalizePath("path/to//something")).toBe("path/to/something");
	});

	test("keeps a backslash as an ordinary POSIX file-name character", () => {
		const sample = String.raw`/media/a\b.mkv`;
		expect(normalizePath(sample)).toBe(sep === "\\" ? "/media/a/b.mkv" : sample);
		if (sep === "/") expect(isSubpath(normalizePath(sample), "/media/a")).toBe(false);
	});

	test("leaves paths with single separators and no backslashes untouched", () => {
		const cases: Array<readonly [string, string]> = [
			["/media/movies/file.mkv", "/media/movies/file.mkv"],
			["/", "/"],
			["", ""],
			["movies/file.mkv", "movies/file.mkv"],
			["/media/movies/", "/media/movies/"],
			["../movies/file.mkv", "../movies/file.mkv"],
			["/a/b/../c/file.mkv", "/a/b/../c/file.mkv"],
			["./movies/file.mkv", "./movies/file.mkv"],
			["/média/película/ファイル.mkv", "/média/película/ファイル.mkv"],
			["/media/🎬 movie/film.mkv", "/media/🎬 movie/film.mkv"],
		];

		for (const [path, expected] of cases) expect(normalizePath(path)).toBe(expected);
	});

	test("rewrites backslashes and repeated separators in mixed paths", () => {
		const windowsExpected = (value: string) => (sep === "\\" ? value : undefined);
		const cases: Array<readonly [string, string | undefined]> = [
			["/var//log/app.log", "/var/log/app.log"],
			["/var///log/app.log", "/var/log/app.log"],
			["path/to//", "path/to/"],
			["//", "/"],
			[String.raw`C:\x`, windowsExpected("C:/x")],
			[String.raw`a\b\c.mkv`, windowsExpected("a/b/c.mkv")],
			[String.raw`C:\media//movies\\file.mkv`, windowsExpected("C:/media/movies/file.mkv")],
			[String.raw`..\movies\file.mkv`, windowsExpected("../movies/file.mkv")],
			["/media/🎬 movie//film.mkv", "/media/🎬 movie/film.mkv"],
			[String.raw`a\\`, windowsExpected("a/")],
		];

		for (const [path, expected] of cases) {
			if (expected !== undefined) expect(normalizePath(path)).toBe(expected);
		}
	});
});

describe("path confinement", () => {
	const ROOT = "/srv/root";

	test("maps traversal and normalization inputs to their literal POSIX outcomes", () => {
		const cases: Array<readonly [string, string | undefined]> = [
			["", undefined],
			[".", undefined],
			["..", undefined],
			["a/../../x", undefined],
			["a/./b", "/srv/root/a/b"],
			["/etc/passwd", "/srv/root/etc/passwd"],
			[String.raw`C:\x`, String.raw`/srv/root/C:\x`],
			["sub/../b.txt", "/srv/root/b.txt"],
		];

		for (const [candidate, expected] of cases) {
			expect(resolveWithin(ROOT, candidate)).toBe(expected);
		}
	});

	test("rejects a sibling whose name merely starts with the root name", () => {
		expect(isSubpath("/a/bc/x", "/a/b")).toBe(false);
		expect(isSubpath("/a/b/c", "/a/b")).toBe(true);
	});

	test("never returns a generated candidate outside the root", () => {
		const random = seededRandom(0x50415448);
		const segments = ["a", "b", "..", ".", ""];

		for (let caseIndex = 0; caseIndex < 100; caseIndex++) {
			const length = 1 + Math.floor(random() * 3);
			const parts: string[] = [];
			for (let part = 0; part < length; part++) {
				const segment = segments[Math.floor(random() * segments.length)];
				if (segment !== undefined) parts.push(segment);
			}

			const resolved = resolveWithin(ROOT, parts.join("/"));
			if (resolved === undefined) continue;

			const fromRoot = relative(ROOT, resolved);
			expect(fromRoot === "" || fromRoot.startsWith("..") || isAbsolute(fromRoot)).toBe(false);
		}
	});

	describe("symlink confinement", () => {
		let tempDir = "";
		afterEach(() => {
			if (tempDir) rmSync(tempDir, { recursive: true, force: true });
			tempDir = "";
		});

		test("reports a link inside the root as confined to its real path", async () => {
			tempDir = mkdtempSync(join(tmpdir(), "rv-path-prop-"));
			const root = join(tempDir, "root");
			mkdirSync(root);
			writeFileSync(join(root, "inside.txt"), "inside");
			symlinkSync(join(root, "inside.txt"), join(root, "link"));

			expect(await resolveConfinedRealPath(join(root, "link"), [root])).toEqual({
				status: "confined",
				path: realpathSync(join(root, "inside.txt")),
			});
		});

		test("refuses a link whose real path lies outside the root", async () => {
			tempDir = mkdtempSync(join(tmpdir(), "rv-path-prop-"));
			const root = join(tempDir, "root");
			const outside = join(tempDir, "outside");
			mkdirSync(root);
			mkdirSync(outside);
			writeFileSync(join(outside, "secret.txt"), "outside");
			symlinkSync(join(outside, "secret.txt"), join(root, "link"));

			expect(await resolveConfinedRealPath(join(root, "link"), [root])).toEqual({
				status: "escaped",
				path: realpathSync(join(outside, "secret.txt")),
			});
		});

		test("reports a path that does not exist as missing", async () => {
			tempDir = mkdtempSync(join(tmpdir(), "rv-path-missing-"));
			const root = join(tempDir, "root");
			mkdirSync(root);

			expect(await resolveConfinedRealPath(join(root, "ghost.mkv"), [root])).toEqual({ status: "missing" });
		});

		test("reports a dangling symlink as missing", async () => {
			tempDir = mkdtempSync(join(tmpdir(), "rv-path-dangling-"));
			const root = join(tempDir, "root");
			mkdirSync(root);
			symlinkSync(join(root, "gone.mkv"), join(root, "dangling"));

			expect(await resolveConfinedRealPath(join(root, "dangling"), [root])).toEqual({ status: "missing" });
		});
	});
});

describe("createConfinedRealPathResolver", () => {
	let tempDir = "";
	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
		tempDir = "";
	});

	test("resolves the roots once across a batch of confinement checks", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-path-batch-"));
		const root = join(tempDir, "root");
		mkdirSync(root);
		writeFileSync(join(root, "first.mkv"), "first");
		writeFileSync(join(root, "second.mkv"), "second");
		symlinkSync(join(root, "first.mkv"), join(root, "link.mkv"));

		const fsPromises = await import("node:fs/promises");
		const realpathSpy = spyOn(fsPromises, "realpath");
		try {
			const resolveConfined = createConfinedRealPathResolver([root]);
			const results = await Promise.all([
				resolveConfined(join(root, "first.mkv")),
				resolveConfined(join(root, "link.mkv")),
				resolveConfined(join(root, "second.mkv")),
				resolveConfined(join(root, "ghost.mkv")),
			]);

			expect(results).toEqual([
				{ status: "confined", path: realpathSync(join(root, "first.mkv")) },
				{ status: "confined", path: realpathSync(join(root, "first.mkv")) },
				{ status: "confined", path: realpathSync(join(root, "second.mkv")) },
				{ status: "missing" },
			]);
			expect(realpathSpy.mock.calls.filter(([path]) => path === root)).toHaveLength(1);
		} finally {
			realpathSpy.mockRestore();
		}
	});

	test("refuses paths outside the root however they are spelled", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-path-spelling-"));
		const root = join(tempDir, "root");
		const outside = join(tempDir, "outside");
		mkdirSync(root);
		mkdirSync(outside);
		writeFileSync(join(outside, "secret.txt"), "outside");
		symlinkSync(join(outside, "secret.txt"), join(root, "link"));

		const resolveConfined = createConfinedRealPathResolver([root]);
		const candidates = [join(root, "..", "outside", "secret.txt"), join(outside, "secret.txt"), join(root, "link")];
		for (const candidate of candidates) {
			expect(await resolveConfined(candidate)).toEqual({ status: "escaped", path: realpathSync(join(outside, "secret.txt")) });
		}
	});

	test("judges a file replaced by an escaping link after the first check", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-path-swapped-"));
		const root = join(tempDir, "root");
		const outside = join(tempDir, "outside");
		mkdirSync(root);
		mkdirSync(outside);
		writeFileSync(join(root, "movie.mkv"), "video");
		writeFileSync(join(outside, "secret.txt"), "outside");

		const resolveConfined = createConfinedRealPathResolver([root]);
		expect(await resolveConfined(join(root, "movie.mkv"))).toEqual({
			status: "confined",
			path: realpathSync(join(root, "movie.mkv")),
		});

		unlinkSync(join(root, "movie.mkv"));
		symlinkSync(join(outside, "secret.txt"), join(root, "movie.mkv"));

		expect(await resolveConfined(join(root, "movie.mkv"))).toEqual({
			status: "escaped",
			path: realpathSync(join(outside, "secret.txt")),
		});
	});
});

describe("createConfinedRealPathResolver root spellings", () => {
	let tempDir = "";
	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
		tempDir = "";
	});

	test("confines files under a root spelled with a trailing slash across repeated checks", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-path-spelled-"));
		const root = join(tempDir, "root");
		mkdirSync(root);
		writeFileSync(join(root, "first.mkv"), "first");
		writeFileSync(join(root, "second.mkv"), "second");

		const resolveConfined = createConfinedRealPathResolver([`${root}/`]);

		expect(await resolveConfined(join(root, "first.mkv"))).toEqual({ status: "confined", path: realpathSync(join(root, "first.mkv")) });
		expect(await resolveConfined(join(root, "second.mkv"))).toEqual({ status: "confined", path: realpathSync(join(root, "second.mkv")) });
	});

	test("confines a file under the second of two roots and refuses one under neither", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-path-two-roots-"));
		const first = join(tempDir, "first-root");
		const second = join(tempDir, "second-root");
		const outside = join(tempDir, "outside");
		mkdirSync(first);
		mkdirSync(second);
		mkdirSync(outside);
		writeFileSync(join(second, "movie.mkv"), "video");
		writeFileSync(join(outside, "secret.txt"), "outside");

		const resolveConfined = createConfinedRealPathResolver([first, second]);

		expect(await resolveConfined(join(second, "movie.mkv"))).toEqual({ status: "confined", path: realpathSync(join(second, "movie.mkv")) });
		expect(await resolveConfined(join(outside, "secret.txt"))).toEqual({
			status: "escaped",
			path: realpathSync(join(outside, "secret.txt")),
		});
	});

	test("confines every existing file under a filesystem-root root", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-path-fs-root-"));
		const root = join(tempDir, "root");
		mkdirSync(root);
		writeFileSync(join(root, "movie.mkv"), "video");

		const resolveConfined = createConfinedRealPathResolver(["/"]);

		expect(await resolveConfined(join(root, "movie.mkv"))).toEqual({ status: "confined", path: realpathSync(join(root, "movie.mkv")) });
	});
});

describe("resolveConfinedRealPath root cache staleness", () => {
	let tempDir = "";
	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
		tempDir = "";
	});

	test("keeps judging by the cached root after the root link is repointed within the TTL", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-path-repoint-"));
		const dirA = join(tempDir, "a");
		const dirB = join(tempDir, "b");
		const link = join(tempDir, "root-link");
		mkdirSync(dirA);
		mkdirSync(dirB);
		writeFileSync(join(dirA, "movie.mkv"), "a");
		writeFileSync(join(dirB, "movie.mkv"), "b");
		symlinkSync(dirA, link, "dir");

		expect(await resolveConfinedRealPath(join(dirA, "movie.mkv"), [link])).toEqual({
			status: "confined",
			path: realpathSync(join(dirA, "movie.mkv")),
		});

		unlinkSync(link);
		symlinkSync(dirB, link, "dir");

		// The new target is outside the cached root, so it reads as escaped
		// until the TTL lapses; the old target keeps deciding meanwhile.
		expect(await resolveConfinedRealPath(join(dirB, "movie.mkv"), [link])).toEqual({
			status: "escaped",
			path: realpathSync(join(dirB, "movie.mkv")),
		});
		expect(await resolveConfinedRealPath(join(dirA, "movie.mkv"), [link])).toEqual({
			status: "confined",
			path: realpathSync(join(dirA, "movie.mkv")),
		});
	});

	test("re-resolves the roots once the TTL lapses", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-path-ttl-"));
		const dirA = join(tempDir, "a");
		const dirB = join(tempDir, "b");
		const link = join(tempDir, "root-link");
		mkdirSync(dirA);
		mkdirSync(dirB);
		writeFileSync(join(dirA, "movie.mkv"), "a");
		writeFileSync(join(dirB, "movie.mkv"), "b");
		symlinkSync(dirA, link, "dir");

		let now = 1_700_000_000_000;
		const nowSpy = spyOn(Date, "now").mockImplementation(() => now);
		try {
			expect(await resolveConfinedRealPath(join(dirA, "movie.mkv"), [link])).toEqual({
				status: "confined",
				path: realpathSync(join(dirA, "movie.mkv")),
			});

			unlinkSync(link);
			symlinkSync(dirB, link, "dir");

			now += 60_001;
			expect(await resolveConfinedRealPath(join(dirB, "movie.mkv"), [link])).toEqual({
				status: "confined",
				path: realpathSync(join(dirB, "movie.mkv")),
			});
		} finally {
			nowSpy.mockRestore();
		}
	});

	test("applies a changed roots tuple at once without waiting for the TTL", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-path-roots-change-"));
		const dirA = join(tempDir, "a");
		const dirB = join(tempDir, "b");
		mkdirSync(dirA);
		mkdirSync(dirB);
		writeFileSync(join(dirB, "movie.mkv"), "b");

		expect(await resolveConfinedRealPath(join(dirB, "movie.mkv"), [dirA])).toEqual({
			status: "escaped",
			path: realpathSync(join(dirB, "movie.mkv")),
		});
		expect(await resolveConfinedRealPath(join(dirB, "movie.mkv"), [dirB])).toEqual({
			status: "confined",
			path: realpathSync(join(dirB, "movie.mkv")),
		});
	});
});

describe("resolveConfinedRealPath root cache failures and swaps", () => {
	let tempDir = "";
	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
		tempDir = "";
	});

	test("re-resolves a root that failed to resolve instead of caching the fallback", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-path-root-fails-"));
		const realDir = join(tempDir, "real");
		const link = join(tempDir, "root-link");
		mkdirSync(realDir);
		writeFileSync(join(realDir, "movie.mkv"), "video");

		expect(await resolveConfinedRealPath(join(realDir, "movie.mkv"), [link])).toEqual({
			status: "escaped",
			path: realpathSync(join(realDir, "movie.mkv")),
		});

		symlinkSync(realDir, link, "dir");
		expect(await resolveConfinedRealPath(join(realDir, "movie.mkv"), [link])).toEqual({
			status: "confined",
			path: realpathSync(join(realDir, "movie.mkv")),
		});
	});

	test("refuses a link swapped in after the root was cached", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-path-swapped-hit-"));
		const root = join(tempDir, "root");
		const outside = join(tempDir, "outside");
		mkdirSync(root);
		mkdirSync(outside);
		writeFileSync(join(root, "movie.mkv"), "video");
		writeFileSync(join(outside, "secret.txt"), "outside");

		expect(await resolveConfinedRealPath(join(root, "movie.mkv"), [root])).toEqual({
			status: "confined",
			path: realpathSync(join(root, "movie.mkv")),
		});

		symlinkSync(join(outside, "secret.txt"), join(root, "evil.mkv"));
		expect(await resolveConfinedRealPath(join(root, "evil.mkv"), [root])).toEqual({
			status: "escaped",
			path: realpathSync(join(outside, "secret.txt")),
		});
	});

	test("answers confined or missing, never escaped, when the root vanishes within the TTL", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-path-root-vanishes-"));
		const dirA = join(tempDir, "a");
		const link = join(tempDir, "root-link");
		mkdirSync(dirA);
		writeFileSync(join(dirA, "movie.mkv"), "a");
		symlinkSync(dirA, link, "dir");

		expect(await resolveConfinedRealPath(join(dirA, "movie.mkv"), [link])).toEqual({
			status: "confined",
			path: realpathSync(join(dirA, "movie.mkv")),
		});

		unlinkSync(link);
		expect(await resolveConfinedRealPath(join(dirA, "movie.mkv"), [link])).toEqual({
			status: "confined",
			path: realpathSync(join(dirA, "movie.mkv")),
		});
		expect(await resolveConfinedRealPath(join(link, "movie.mkv"), [link])).toEqual({ status: "missing" });
	});
});

describe("resolveConfinedRealPath root cache sharing and bounds", () => {
	let tempDir = "";
	afterEach(() => {
		if (tempDir) rmSync(tempDir, { recursive: true, force: true });
		tempDir = "";
	});

	test("resolves the roots once across concurrent single-shot calls", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-path-concurrent-"));
		const root = join(tempDir, "root");
		mkdirSync(root);
		writeFileSync(join(root, "movie.mkv"), "video");

		const fsPromises = await import("node:fs/promises");
		const realpathSpy = spyOn(fsPromises, "realpath");
		try {
			const results = await Promise.all(
				Array.from({ length: 8 }, async () => await resolveConfinedRealPath(join(root, "movie.mkv"), [root])),
			);

			expect(results).toEqual(Array.from({ length: 8 }, () => ({ status: "confined", path: realpathSync(join(root, "movie.mkv")) })));
			expect(realpathSpy.mock.calls.filter(([path]) => path === root)).toHaveLength(1);
		} finally {
			realpathSpy.mockRestore();
		}
	});

	test("resolves the roots fresh when fresh roots are requested", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-path-fresh-"));
		const dirA = join(tempDir, "a");
		const dirB = join(tempDir, "b");
		const link = join(tempDir, "root-link");
		mkdirSync(dirA);
		mkdirSync(dirB);
		writeFileSync(join(dirA, "movie.mkv"), "a");
		writeFileSync(join(dirB, "movie.mkv"), "b");
		symlinkSync(dirA, link, "dir");

		expect(await resolveConfinedRealPath(join(dirA, "movie.mkv"), [link])).toEqual({
			status: "confined",
			path: realpathSync(join(dirA, "movie.mkv")),
		});

		unlinkSync(link);
		symlinkSync(dirB, link, "dir");
		expect(await resolveConfinedRealPath(join(dirB, "movie.mkv"), [link], { freshRoots: true })).toEqual({
			status: "confined",
			path: realpathSync(join(dirB, "movie.mkv")),
		});
	});

	test("evicts the oldest cached roots when the cache fills", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "rv-path-evict-"));
		const dirA = join(tempDir, "a");
		const dirB = join(tempDir, "b");
		const link = join(tempDir, "root-link");
		mkdirSync(dirA);
		mkdirSync(dirB);
		writeFileSync(join(dirA, "movie.mkv"), "a");
		writeFileSync(join(dirB, "movie.mkv"), "b");
		symlinkSync(dirA, link, "dir");

		expect(await resolveConfinedRealPath(join(dirA, "movie.mkv"), [link])).toEqual({
			status: "confined",
			path: realpathSync(join(dirA, "movie.mkv")),
		});

		for (let index = 0; index < 48; index++) {
			const otherRoot = join(tempDir, `other-${index}`);
			mkdirSync(otherRoot);
			writeFileSync(join(otherRoot, "movie.mkv"), "other");
			expect(await resolveConfinedRealPath(join(otherRoot, "movie.mkv"), [otherRoot])).toEqual({
				status: "confined",
				path: realpathSync(join(otherRoot, "movie.mkv")),
			});
		}

		unlinkSync(link);
		symlinkSync(dirB, link, "dir");
		expect(await resolveConfinedRealPath(join(dirB, "movie.mkv"), [link])).toEqual({
			status: "confined",
			path: realpathSync(join(dirB, "movie.mkv")),
		});
	});
});
