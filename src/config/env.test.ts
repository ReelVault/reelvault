import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeEnvIssues, writeSecretsFile } from "./env.config";

test("describeEnvIssues lists one line per invalid variable with a fix hint", () => {
	const message = describeEnvIssues([
		{ path: "/APP_PORT", message: "Expected integer" },
		{ path: "", message: "Something general" },
	]);

	expect(message).toContain("  - APP_PORT: Expected integer");
	expect(message).toContain("  - (root): Something general");
	expect(message).toContain(".env");
});

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

function tempSecretsPath(): string {
	const dir = mkdtempSync(join(tmpdir(), "rv-secrets-"));
	tempDirs.push(dir);

	return join(dir, "secrets.env");
}

test("writeSecretsFile replaces a loosely-permissioned file with owner-only permissions and no temp residue", () => {
	const path = tempSecretsPath();
	writeFileSync(path, "SETUP_TOKEN=old-setup-token\nBETTER_AUTH_SECRET=old-auth-secret\n", { mode: 0o644 });
	chmodSync(path, 0o644);

	writeSecretsFile(path, { SETUP_TOKEN: "setup-token-value", BETTER_AUTH_SECRET: "auth-secret-value" });

	expect(readFileSync(path, "utf8")).toBe("SETUP_TOKEN=setup-token-value\nBETTER_AUTH_SECRET=auth-secret-value\n");
	expect(statSync(path).mode & 0o777).toBe(0o600);
	expect(readdirSync(join(path, ".."))).toEqual(["secrets.env"]);
});

test("writeSecretsFile keeps the previous secrets untouched and cleans the temp file when the write fails", () => {
	const path = tempSecretsPath();
	writeFileSync(path, "SETUP_TOKEN=old-setup-token\nBETTER_AUTH_SECRET=old-auth-secret\n", { mode: 0o600 });
	// A directory at the temp path makes the temp write fail before any rename.
	mkdirSync(`${path}.tmp`);

	let caught: unknown;
	try {
		writeSecretsFile(path, { SETUP_TOKEN: "setup-token-value", BETTER_AUTH_SECRET: "auth-secret-value" });
	} catch (error) {
		caught = error;
	}

	expect(caught).toBeInstanceOf(Error);
	expect(readFileSync(path, "utf8")).toBe("SETUP_TOKEN=old-setup-token\nBETTER_AUTH_SECRET=old-auth-secret\n");
	expect(readdirSync(join(path, ".."))).toEqual(["secrets.env"]);
});
