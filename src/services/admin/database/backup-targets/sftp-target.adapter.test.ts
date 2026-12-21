import { afterAll, afterEach, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { DomainError } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

import { copyTestBackup, createTestBackup, type TestBackup } from "../../../../../tests/helpers/backup-targets.fixture";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../../tests/helpers/module-mock.helper";
import type { SftpBackupTarget } from "./backup-targets.types";
import { applySftpRetention, assertSftpSupported, sftpBinariesAvailable, testSftp, uploadSftp } from "./sftp-target.adapter";

const requireModule = createRequire(import.meta.url);
const realHashBackupFile = (
	requireModule("@/services/admin/database/backup-file-hash.utils") as typeof import("@/services/admin/database/backup-file-hash.utils")
).hashBackupFile;
const hashedModes: number[] = [];
const hashedPaths: string[] = [];
// The hash is the last step before a downloaded copy is dropped; record the mode and path it was handed.
mockModuleWithRealExports("@/services/admin/database/backup-file-hash.utils", {
	hashBackupFile: async (path: string) => {
		hashedModes.push(statSync(path).mode & 0o777);
		hashedPaths.push(path);

		return await realHashBackupFile(path);
	},
});
afterAll(() => restoreModuleMocks());

const FAKE_SFTP_SCRIPT = [
	"#!/bin/sh",
	`printf 'CALL %s\\n' "$*" >> "$RV_FAKE_SFTP_LOG"`,
	"count=0",
	'if [ -f "$RV_FAKE_SFTP_COUNT" ]; then count=$(cat "$RV_FAKE_SFTP_COUNT"); fi',
	"count=$((count + 1))",
	`printf '%s' "$count" > "$RV_FAKE_SFTP_COUNT"`,
	'if [ -n "$RV_FAKE_SFTP_EARLY_EXIT_AFTER" ] && [ "$count" -gt "$RV_FAKE_SFTP_EARLY_EXIT_AFTER" ]; then',
	"  exit 1",
	"fi",
	"while IFS= read -r line; do",
	`  printf 'CMD %s\\n' "$line" >> "$RV_FAKE_SFTP_LOG"`,
	`  clean=$(printf '%s' "$line" | tr -d '"')`,
	"  set -- $clean",
	"  cmd=$1",
	'  case "$cmd" in',
	"    cd) ;;",
	'    pwd) echo "$PWD" ;;',
	"    ls)",
	'      if [ "$2" = "-1" ]; then',
	'        if [ -n "$RV_FAKE_SFTP_FLOOD_BYTES" ]; then yes x | head -c "$RV_FAKE_SFTP_FLOOD_BYTES"; exit 0; fi',
	'        for f in "$3"/*; do [ -e "$f" ] && basename "$f"; done',
	"      else",
	'        /bin/ls -l "$3"',
	"      fi",
	"      ;;",
	'    put) mkdir -p "$(dirname -- "$3")" && cp -- "$2" "$3" || exit 1 ;;',
	'    get) if [ -e "$3" ]; then stat -c "%a" "$3" >> "$RV_FAKE_SFTP_MODE_LOG"; fi; cp -- "$2" "$3" || exit 1; if [ -n "$RV_FAKE_SFTP_CORRUPT_GET" ]; then printf Z | dd of="$3" bs=1 seek=0 conv=notrunc status=none; fi ;;',
	'    rm) rm -f -- "$2" ;;',
	'    *) echo "unknown command: $cmd" >&2 && exit 1 ;;',
	"  esac",
	"done",
	"exit 0",
	"",
].join("\n");

interface FakeSftp {
	target: SftpBackupTarget;
	remoteDir: string;
	logPath: string;
	cleanup(): Promise<void>;
}

const activeFakes: FakeSftp[] = [];
const activeBackups: TestBackup[] = [];

afterEach(async () => {
	for (const fake of activeFakes.splice(0)) await fake.cleanup();
	for (const backup of activeBackups.splice(0)) await backup.cleanup();
});

/** Installs a stub `sftp` first on PATH; its "remote" is a plain directory the target points at. */
async function installFakeSftp(retentionCount = 7): Promise<FakeSftp> {
	const dir = await mkdtemp(join(tmpdir(), "rv-fake-sftp-"));
	const binDir = join(dir, "bin");
	const remoteDir = join(dir, "remote");
	await mkdir(binDir, { recursive: true });
	await mkdir(remoteDir, { recursive: true });
	await mkdir(serverConfig.paths.backups, { recursive: true });
	const logPath = join(dir, "calls.log");
	await writeFile(logPath, "");
	await writeFile(join(binDir, "sftp"), FAKE_SFTP_SCRIPT);
	await chmod(join(binDir, "sftp"), 0o755);

	const savedPath = Bun.env.PATH ?? "";
	Bun.env.PATH = `${binDir}:${savedPath}`;
	Bun.env.RV_FAKE_SFTP_LOG = logPath;
	Bun.env.RV_FAKE_SFTP_MODE_LOG = join(dir, "modes.log");
	await writeFile(Bun.env.RV_FAKE_SFTP_MODE_LOG, "");
	Bun.env.RV_FAKE_SFTP_COUNT = join(dir, "count");
	Bun.env.RV_FAKE_SFTP_EARLY_EXIT_AFTER = "";
	Bun.env.RV_FAKE_SFTP_FLOOD_BYTES = "";
	Bun.env.RV_FAKE_SFTP_CORRUPT_GET = "";

	const cleanup = async () => {
		Bun.env.PATH = savedPath;
		Bun.env.RV_FAKE_SFTP_LOG = "";
		Bun.env.RV_FAKE_SFTP_MODE_LOG = "";
		Bun.env.RV_FAKE_SFTP_COUNT = "";
		Bun.env.RV_FAKE_SFTP_EARLY_EXIT_AFTER = "";
		Bun.env.RV_FAKE_SFTP_FLOOD_BYTES = "";
		Bun.env.RV_FAKE_SFTP_CORRUPT_GET = "";
		await rm(dir, { recursive: true, force: true });
	};
	const target: SftpBackupTarget = {
		id: "nas",
		type: "sftp",
		enabled: true,
		retentionCount,
		host: "backup.example.com",
		port: 22,
		username: "rv",
		privateKeyPath: "/keys/id_ed25519",
		remoteDir,
		knownHostsPath: "/keys/known_hosts",
	};
	const fake: FakeSftp = { target, remoteDir, logPath, cleanup };
	activeFakes.push(fake);

	return fake;
}

/** The commands of each spawned session, in spawn order, read back from the stub's log. */
async function readCalls(logPath: string): Promise<string[][]> {
	const text = await readFile(logPath, "utf8").catch(() => "");
	const calls: string[][] = [];
	let current: string[] | null = null;
	for (const line of text.split("\n")) {
		if (line.startsWith("CALL ")) {
			current = [];
			calls.push(current);
		} else if (line.startsWith("CMD ") && current !== null) {
			current.push(line.slice(4));
		}
	}

	return calls;
}

function failureCode(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		if (error instanceof DomainError) return error.code;
	}

	return "no_error";
}

test("reports a stable unsupported code when the host has no SFTP tools", () => {
	expect(failureCode(() => assertSftpSupported("sftp-target", () => null))).toBe("backup.target_unsupported");
});

test("uses the host sftp binary when present", () => {
	expect(sftpBinariesAvailable(() => null)).toBe(false);
	expect(sftpBinariesAvailable((name) => (name === "sftp" ? "/usr/bin/sftp" : null))).toBe(true);
});

test("an sftp client exiting before its batch settles as a target failure, not a crash", async () => {
	const fake = await installFakeSftp();
	Bun.env.RV_FAKE_SFTP_EARLY_EXIT_AFTER = "0";

	await expect(testSftp(fake.target, new AbortController().signal)).rejects.toMatchObject({
		category: "internal",
		code: "backup.target_unreachable",
	});

	const calls = await readCalls(fake.logPath);
	expect(calls).toHaveLength(1);
});

test("uploads and verification share one sftp session and the remote copy matches the manifest", async () => {
	const backup = await createTestBackup();
	activeBackups.push(backup);
	const fake = await installFakeSftp();

	await uploadSftp(fake.target, backup.replication, new AbortController().signal);

	const calls = await readCalls(fake.logPath);
	expect(calls).toHaveLength(1);
	expect(calls[0]?.map((command) => command.split(" ")[0])).toEqual(["put", "put", "get"]);

	const remoteBytes = await readFile(join(fake.remoteDir, backup.replication.fileName));
	const sourceBytes = await readFile(backup.replication.filePath);
	expect(remoteBytes.equals(sourceBytes)).toBe(true);

	const parsed: unknown = JSON.parse(await readFile(join(fake.remoteDir, `${backup.replication.fileName}.manifest.json`), "utf8"));
	expect(isRecord(parsed) && parsed.sha256).toBe(backup.replication.manifest.sha256);
});

test("upload hashes the downloaded copy only, never the source backup again", async () => {
	const backup = await createTestBackup();
	activeBackups.push(backup);
	const fake = await installFakeSftp();
	const hashesBefore = hashedPaths.length;

	await uploadSftp(fake.target, backup.replication, new AbortController().signal);

	const uploadHashes = hashedPaths.slice(hashesBefore);
	// Mutation caught: inspecting the source again adds a second full read of the source backup.
	expect(uploadHashes).toHaveLength(1);
	expect(uploadHashes[0] === backup.replication.filePath).toBe(false);
	expect(uploadHashes[0]?.startsWith(join(serverConfig.paths.backups, ".rv-sftp-"))).toBe(true);
});

test("upload refuses a downloaded copy that does not match the manifest even when the source is intact", async () => {
	const backup = await createTestBackup();
	activeBackups.push(backup);
	const fake = await installFakeSftp();
	Bun.env.RV_FAKE_SFTP_CORRUPT_GET = "1";

	await expect(uploadSftp(fake.target, backup.replication, new AbortController().signal)).rejects.toMatchObject({
		category: "internal",
		code: "backup.target_verification_failed",
	});
});

test("upload refuses a source backup corrupted after its manifest", async () => {
	const backup = await createTestBackup();
	activeBackups.push(backup);
	const fake = await installFakeSftp();
	const corrupted = Buffer.from(await readFile(backup.replication.filePath));
	corrupted.writeUInt8(corrupted.readUInt8(corrupted.length - 1) ^ 0xff, corrupted.length - 1);
	await writeFile(backup.replication.filePath, corrupted);

	await expect(uploadSftp(fake.target, backup.replication, new AbortController().signal)).rejects.toMatchObject({
		category: "internal",
		code: "backup.target_verification_failed",
	});
});

test("retention deletes every past-count copy in one sftp session", async () => {
	const backup = await createTestBackup();
	activeBackups.push(backup);
	const fake = await installFakeSftp(1);
	const oldest = "reelvault_backup_2026-11-26_00-00-00-000.sqlite";
	const second = "reelvault_backup_2026-11-27_00-00-00-000.sqlite";
	const third = "reelvault_backup_2026-11-28_00-00-00-000.sqlite";
	const newest = "reelvault_backup_2026-11-29_00-00-00-000.sqlite";
	for (const name of [oldest, second, third, newest]) await copyTestBackup(backup.replication, fake.remoteDir, name);

	const deleted = await applySftpRetention(fake.target, new AbortController().signal);

	const calls = await readCalls(fake.logPath);
	const rmCalls = calls.filter((commands) => commands.some((command) => command.startsWith("rm ")));
	expect(rmCalls).toHaveLength(1);
	expect(rmCalls[0]?.filter((command) => command.startsWith("rm "))).toHaveLength(6);
	expect(deleted).toEqual([third, second, oldest]);

	const remaining = (await readdir(fake.remoteDir)).filter((name) => name.endsWith(".sqlite")).toSorted();
	expect(remaining).toEqual([newest]);
});

test("retention leaves a manifestless copy untouched instead of failing on its missing manifest", async () => {
	const backup = await createTestBackup();
	activeBackups.push(backup);
	const fake = await installFakeSftp(1);
	const oldest = "reelvault_backup_2026-11-26_00-00-00-000.sqlite";
	const unmatched = "reelvault_backup_2026-11-27_00-00-00-000.sqlite";
	const newest = "reelvault_backup_2026-11-29_00-00-00-000.sqlite";
	for (const name of [oldest, unmatched, newest]) await copyTestBackup(backup.replication, fake.remoteDir, name);
	await unlink(join(fake.remoteDir, `${unmatched}.manifest.json`));

	const deleted = await applySftpRetention(fake.target, new AbortController().signal);

	expect(deleted).toEqual([oldest]);
	const remaining = (await readdir(fake.remoteDir)).filter((name) => name.endsWith(".sqlite")).toSorted();
	expect(remaining).toEqual([unmatched, newest]);
	const calls = await readCalls(fake.logPath);
	const rmCommands = calls.flat().filter((command) => command.startsWith("rm "));
	expect(rmCommands.some((command) => command.includes(unmatched))).toBe(false);
});

test("retention refuses an over-cap sftp listing and deletes nothing", async () => {
	const backup = await createTestBackup();
	activeBackups.push(backup);
	const fake = await installFakeSftp(1);
	const oldest = "reelvault_backup_2026-11-26_00-00-00-000.sqlite";
	const newest = "reelvault_backup_2026-11-29_00-00-00-000.sqlite";
	for (const name of [oldest, newest]) await copyTestBackup(backup.replication, fake.remoteDir, name);
	Bun.env.RV_FAKE_SFTP_FLOOD_BYTES = String(5 * 1024 * 1024);

	await expect(applySftpRetention(fake.target, new AbortController().signal)).rejects.toMatchObject({
		category: "internal",
		code: "backup.target_unreachable",
	});

	const calls = await readCalls(fake.logPath);
	expect(calls).toHaveLength(1);

	const remaining = (await readdir(fake.remoteDir)).filter((name) => name.endsWith(".sqlite")).toSorted();
	expect(remaining).toEqual([oldest, newest]);
});

test("retention does not protect a corrupt newest remote copy over a verified older one", async () => {
	const backup = await createTestBackup();
	activeBackups.push(backup);
	const fake = await installFakeSftp(1);
	const oldest = "reelvault_backup_2026-11-27_00-00-00-000.sqlite";
	const middle = "reelvault_backup_2026-11-28_00-00-00-000.sqlite";
	const newest = "reelvault_backup_2026-11-29_00-00-00-000.sqlite";
	for (const name of [oldest, middle, newest]) await copyTestBackup(backup.replication, fake.remoteDir, name);

	const newestPath = join(fake.remoteDir, newest);
	const corrupted = Buffer.from(await readFile(newestPath));
	corrupted.writeUInt8(corrupted.readUInt8(corrupted.length - 1) ^ 0xff, corrupted.length - 1);
	await writeFile(newestPath, corrupted);

	const deleted = await applySftpRetention(fake.target, new AbortController().signal);

	expect(deleted).toEqual([oldest]);

	const remaining = (await readdir(fake.remoteDir)).filter((name) => name.endsWith(".sqlite")).toSorted();
	expect(remaining).toEqual([middle, newest]);
});

test("a verification download of a world-readable remote copy is owner-only before sftp writes or hashing reads it", async () => {
	const backup = await createTestBackup();
	activeBackups.push(backup);
	const fake = await installFakeSftp(1);
	const name = "reelvault_backup_2026-11-29_00-00-00-000.sqlite";
	await copyTestBackup(backup.replication, fake.remoteDir, name);
	await chmod(join(fake.remoteDir, name), 0o644);
	hashedModes.length = 0;

	// The hint is absent from the listing, so retention downloads and verifies the copy.
	await applySftpRetention(fake.target, new AbortController().signal, "reelvault_backup_2026-11-30_00-00-00-000.sqlite");

	expect(hashedModes).toEqual([0o600]);
	expect((await readFile(Bun.env.RV_FAKE_SFTP_MODE_LOG ?? "", "utf8")).trim().split("\n")).toContain("600");
});

test("retention reuses the upload's verification instead of downloading the newest copy again", async () => {
	const backup = await createTestBackup();
	activeBackups.push(backup);
	const fake = await installFakeSftp(1);
	const oldest = "reelvault_backup_2026-11-26_00-00-00-000.sqlite";
	const second = "reelvault_backup_2026-11-27_00-00-00-000.sqlite";
	const newest = "reelvault_backup_2026-11-29_00-00-00-000.sqlite";
	for (const name of [oldest, second, newest]) await copyTestBackup(backup.replication, fake.remoteDir, name);

	const deleted = await applySftpRetention(fake.target, new AbortController().signal, newest);

	expect(deleted).toEqual([second, oldest]);
	const calls = await readCalls(fake.logPath);
	// Manifest ownership reads run for every candidate; the verified database copy is not downloaded again.
	const gets = calls.flat().filter((command) => command.startsWith("get "));
	expect(gets.filter((command) => command.includes('.sqlite"'))).toEqual([]);
	expect(gets.filter((command) => command.includes(".manifest.json"))).toHaveLength(3);
});

test("retention leaves another instance's copies, legacy manifests and manifestless files untouched", async () => {
	const backup = await createTestBackup();
	activeBackups.push(backup);
	const fake = await installFakeSftp(1);
	const ownedOld = "reelvault_backup_2026-11-26_00-00-00-000.sqlite";
	const manifestless = "reelvault_backup_2026-11-27_00-00-00-000.sqlite";
	const legacy = "reelvault_backup_2026-11-28_00-00-00-000.sqlite";
	const ownedNew = "reelvault_backup_2026-11-29_00-00-00-000.sqlite";
	const foreign = "reelvault_backup_2026-11-30_00-00-00-000.sqlite";
	for (const name of [ownedOld, ownedNew, legacy, foreign]) await copyTestBackup(backup.replication, fake.remoteDir, name);
	await writeFile(join(fake.remoteDir, manifestless), await readFile(backup.replication.filePath));
	const rewrite = async (name: string, mutate: (manifest: Record<string, unknown>) => void) => {
		const manifestPath = join(fake.remoteDir, `${name}.manifest.json`);
		const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
		mutate(manifest);
		await writeFile(manifestPath, `${JSON.stringify(manifest, null, "\t")}\n`);
	};
	await rewrite(legacy, (manifest) => {
		Reflect.deleteProperty(manifest, "instanceId");
	});
	await rewrite(foreign, (manifest) => {
		manifest.instanceId = "11111111-2222-4333-8444-555555555555";
	});

	const deleted = await applySftpRetention(fake.target, new AbortController().signal);

	expect(deleted).toEqual([ownedOld]);
	const remaining = (await readdir(fake.remoteDir)).filter((name) => name.endsWith(".sqlite")).toSorted();
	expect(remaining).toEqual([manifestless, legacy, ownedNew, foreign].toSorted());
});

test("retention still verifies a remote copy newer than the hint", async () => {
	const backup = await createTestBackup();
	activeBackups.push(backup);
	const fake = await installFakeSftp(1);
	const oldest = "reelvault_backup_2026-11-26_00-00-00-000.sqlite";
	const second = "reelvault_backup_2026-11-27_00-00-00-000.sqlite";
	const newest = "reelvault_backup_2026-11-29_00-00-00-000.sqlite";
	for (const name of [oldest, second, newest]) await copyTestBackup(backup.replication, fake.remoteDir, name);

	const deleted = await applySftpRetention(fake.target, new AbortController().signal, second);

	expect(deleted).toEqual([second, oldest]);
	const calls = await readCalls(fake.logPath);
	// Mutation caught: trusting the hint unconditionally protects `second` and deletes only `oldest`.
	const gets = calls.flat().filter((command) => command.startsWith("get "));
	const databaseGets = gets.filter((command) => command.includes('.sqlite"'));
	expect(databaseGets).toHaveLength(1);
	expect(databaseGets[0]).toContain(newest);
	expect(gets.filter((command) => command.includes(".manifest.json"))).toHaveLength(3);
});
