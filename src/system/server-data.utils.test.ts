import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { systemSettingsService } from "@/services/admin/settings/system-settings.service";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { useTestDatabase } from "../../tests/helpers/test-database.helper";
import { cleanupStartupDirectories, measureDirectory, prepareRuntimeDirectories } from "./server-data.utils";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "reelvault-server-data-"));
	temporaryDirectories.push(directory);

	return directory;
}

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) removeTreeSync(directory);
	systemSettingsStore.clearRuntimeValues();
});

test("cleanupStartupDirectories removes contents of target directories", async () => {
	const base = makeTemporaryDirectory();
	const testTranscodes = join(base, "transcodes");
	const testTmp = join(base, ".tmp");

	mkdirSync(join(testTranscodes, "session-123"), { recursive: true });
	writeFileSync(join(testTranscodes, "session-123", "segment001.ts"), "dummy content");
	writeFileSync(join(testTranscodes, "master.m3u8"), "dummy playlist");

	mkdirSync(testTmp, { recursive: true });
	writeFileSync(join(testTmp, "temp-image.bin"), "temp image");

	expect(existsSync(join(testTranscodes, "master.m3u8"))).toBe(true);
	expect(existsSync(join(testTmp, "temp-image.bin"))).toBe(true);

	await cleanupStartupDirectories({ targets: [testTranscodes, testTmp] });

	expect(existsSync(testTranscodes)).toBe(true);
	expect(existsSync(testTmp)).toBe(true);
	expect(readdirSync(testTranscodes).length).toBe(0);
	expect(readdirSync(testTmp).length).toBe(0);
});

test("periodic cleanup keeps scratch files while removing old sessions", async () => {
	const base = makeTemporaryDirectory();
	const testTranscodes = join(base, "transcodes");
	const trickplayScratch = join(testTranscodes, ".tmp", "trickplay_media-1_uuid");
	mkdirSync(trickplayScratch, { recursive: true });
	writeFileSync(join(trickplayScratch, "sprite_0.webp"), "sprite bytes");
	mkdirSync(join(testTranscodes, "session-123"), { recursive: true });
	writeFileSync(join(testTranscodes, "session-123", "segment001.ts"), "stale segment");

	await cleanupStartupDirectories({ targets: [testTranscodes] });

	expect(existsSync(join(trickplayScratch, "sprite_0.webp"))).toBe(true);
	expect(existsSync(join(testTranscodes, "session-123"))).toBe(false);
});

test("boot cleanup removes scratch files left by a crashed worker", async () => {
	const base = makeTemporaryDirectory();
	const testTranscodes = join(base, "transcodes");
	const trickplayScratch = join(testTranscodes, ".tmp", "trickplay_media-1_uuid");
	mkdirSync(trickplayScratch, { recursive: true });
	writeFileSync(join(trickplayScratch, "sprite_0.webp"), "sprite bytes");

	await cleanupStartupDirectories({ targets: [testTranscodes], includeTempDirectories: true });

	expect(existsSync(join(trickplayScratch, "sprite_0.webp"))).toBe(false);
});

describe("prepareRuntimeDirectories", () => {
	const db = useTestDatabase();

	test("prepares and cleans the stored transcode and backup folders after the settings load", async () => {
		const base = makeTemporaryDirectory();
		const configuredTranscodes = join(base, "configured-transcodes");
		const configuredBackups = join(base, "configured-backups");
		const defaultTranscodes = serverConfig.paths.transcodes;
		mkdirSync(join(configuredTranscodes, "session-1"), { recursive: true });
		writeFileSync(join(configuredTranscodes, "session-1", "segment001.ts"), "stale segment");
		mkdirSync(defaultTranscodes, { recursive: true });
		writeFileSync(join(defaultTranscodes, "keep.txt"), "the default folder is not the effective one");

		const now = new Date();
		await db
			.client()
			.insert(schema.systemSettings)
			.values([
				{ key: "paths.transcodes", value: configuredTranscodes, createdAt: now, updatedAt: now },
				{ key: "paths.backups", value: configuredBackups, createdAt: now, updatedAt: now },
			]);
		// This is the boot step under test: settings load first, then the directories follow.
		await systemSettingsService.init();
		expect(serverConfig.paths.transcodes).toBe(configuredTranscodes);

		await prepareRuntimeDirectories();

		expect(existsSync(join(configuredTranscodes, "session-1"))).toBe(false);
		expect(readdirSync(configuredTranscodes)).toEqual([]);
		expect(existsSync(configuredBackups)).toBe(true);
		// The backups folder holds full database copies: owner-only from boot, not after the first backup.
		expect(statSync(configuredBackups).mode & 0o777).toBe(0o700);
		expect(existsSync(join(defaultTranscodes, "keep.txt"))).toBe(true);
		removeTreeSync(defaultTranscodes);
	});
});

test("measureDirectory sums file sizes recursively", async () => {
	const base = makeTemporaryDirectory();
	mkdirSync(join(base, "nested"), { recursive: true });
	writeFileSync(join(base, "a.bin"), "12345"); // 5 bytes
	writeFileSync(join(base, "nested", "b.bin"), "1234567890"); // 10 bytes
	// empty subdirectory — no files, must not break the walk
	mkdirSync(join(base, "empty"), { recursive: true });

	const result = await measureDirectory(base);

	expect(result.files).toBe(2);
	expect(result.bytes).toBe(15);
});

test("measureDirectory returns zeros for a missing directory", async () => {
	const result = await measureDirectory(join(makeTemporaryDirectory(), "missing"));

	expect(result).toEqual({ bytes: 0, files: 0 });
});
