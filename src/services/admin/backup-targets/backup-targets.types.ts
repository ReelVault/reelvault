import type { BackupManifest } from "@/services/admin/backup-manifest.utils";

/** The three offsite target kinds, in the order DEC-04 introduces them. */
export type BackupTargetType = "local" | "s3" | "sftp";

interface BackupTargetBase {
	id: string;
	enabled: boolean;
	retentionCount: number;
}

export interface LocalBackupTarget extends BackupTargetBase {
	type: "local";
	dir: string;
}

export interface S3BackupTarget extends BackupTargetBase {
	type: "s3";
	endpoint: string;
	bucket: string;
	region: string;
	accessKeyId: string;
	secretAccessKey: string;
	prefix: string;
	pathStyle: boolean;
}

export interface SftpBackupTarget extends BackupTargetBase {
	type: "sftp";
	host: string;
	port: number;
	username: string;
	privateKeyPath: string;
	remoteDir: string;
	knownHostsPath: string;
}

export type BackupTarget = LocalBackupTarget | S3BackupTarget | SftpBackupTarget;

/** A target safe to send to an API client or a log: every secret is replaced. */
export type RedactedBackupTarget =
	| LocalBackupTarget
	| (Omit<S3BackupTarget, "secretAccessKey"> & { secretAccessKey: string })
	| SftpBackupTarget;

/** Process-local view of the last replication outcomes, keyed by target id. */
export interface BackupTargetStatus {
	lastSuccessAt: string | null;
	lastFailureAt: string | null;
	lastErrorCode: string | null;
	ageMs: number | null;
}

export interface BackupTargetView {
	target: RedactedBackupTarget;
	status: BackupTargetStatus;
}

/** Everything an adapter needs to copy one verified backup, plus its sidecar. */
export interface ReplicableBackup {
	fileName: string;
	filePath: string;
}

export interface BackupReplication extends ReplicableBackup {
	manifest: BackupManifest;
}

export interface TargetResult {
	id: string;
	ok: boolean;
	code: string | null;
	fileName: string | null;
}
