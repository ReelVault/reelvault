import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { env } from "@/config/env.config";
import { SystemSettingsCreator } from "@/config/system-settings.utils";
import { encryptSecret } from "@/utils/crypto/secret-crypto.utils";
import { DomainError } from "@/utils/errors/domain.errors";

import { checkProperty, custom } from "../../../../../tests/helpers/property.helper";
import {
	BACKUP_TARGETS_SETTING_KEY,
	parseBackupTargets,
	redactSettingValue,
	redactSettingValueForDefinition,
	sealBackupTargetSecrets,
} from "./backup-targets.validator";

const S3_JSON = JSON.stringify([
	{
		id: "offsite-s3",
		type: "s3",
		enabled: true,
		retentionCount: 5,
		endpoint: "https://s3.example.com",
		bucket: "reelvault",
		region: "eu-central-1",
		accessKeyId: "public-key",
		secretAccessKey: "super-secret-key",
		prefix: "backups/",
		pathStyle: true,
	},
]);

function failure(run: () => unknown): DomainError {
	try {
		run();
	} catch (error) {
		if (error instanceof DomainError) return error;
	}

	throw new Error("expected a DomainError");
}

function failureCode(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		if (error instanceof DomainError) return error.code;
	}

	return "no_error";
}

test("accepts a local target with its own retention count", () => {
	const targets = parseBackupTargets(
		JSON.stringify([{ id: "nas", type: "local", dir: "/mnt/backups", retentionCount: 3 }]),
		"/var/lib/reelvault/backups",
	);

	expect(targets).toEqual([{ id: "nas", type: "local", enabled: true, retentionCount: 3, dir: "/mnt/backups" }]);
});

test("rejects a local target that points at the live backups folder", () => {
	expect(
		failureCode(() =>
			parseBackupTargets(JSON.stringify([{ id: "self", type: "local", dir: "/var/lib/reelvault/backups" }]), "/var/lib/reelvault/backups"),
		),
	).toBe("backup.target_invalid");
});

test("rejects an S3 target with no secret with a stable code", () => {
	const raw = JSON.stringify([
		{ id: "offsite", type: "s3", endpoint: "https://s3.example.com", bucket: "b", region: "r", accessKeyId: "key" },
	]);

	expect(failureCode(() => parseBackupTargets(raw, "/backups"))).toBe("backup.target_invalid");
});

function s3Target(endpoint: string): string {
	return JSON.stringify([
		{
			id: "offsite",
			type: "s3",
			endpoint,
			bucket: "b",
			region: "r",
			accessKeyId: "key",
			secretAccessKey: "secret",
		},
	]);
}

test("rejects a plain-HTTP S3 endpoint on a public host, where the database copy would travel in clear text", () => {
	expect(failureCode(() => parseBackupTargets(s3Target("http://s3.example.com"), "/backups"))).toBe("backup.target_invalid");
	expect(failure(() => parseBackupTargets(s3Target("http://s3.example.com"), "/backups")).params).toEqual({
		id: "offsite",
		endpoint: "http://s3.example.com",
		reason: "plain_http_endpoint",
	});
});

test("keeps plain HTTP for an S3 endpoint that is already on the local network", () => {
	for (const endpoint of ["http://127.0.0.1:9000", "http://192.168.1.20:9000"]) {
		expect(parseBackupTargets(s3Target(endpoint), "/backups")[0]).toMatchObject({ type: "s3", endpoint: `${endpoint}/` });
	}
});

test("rejects a malformed settings document with a stable code", () => {
	expect(failureCode(() => parseBackupTargets("not-json", "/backups"))).toBe("backup.targets_invalid");
});

test("redacts S3 secrets from the generic settings view but keeps the target shape", () => {
	const redacted = redactSettingValue(BACKUP_TARGETS_SETTING_KEY, S3_JSON) as string;
	const parsed = JSON.parse(redacted) as Array<Record<string, unknown>>;

	expect(parsed[0]).toMatchObject({
		id: "offsite-s3",
		type: "s3",
		endpoint: "https://s3.example.com/",
		bucket: "reelvault",
		accessKeyId: "public-key",
		secretAccessKey: "***",
		retentionCount: 5,
	});
	expect(redacted.includes("super-secret-key")).toBe(false);
});

test("publishes an empty target list for a settings value that cannot be validated", () => {
	expect(redactSettingValue(BACKUP_TARGETS_SETTING_KEY, '{"secret":"super-secret-key"}')).toBe("[]");
});

test("leaves unrelated settings untouched", () => {
	expect(redactSettingValue("system.database.backupRetentionCount", "7")).toBe("7");
});

test("does not parse a JSON document under a setting that is not marked structured", () => {
	expect(redactSettingValue("system.announcement", '{"secret":"super-secret-key"}')).toBe('{"secret":"super-secret-key"}');
});

test("redacts a setting whose definition is marked secret", () => {
	const secretDefinition = SystemSettingsCreator("system").string("test.futureSecret", "", { redaction: "secret" });

	expect(redactSettingValueForDefinition(secretDefinition, "hunter2")).toBe("[REDACTED]");
	expect(redactSettingValueForDefinition(secretDefinition, "")).toBe("");
});

test("redacts a webhook URL's path and query in a generic settings view", () => {
	expect(redactSettingValue("notifications.webhookUrl", "https://hooks.example.com/services/T000/B000/secret?token=abc")).toBe(
		"https://hooks.example.com/[REDACTED]",
	);
	expect(redactSettingValue("notifications.webhookUrl", "")).toBe("");
});

test("redacts the webhook signing secret in a generic settings view", () => {
	expect(redactSettingValue("notifications.webhookSecretEncrypted", "whsec_s3cr3t")).toBe("[REDACTED]");
	expect(redactSettingValue("notifications.webhookSecretEncrypted", "")).toBe("");
});

const SFTP_TARGET = {
	id: "nas-sftp",
	type: "sftp",
	host: "backup.example.com",
	username: "reelvault",
	privateKeyPath: "/home/reelvault/.ssh/id_ed25519",
	remoteDir: "/backups",
};

test("accepts a well-formed SFTP target", () => {
	expect(failureCode(() => parseBackupTargets(JSON.stringify([SFTP_TARGET]), "/var/lib/reelvault/backups"))).toBe("no_error");
});

test.each([
	{ field: "username", value: "-oProxyCommand=touch /tmp/pwned" },
	{ field: "host", value: "-oProxyCommand=touch /tmp/pwned" },
	{ field: "host", value: "backup.example.com extra" },
	{ field: "remoteDir", value: "/backups\nrm /important" },
	{ field: "privateKeyPath", value: "/key\u0000" },
])("rejects an SFTP target whose $field would reach the sftp command as an option or a second line", ({ field, value }) => {
	const target = { ...SFTP_TARGET, [field]: value };

	expect(failureCode(() => parseBackupTargets(JSON.stringify([target]), "/var/lib/reelvault/backups"))).toBe("backup.target_invalid");
});

test("a sealed S3 secret is not stored in clear and still opens to the original key", () => {
	const sealed = sealBackupTargetSecrets(S3_JSON);

	expect(sealed).not.toContain("super-secret-key");
	expect(parseBackupTargets(sealed)[0]).toMatchObject({ secretAccessKey: "super-secret-key" });
	expect(parseBackupTargets(sealBackupTargetSecrets(sealed))[0]).toMatchObject({ secretAccessKey: "super-secret-key" });
});

test("rejects the redaction marker as an S3 secret instead of sealing it literally", () => {
	const redacted = JSON.stringify([
		{
			id: "offsite-s3",
			type: "s3",
			endpoint: "https://s3.example.com",
			bucket: "reelvault",
			region: "eu-central-1",
			accessKeyId: "public-key",
			secretAccessKey: "***",
		},
	]);

	expect(failureCode(() => sealBackupTargetSecrets(redacted))).toBe("backup.target_invalid");
});

test("refuses to re-seal a secret sealed under another master secret instead of destroying it", () => {
	const foreignCiphertext = encryptSecret("super-secret-key", "a-different-master-secret");
	const stored = JSON.stringify([
		{
			id: "offsite-s3",
			type: "s3",
			endpoint: "https://s3.example.com",
			bucket: "b",
			region: "r",
			accessKeyId: "k",
			secretAccessKey: foreignCiphertext,
		},
	]);

	expect(failureCode(() => sealBackupTargetSecrets(stored))).toBe("backup.target_secret_undecryptable");
	// The read path does not throw: the stored value comes back as-is so the
	// settings stay editable and the secret can be replaced.
	expect(parseBackupTargets(stored)[0]).toMatchObject({ secretAccessKey: foreignCiphertext });
});

test("a plaintext S3 secret saved by an earlier version still opens unchanged", () => {
	expect(parseBackupTargets(S3_JSON)[0]).toMatchObject({ secretAccessKey: "super-secret-key" });
});

test("any S3 secret is sealed at rest and opens back to itself", () => {
	const SECRET_CHARACTERS = "abcXYZ019!#$%&()*+-./:<=>?@[]^_{|}~ éŁπ";

	checkProperty(
		custom((random) =>
			Array.from({ length: 1 + Math.floor(random() * 4) }, (_, index) => ({
				id: `s3-${index}`,
				type: "s3",
				enabled: random() < 0.5,
				retentionCount: 1 + Math.floor(random() * 10),
				endpoint: "https://s3.example.com",
				bucket: "bucket",
				region: "eu-central-1",
				accessKeyId: "public-key",
				secretAccessKey: `${random() < 0.2 ? "v1." : ""}${Array.from(
					{ length: 8 + Math.floor(random() * 20) },
					() => SECRET_CHARACTERS[Math.floor(random() * SECRET_CHARACTERS.length)],
				).join("")}`,
				prefix: "",
				pathStyle: true,
			})),
		),
		(targets) => {
			const sealed = sealBackupTargetSecrets(JSON.stringify(targets));

			for (const item of JSON.parse(sealed) as Array<{ secretAccessKey: string }>) {
				expect(item.secretAccessKey.startsWith("v2.")).toBe(true);
			}

			const expected = targets.map((target) => target.secretAccessKey);
			expect(parseBackupTargets(sealed, "/backups").map((target) => (target.type === "s3" ? target.secretAccessKey : undefined))).toEqual(
				expected,
			);
			expect(
				parseBackupTargets(sealBackupTargetSecrets(sealed), "/backups").map((target) =>
					target.type === "s3" ? target.secretAccessKey : undefined,
				),
			).toEqual(expected);
		},
		{ runs: 100, seed: 0x53454352 },
	);
});

test("rejects a local target inside the server data directory even outside the backups subfolder", () => {
	const insideData = join(resolve(env.ROOT_DIR), "external-backups");
	const atData = resolve(env.ROOT_DIR);

	expect(
		failureCode(() => parseBackupTargets(JSON.stringify([{ id: "inside", type: "local", dir: insideData }]), "/var/lib/reelvault/backups")),
	).toBe("backup.target_invalid");
	expect(
		failureCode(() => parseBackupTargets(JSON.stringify([{ id: "at", type: "local", dir: atData }]), "/var/lib/reelvault/backups")),
	).toBe("backup.target_invalid");
});

test("rejects a local target that overlaps a library root in either direction", () => {
	const inside = JSON.stringify([{ id: "inside-lib", type: "local", dir: "/media/movies/backups" }]);
	const parentOfLib = JSON.stringify([{ id: "parent-lib", type: "local", dir: "/media" }]);

	expect(failureCode(() => parseBackupTargets(inside, "/var/lib/reelvault/backups", ["/media/movies"]))).toBe("backup.target_invalid");
	expect(failureCode(() => parseBackupTargets(parentOfLib, "/var/lib/reelvault/backups", ["/media/movies"]))).toBe("backup.target_invalid");
	expect(
		parseBackupTargets(JSON.stringify([{ id: "external", type: "local", dir: "/mnt/external-backups" }]), "/var/lib/reelvault/backups", [
			"/media/movies",
		])[0],
	).toMatchObject({ type: "local", dir: "/mnt/external-backups" });
});

test("rejects a local target that is a symlink to the data directory or a library root", () => {
	const fixture = mkdtempSync(join(tmpdir(), "rv-target-symlink-"));
	try {
		const backupsDir = join(fixture, "backups");
		const libraryRoot = join(fixture, "movies");
		mkdirSync(backupsDir);
		mkdirSync(libraryRoot);
		const toData = join(fixture, "to-data");
		const toLibrary = join(fixture, "to-library");
		const nestedViaParent = join(fixture, "parent-link", "nested");
		symlinkSync(env.ROOT_DIR, toData);
		symlinkSync(libraryRoot, toLibrary);
		symlinkSync(env.ROOT_DIR, join(fixture, "parent-link"));

		expect(failureCode(() => parseBackupTargets(JSON.stringify([{ id: "data-link", type: "local", dir: toData }]), backupsDir))).toBe(
			"backup.target_invalid",
		);
		expect(
			failureCode(() => parseBackupTargets(JSON.stringify([{ id: "lib-link", type: "local", dir: toLibrary }]), backupsDir, [libraryRoot])),
		).toBe("backup.target_invalid");
		expect(
			failureCode(() => parseBackupTargets(JSON.stringify([{ id: "nested-link", type: "local", dir: nestedViaParent }]), backupsDir)),
		).toBe("backup.target_invalid");
	} finally {
		rmSync(fixture, { recursive: true, force: true });
	}
});
