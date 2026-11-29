import { t } from "elysia";
import { BACKUP_TARGET_TYPES } from "@/services/admin/backup-targets/backup-targets.validator";

const TargetBase = {
	id: t.String({ minLength: 1, maxLength: 64 }),
	enabled: t.Boolean(),
	retentionCount: t.Integer({ minimum: 1, maximum: 100 }),
};

const LocalTargetSchema = t.Object({ ...TargetBase, type: t.Literal("local"), dir: t.String() });

const S3TargetSchema = t.Object({
	...TargetBase,
	type: t.Literal("s3"),
	endpoint: t.String(),
	bucket: t.String(),
	region: t.String(),
	accessKeyId: t.String(),
	secretAccessKey: t.String(),
	prefix: t.String(),
	pathStyle: t.Boolean(),
});

const SftpTargetSchema = t.Object({
	...TargetBase,
	type: t.Literal("sftp"),
	host: t.String(),
	port: t.Integer({ minimum: 1, maximum: 65535 }),
	username: t.String(),
	privateKeyPath: t.String(),
	remoteDir: t.String(),
	knownHostsPath: t.String(),
});

export const BackupTargetSchema = t.Union([LocalTargetSchema, S3TargetSchema, SftpTargetSchema], {
	description: `A configured target (${BACKUP_TARGET_TYPES.join(", ")}); secretAccessKey is redacted.`,
});

export const BackupTargetStatusSchema = t.Object({
	lastSuccessAt: t.Nullable(t.String()),
	lastFailureAt: t.Nullable(t.String()),
	lastErrorCode: t.Nullable(t.String()),
	ageMs: t.Nullable(t.Integer()),
});

export const BackupTargetViewSchema = t.Object({
	target: BackupTargetSchema,
	status: BackupTargetStatusSchema,
});

export const BackupTargetListSchema = t.Array(BackupTargetViewSchema);

export const BackupTargetIdParamsSchema = t.Object({ id: t.String({ minLength: 1, maxLength: 64 }) });

export const BackupTargetResultSchema = t.Object({
	id: t.String(),
	ok: t.Boolean(),
	code: t.Nullable(t.String()),
	fileName: t.Nullable(t.String()),
});
