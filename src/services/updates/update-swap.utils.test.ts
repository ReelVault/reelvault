import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { waitFor } from "../../../tests/helpers/wait.helper";
import { readPreviousMetadata, readPreviousVersion, swapBackFromPrevious, swapIntoPlace, swapWebDirectory } from "./update-swap.utils";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) removeTreeSync(dir);
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);

	return dir;
}

/** Lays out a release-archive-style app directory with the given version baked into its files. */
function makeAppLayout(base: string, version: string): string {
	const app = join(base, "ReelVault");
	mkdirSync(join(app, "server", "src"), { recursive: true });
	mkdirSync(join(app, "web"), { recursive: true });
	mkdirSync(join(app, "bun"), { recursive: true });
	writeFileSync(join(app, "server", "package.json"), JSON.stringify({ version }));
	writeFileSync(join(app, "server", "src", "index.ts"), `// v${version}`);
	writeFileSync(join(app, "web", "index.html"), `<html>v${version}</html>`);
	writeFileSync(join(app, "bun", "bun"), `bun-${version}`);
	writeFileSync(join(app, "start.sh"), `#!/bin/sh\n# launcher v${version}`);

	return app;
}

/** An installed root with its own server and web versions, plus the settings and data an update must keep. */
function makeInstalledRoot(serverVersion: string, webVersion: string): string {
	const target = tempDir("rv-update-root-");
	const staging = tempDir("rv-update-src-");
	makeAppLayout(staging, serverVersion);
	cpSync(join(staging, "ReelVault"), target, { recursive: true });
	removeTreeSync(join(staging, "ReelVault"));
	// web/ lives in the root, not inside ReelVault/ (separate component release)
	writeFileSync(join(target, "web", "index.html"), `<html>v${webVersion}</html>`);
	writeFileSync(join(target, "settings.env"), "export APP_PORT=3030\n");
	mkdirSync(join(target, "data"), { recursive: true });
	writeFileSync(join(target, "data", "reelvault.db"), "db");

	return target;
}

function makeWebZipLayout(version: string): string {
	// The web zip root IS the new web/ — index.html at its root.
	const dir = tempDir("rv-update-webzip-");
	writeFileSync(join(dir, "index.html"), `<html>web v${version}</html>`);
	writeFileSync(join(dir, "version.json"), JSON.stringify({ version }));

	return dir;
}

/** Waits until every tree discarded by a swap has been removed asynchronously. */
async function expectDiscardEmpty(root: string): Promise<void> {
	const discard = join(root, ".update-discard");
	await waitFor(() => !existsSync(discard) || readdirSync(discard).length === 0, 2500);
}

describe("server component swap", () => {
	test("update moves the old server set aside, keeps web and data", () => {
		const root = makeInstalledRoot("1.0.0", "0.1.0");
		const staged = tempDir("rv-update-staged-");
		makeAppLayout(staged, "1.1.0");

		swapIntoPlace(root, join(staged, "ReelVault"), "server", "1.0.0");

		// New server version is live
		expect(readFileSync(join(root, "server", "src", "index.ts"), "utf8")).toContain("1.1.0");
		// Web was NOT touched (separate component)
		expect(readFileSync(join(root, "web", "index.html"), "utf8")).toContain("v0.1.0");
		// Old server set is preserved under .previous with its own marker
		expect(JSON.parse(readFileSync(join(root, ".previous", "server", "package.json"), "utf8")).version).toBe("1.0.0");
		expect(readPreviousVersion(root, "server")).toBe("1.0.0");
		expect(existsSync(join(root, ".previous", "web"))).toBe(false);
		// Unrelated files survive
		expect(readFileSync(join(root, "settings.env"), "utf8")).toContain("APP_PORT");
		expect(existsSync(join(root, "data", "reelvault.db"))).toBe(true);
	});

	test("server rollback restores the server set and clears only its marker", () => {
		const root = makeInstalledRoot("1.0.0", "0.1.0");
		const staged = tempDir("rv-update-staged-");
		makeAppLayout(staged, "1.1.0");
		swapIntoPlace(root, join(staged, "ReelVault"), "server", "1.0.0");

		const restored = swapBackFromPrevious(root, "server");

		expect(restored).toBe("1.0.0");
		expect(readFileSync(join(root, "server", "src", "index.ts"), "utf8")).toContain("1.0.0");
		expect(existsSync(join(root, ".previous"))).toBe(false);
		// The displaced 1.1.0 set went to the discard area under a unique name and is deleted
		// asynchronously, so its scratch name is not part of the outcome.
	});

	test("a rename that fails while the live set is moved aside restores the files already moved", () => {
		const root = makeInstalledRoot("1.0.0", "0.1.0");
		const staged = tempDir("rv-update-staged-");
		makeAppLayout(staged, "1.1.0");
		const failure = new Error("EBUSY: resource busy or locked");
		const rename = (oldPath: string, newPath: string) => {
			if (oldPath === join(root, "bun")) throw failure;
			renameSync(oldPath, newPath);
		};

		let thrown: unknown;
		try {
			swapIntoPlace(root, join(staged, "ReelVault"), "server", "1.0.0", { rename });
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBe(failure);
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe("1.0.0");
		expect(readFileSync(join(root, "bun", "bun"), "utf8")).toBe("bun-1.0.0");
		expect(existsSync(join(root, ".previous", "server"))).toBe(false);
	});

	test("a failure while the staged server moves in discards the partly moved release and restores the previous set", async () => {
		const root = makeInstalledRoot("1.0.0", "0.1.0");
		const staged = tempDir("rv-update-staged-");
		const app = makeAppLayout(staged, "1.1.0");
		const failure = new Error("EIO: input/output error");
		const rename = (oldPath: string, newPath: string) => {
			if (oldPath === join(app, "bun")) throw failure;
			renameSync(oldPath, newPath);
		};

		let thrown: unknown;
		try {
			swapIntoPlace(root, app, "server", "1.0.0", { rename });
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBe(failure);
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe("1.0.0");
		expect(readFileSync(join(root, "bun", "bun"), "utf8")).toBe("bun-1.0.0");
		expect(existsSync(join(root, ".previous", "server"))).toBe(false);
		await expectDiscardEmpty(root);
	});

	test("a staged release that moved nothing in fails instead of reporting a successful swap", () => {
		const root = makeInstalledRoot("1.0.0", "0.1.0");
		const emptyStaged = tempDir("rv-update-empty-");

		expect(() => swapIntoPlace(root, emptyStaged, "server", "1.0.0")).toThrow(
			expect.objectContaining({ category: "validation", code: "update.unexpected_layout" }),
		);

		// The live set is back and no rollback point is left describing it.
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe("1.0.0");
		expect(readFileSync(join(root, "bun", "bun"), "utf8")).toBe("bun-1.0.0");
		expect(existsSync(join(root, ".previous", "server"))).toBe(false);
		expect(existsSync(join(root, ".previous", "SERVER_VERSION"))).toBe(false);
		expect(existsSync(join(root, ".previous", "SERVER_SWAP"))).toBe(false);
	});

	test("a server archive without bin/ keeps the installed bin/", () => {
		const root = makeInstalledRoot("1.0.0", "0.1.0");
		mkdirSync(join(root, "bin"), { recursive: true });
		writeFileSync(join(root, "bin", "ffmpeg"), "ffmpeg-binary");
		const staged = tempDir("rv-update-staged-");
		makeAppLayout(staged, "1.1.0");

		swapIntoPlace(root, join(staged, "ReelVault"), "server", "1.0.0");

		expect(readFileSync(join(root, "bin", "ffmpeg"), "utf8")).toBe("ffmpeg-binary");
		expect(existsSync(join(root, ".previous", "bin"))).toBe(false);
	});

	test("records contract, schema and linked backup metadata beside the version marker", () => {
		const root = makeInstalledRoot("1.4.0", "0.1.0");
		const staged = tempDir("rv-update-staged-");
		makeAppLayout(staged, "1.5.0");

		swapIntoPlace(root, join(staged, "ReelVault"), "server", "1.4.0", {
			metadata: {
				schemaVersion: "20261202042643_1.4.0_release",
				backupFileName: "reelvault_backup_pre.sqlite",
			},
		});

		expect(readPreviousMetadata(root, "server")).toEqual({
			version: "1.4.0",
			apiContractVersion: "1.4.0",
			schemaVersion: "20261202042643_1.4.0_release",
			backupFileName: "reelvault_backup_pre.sqlite",
		});
		expect(existsSync(join(root, ".previous", "SERVER_SWAP"))).toBe(false);
	});
});

describe("server component swap rollback slot safety", () => {
	test("a stale earlier rollback point is discarded before markers, so a failed swap keeps the live set", async () => {
		const root = makeInstalledRoot("2.0.0", "0.1.0");
		mkdirSync(join(root, ".previous", "server"), { recursive: true });
		writeFileSync(join(root, ".previous", "server", "package.json"), JSON.stringify({ version: "1.9.0" }));
		writeFileSync(join(root, ".previous", "SERVER_VERSION"), "1.9.0");
		const staged = tempDir("rv-update-staged-");
		makeAppLayout(staged, "2.1.0");
		const failure = new Error("EIO: interrupted before first move");
		const rename = (oldPath: string, newPath: string) => {
			if (oldPath === join(root, "server")) throw failure;
			renameSync(oldPath, newPath);
		};

		let thrown: unknown;
		try {
			swapIntoPlace(root, join(staged, "ReelVault"), "server", "2.0.0", { rename });
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBe(failure);
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe("2.0.0");
		expect(existsSync(join(root, ".previous", "server"))).toBe(false);
		expect(existsSync(join(root, ".previous", "SERVER_SWAP"))).toBe(false);
		expect(existsSync(join(root, ".previous", "SERVER_VERSION"))).toBe(false);
		await expectDiscardEmpty(root);
	});

	test("a failed restore while the live set moved aside keeps the markers for the next attempt", () => {
		const root = makeInstalledRoot("1.0.0", "0.1.0");
		const staged = tempDir("rv-update-staged-");
		const app = makeAppLayout(staged, "1.1.0");
		const previous = join(root, ".previous");
		const failure = new Error("EIO: restore failed");
		const rename = (oldPath: string, newPath: string) => {
			// The live set's first tree moved aside, the next one fails, and putting the first one back fails too.
			if (oldPath === join(root, "bun") || oldPath.startsWith(`${previous}/`)) throw failure;
			renameSync(oldPath, newPath);
		};

		let thrown: unknown;
		try {
			swapIntoPlace(root, app, "server", "1.0.0", { rename });
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(AggregateError);
		// The marker set is the only record of the rollback point while a tree is still displaced.
		expect(existsSync(join(previous, "SERVER_VERSION"))).toBe(true);
		expect(existsSync(join(previous, "SERVER_META.json"))).toBe(true);
		expect(existsSync(join(previous, "SERVER_SWAP"))).toBe(true);
		// The tree that had already moved aside is still in the rollback slot, not deleted.
		expect(existsSync(join(previous, "server"))).toBe(true);
	});

	test("a failed restore after the release partly moved in keeps the markers for the next attempt", () => {
		const root = makeInstalledRoot("1.0.0", "0.1.0");
		const staged = tempDir("rv-update-staged-");
		const app = makeAppLayout(staged, "1.1.0");
		const previous = join(root, ".previous");
		const failure = new Error("EIO: restore failed");
		const rename = (oldPath: string, newPath: string) => {
			// The first release tree moved in, the next one fails, and putting the previous set back fails too.
			if (oldPath === join(app, "bun") || oldPath.startsWith(`${previous}/`)) throw failure;
			renameSync(oldPath, newPath);
		};

		let thrown: unknown;
		try {
			swapIntoPlace(root, app, "server", "1.0.0", { rename });
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(AggregateError);
		expect(existsSync(join(previous, "SERVER_VERSION"))).toBe(true);
		expect(existsSync(join(previous, "SERVER_META.json"))).toBe(true);
		expect(existsSync(join(previous, "SERVER_SWAP"))).toBe(true);
		expect(JSON.parse(readFileSync(join(previous, "server", "package.json"), "utf8")).version).toBe("1.0.0");
	});
});

describe("server component rollback guards", () => {
	test("server rollback after an update from an archive without bin/ keeps the bundled ffmpeg", async () => {
		const root = makeInstalledRoot("1.0.0", "0.1.0");
		mkdirSync(join(root, "bin"), { recursive: true });
		writeFileSync(join(root, "bin", "ffmpeg"), "ffmpeg-binary");
		writeFileSync(join(root, "bin", "ffprobe"), "ffprobe-binary");
		const staged = tempDir("rv-update-staged-");
		makeAppLayout(staged, "1.1.0");
		swapIntoPlace(root, join(staged, "ReelVault"), "server", "1.0.0");

		const restored = swapBackFromPrevious(root, "server");

		expect(restored).toBe("1.0.0");
		expect(readFileSync(join(root, "server", "src", "index.ts"), "utf8")).toContain("1.0.0");
		expect(readFileSync(join(root, "bin", "ffmpeg"), "utf8")).toBe("ffmpeg-binary");
		expect(readFileSync(join(root, "bin", "ffprobe"), "utf8")).toBe("ffprobe-binary");
		await expectDiscardEmpty(root);
	});

	test("a rollback marker without any backed-up tree refuses and leaves the live server untouched", () => {
		const root = makeInstalledRoot("1.0.0", "0.1.0");
		mkdirSync(join(root, ".previous"), { recursive: true });
		writeFileSync(join(root, ".previous", "SERVER_VERSION"), "1.0.0");

		expect(() => swapBackFromPrevious(root, "server")).toThrow(
			expect.objectContaining({ category: "validation", code: "update.no_previous_version" }),
		);
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe("1.0.0");
		expect(readFileSync(join(root, "start.sh"), "utf8")).toContain("v1.0.0");
	});

	test("a rollback whose displaced tree cannot be set aside keeps the live tree and the rollback point", () => {
		const root = makeInstalledRoot("1.0.0", "0.1.0");
		const staged = tempDir("rv-update-staged-");
		makeAppLayout(staged, "1.1.0");
		swapIntoPlace(root, join(staged, "ReelVault"), "server", "1.0.0");
		const failure = new Error("EACCES: cannot set aside");
		const rename = (oldPath: string, newPath: string) => {
			if (oldPath === join(root, "server")) throw failure;
			renameSync(oldPath, newPath);
		};

		expect(() => swapBackFromPrevious(root, "server", rename)).toThrow(failure);

		expect(readFileSync(join(root, "server", "src", "index.ts"), "utf8")).toContain("1.1.0");
		expect(existsSync(join(root, ".previous", "server"))).toBe(true);
		expect(readPreviousVersion(root, "server")).toBe("1.0.0");
	});

	test("a rollback whose restore rename fails puts the displaced live tree back and keeps the rollback point", () => {
		const root = makeInstalledRoot("1.0.0", "0.1.0");
		const staged = tempDir("rv-update-staged-");
		makeAppLayout(staged, "1.1.0");
		swapIntoPlace(root, join(staged, "ReelVault"), "server", "1.0.0");
		const previous = join(root, ".previous");
		const failure = new Error("EACCES: cannot restore");
		const rename = (oldPath: string, newPath: string) => {
			if (oldPath.startsWith(`${previous}/`)) throw failure;
			renameSync(oldPath, newPath);
		};

		expect(() => swapBackFromPrevious(root, "server", rename)).toThrow(failure);

		// The running release is still live, and the rollback point is untouched for a retry.
		expect(readFileSync(join(root, "server", "src", "index.ts"), "utf8")).toContain("1.1.0");
		expect(existsSync(join(previous, "server"))).toBe(true);
		expect(readPreviousVersion(root, "server")).toBe("1.0.0");

		expect(swapBackFromPrevious(root, "server")).toBe("1.0.0");
		expect(readFileSync(join(root, "server", "src", "index.ts"), "utf8")).toContain("1.0.0");
	});
});

describe("server component swap: marker failure", () => {
	test("a marker that cannot be written leaves the live server set and the staged release untouched", () => {
		const root = makeInstalledRoot("1.0.0", "0.1.0");
		const staged = tempDir("rv-update-staged-");
		const app = makeAppLayout(staged, "1.1.0");
		// The marker path is a directory, so recording the replaced version into it fails.
		mkdirSync(join(root, ".previous", "SERVER_VERSION"), { recursive: true });

		let thrown: unknown;
		try {
			swapIntoPlace(root, app, "server", "1.0.0");
		} catch (error) {
			thrown = error;
		}

		// Removing the unwritten marker fails on the directory too; the original marker
		// failure survives as the cause instead of being replaced by the cleanup failure.
		expect(thrown).toBeInstanceOf(AggregateError);
		if (!(thrown instanceof AggregateError)) throw new Error("expected the marker failure to be kept as the cause");
		expect(thrown.cause).toBeInstanceOf(Error);
		if (!(thrown.cause instanceof Error)) throw new Error("expected the marker failure to be kept as the cause");
		expect(thrown.cause.message).toContain("EISDIR");
		expect(JSON.parse(readFileSync(join(root, "server", "package.json"), "utf8")).version).toBe("1.0.0");
		expect(readFileSync(join(root, "bun", "bun"), "utf8")).toBe("bun-1.0.0");
		expect(readFileSync(join(root, "start.sh"), "utf8")).toContain("v1.0.0");
		expect(readFileSync(join(app, "server", "src", "index.ts"), "utf8")).toContain("1.1.0");
	});
});

describe("web component swap", () => {
	test("the extracted zip root becomes web/ without touching the server", () => {
		const root = makeInstalledRoot("1.0.0", "0.1.0");
		const serverIndexBefore = readFileSync(join(root, "server", "src", "index.ts"), "utf8");
		const extracted = makeWebZipLayout("0.2.0");

		swapWebDirectory(root, extracted, "0.1.0");

		expect(readFileSync(join(root, "web", "index.html"), "utf8")).toContain("web v0.2.0");
		expect(JSON.parse(readFileSync(join(root, "web", "version.json"), "utf8")).version).toBe("0.2.0");
		expect(readFileSync(join(root, "server", "src", "index.ts"), "utf8")).toBe(serverIndexBefore);
		expect(readPreviousVersion(root, "web")).toBe("0.1.0");
		expect(existsSync(join(root, ".previous", "web"))).toBe(true);
	});

	test("web rollback restores the old dist and clears its marker", () => {
		const root = makeInstalledRoot("1.0.0", "0.1.0");
		swapWebDirectory(root, makeWebZipLayout("0.2.0"), "0.1.0");

		const restored = swapBackFromPrevious(root, "web");

		expect(restored).toBe("0.1.0");
		expect(readFileSync(join(root, "web", "index.html"), "utf8")).toContain("v0.1.0");
		expect(existsSync(join(root, ".previous"))).toBe(false);
	});

	test("a second web rollback in the same process restores the previous web version again", async () => {
		const root = makeInstalledRoot("1.0.0", "0.1.0");
		swapWebDirectory(root, makeWebZipLayout("0.2.0"), "0.1.0");
		expect(swapBackFromPrevious(root, "web")).toBe("0.1.0");
		expect(readFileSync(join(root, "web", "index.html"), "utf8")).toContain("v0.1.0");

		swapWebDirectory(root, makeWebZipLayout("0.3.0"), "0.1.0");
		expect(swapBackFromPrevious(root, "web")).toBe("0.1.0");
		expect(readFileSync(join(root, "web", "index.html"), "utf8")).toContain("v0.1.0");
		await expectDiscardEmpty(root);
	});

	test("a marker that cannot be written leaves the live web dist and the extracted dist untouched", () => {
		const root = makeInstalledRoot("1.0.0", "0.1.0");
		const extracted = makeWebZipLayout("0.2.0");
		// The marker path is a directory, so recording the replaced version into it fails.
		mkdirSync(join(root, ".previous", "WEB_VERSION"), { recursive: true });

		let thrown: unknown;
		try {
			swapWebDirectory(root, extracted, "0.1.0");
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(AggregateError);
		if (!(thrown instanceof AggregateError)) throw new Error("expected the marker failure to be kept as the cause");
		expect(thrown.cause).toBeInstanceOf(Error);
		if (!(thrown.cause instanceof Error)) throw new Error("expected the marker failure to be kept as the cause");
		expect(thrown.cause.message).toContain("EISDIR");
		expect(readFileSync(join(root, "web", "index.html"), "utf8")).toContain("v0.1.0");
		expect(readFileSync(join(extracted, "index.html"), "utf8")).toContain("web v0.2.0");
	});

	test("readPreviousVersion throws when no backup exists", () => {
		const root = makeInstalledRoot("1.0.0", "0.1.0");

		expect(() => readPreviousVersion(root, "web")).toThrow(
			expect.objectContaining({ category: "validation", code: "update.no_previous_version" }),
		);
	});
});

describe("repeated updates", () => {
	test("a second server update discards the superseded rollback snapshot and removes it after the swap", async () => {
		const ownRoot = makeInstalledRoot("1.0.0", "0.1.0");
		const first = tempDir("rv-update-first-");
		makeAppLayout(first, "1.1.0");
		swapIntoPlace(ownRoot, join(first, "ReelVault"), "server", "1.0.0");

		const second = tempDir("rv-update-second-");
		makeAppLayout(second, "1.2.0");

		swapIntoPlace(ownRoot, join(second, "ReelVault"), "server", "1.1.0");
		expect(readFileSync(join(ownRoot, "server", "src", "index.ts"), "utf8")).toContain("1.2.0");
		expect(readPreviousVersion(ownRoot, "server")).toBe("1.1.0");
		expect(JSON.parse(readFileSync(join(ownRoot, ".previous", "server", "package.json"), "utf8")).version).toBe("1.1.0");
		await expectDiscardEmpty(ownRoot);
	});

	test("a second web update discards the superseded rollback snapshot and removes it after the swap", async () => {
		const ownRoot = makeInstalledRoot("1.0.0", "0.1.0");
		swapWebDirectory(ownRoot, makeWebZipLayout("0.2.0"), "0.1.0");

		swapWebDirectory(ownRoot, makeWebZipLayout("0.3.0"), "0.2.0");
		expect(readFileSync(join(ownRoot, "web", "index.html"), "utf8")).toContain("web v0.3.0");
		expect(readPreviousVersion(ownRoot, "web")).toBe("0.2.0");
		expect(readFileSync(join(ownRoot, ".previous", "web", "index.html"), "utf8")).toContain("web v0.2.0");
		await expectDiscardEmpty(ownRoot);
	});
});
