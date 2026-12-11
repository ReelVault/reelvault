import { spawn } from "node:child_process";
import { join } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { hashBackupFile } from "@/services/admin/database/backup-file-hash.utils";
import { backupManifestPath, inspectBackupManifest } from "@/services/admin/database/backup-manifest.utils";
import { timeoutSignal } from "@/utils/async/cancellation.utils";
import { constantTimeEquals } from "@/utils/crypto/crypto.utils";
import { withTempPath } from "@/utils/filesystem/file.utils";
import type { BackupReplication, SftpBackupTarget } from "./backup-targets.types";
import { BACKUP_FILE_PATTERN, backupManifestName, joinRemoteDir, selectBackupsToDelete, targetError } from "./backup-targets.utils";

const SFTP_TIMEOUT_MS = 30_000;
const LIST_WHITESPACE_REGEX = /\s+/;

type Binaries = (name: string) => string | null;

function systemBinaries(name: string): string | null {
	return Bun.which(name) ?? null;
}

/** SFTP is opt-in through the host's OpenSSH `sftp` batch client; no npm dependency is needed. */
export function sftpBinariesAvailable(which: Binaries = systemBinaries): boolean {
	return which("sftp") !== null;
}

export function assertSftpSupported(id: string, which: Binaries = systemBinaries): void {
	if (!sftpBinariesAvailable(which)) {
		throw targetError("backup.target_unsupported", "SFTP needs the sftp binary on the server", id);
	}
}

const DOUBLE_BACKSLASH = String.raw`\\`;
const ESCAPED_QUOTE = String.raw`\"`;

function quote(path: string): string {
	const escaped = path.replaceAll("\\", DOUBLE_BACKSLASH).replaceAll('"', ESCAPED_QUOTE);

	return `"${escaped}"`;
}

interface BatchResult {
	code: number | null;
	stdout: string;
	stderr: string;
}

async function runBatch(target: SftpBackupTarget, commands: readonly string[], signal: AbortSignal): Promise<BatchResult> {
	const args = [
		"-b",
		"-",
		"-o",
		"StrictHostKeyChecking=yes",
		"-o",
		`UserKnownHostsFile=${target.knownHostsPath}`,
		"-i",
		target.privateKeyPath,
		"-P",
		String(target.port),
		"--",
		`${target.username}@${target.host}`,
	];
	const child = spawn("sftp", args, { signal: timeoutSignal(SFTP_TIMEOUT_MS, signal) });
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	const result = await new Promise<BatchResult>((resolve, reject) => {
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, stdout, stderr }));
		child.stdin.end(`${commands.join("\n")}\n`);
	});
	if (result.code !== 0) {
		throw targetError("backup.target_unreachable", "SFTP batch failed", target.id, new Error(`exit ${String(result.code)}`));
	}

	return result;
}

export async function testSftp(target: SftpBackupTarget, signal: AbortSignal): Promise<void> {
	assertSftpSupported(target.id);
	await runBatch(target, [`cd ${quote(target.remoteDir)}`, "pwd"], signal);
}

export async function uploadSftp(target: SftpBackupTarget, replication: BackupReplication, signal: AbortSignal): Promise<void> {
	assertSftpSupported(target.id);
	const remote = joinRemoteDir(target.remoteDir, replication.fileName);
	const remoteManifest = joinRemoteDir(target.remoteDir, backupManifestName(replication.fileName));
	// awaits: sequential — the upload completes before the copy is downloaded and hashed
	await runBatch(
		target,
		[
			`put ${quote(replication.filePath)} ${quote(remote)}`,
			`put ${quote(backupManifestPath(replication.filePath))} ${quote(remoteManifest)}`,
			`ls -l ${quote(remote)}`,
		],
		signal,
	);

	await withTempPath(join(serverConfig.paths.backups, `.rv-sftp-${replication.fileName}`), ".tmp", async (tempPath) => {
		// awaits: sequential — the copy is downloaded, the manifest read, then the bytes hashed
		await runBatch(target, [`get ${quote(remote)} ${quote(tempPath)}`], signal);
		const inspection = await inspectBackupManifest(replication.filePath);
		const { sha256 } = await hashBackupFile(tempPath);
		if (inspection.status !== "valid" || !constantTimeEquals(sha256, replication.manifest.sha256)) {
			throw targetError("backup.target_verification_failed", "SFTP copy does not match its manifest", target.id);
		}
	});
}

export async function applySftpRetention(target: SftpBackupTarget, signal: AbortSignal): Promise<string[]> {
	assertSftpSupported(target.id);
	const listing = await runBatch(target, [`ls -1 ${quote(target.remoteDir)}`], signal);
	const entries = listing.stdout.split("\n").map((line) => line.trim().split(LIST_WHITESPACE_REGEX).at(-1) ?? "");
	const names = entries
		.filter((name) => BACKUP_FILE_PATTERN.test(name))
		.toSorted()
		.toReversed();
	const newestVerified = names.find((name) => entries.includes(backupManifestName(name))) ?? null;
	const toDelete = selectBackupsToDelete(names, target.retentionCount, newestVerified);

	for (const name of toDelete) {
		await runBatch(
			target,
			[`rm ${quote(joinRemoteDir(target.remoteDir, name))}`, `rm ${quote(joinRemoteDir(target.remoteDir, backupManifestName(name)))}`],
			signal,
		);
	}

	return toDelete;
}
