/**
 * Offline password recovery: `bun run admin:reset-password <email> [--password <value>] [--disable-2fa]`.
 *
 * ReelVault has no mail transport, so a locked-out administrator resets the password here, on the
 * machine that holds the data directory. Without a password argument a piped stdin line is used,
 * an interactive terminal prompts for it without echo, and otherwise a random one is generated and printed
 * once. `--password` is still accepted with a warning because process arguments leak to `ps` and
 * shell history. `--disable-2fa` also removes the TOTP secret and backup codes (lost authenticator).
 * All sessions of the user are revoked; restart a running server to drop its short session cache.
 */
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { migrateWithBackup } from "@/services/admin/database/migration-safety.service";
import { passwordRecoveryService } from "@/services/auth/password/password-recovery.service";

function readOption(args: string[], name: string): string | undefined {
	const index = args.indexOf(name);

	return index === -1 ? undefined : args[index + 1];
}

const NEWLINE_PATTERN = /\r?\n/;

type HiddenKeyResult = { done: true; value: string | undefined; error: Error | undefined } | { done: false; value: string };

function applyHiddenKey(char: string, value: string): HiddenKeyResult {
	if (char === "\u0003") return { done: true, value: undefined, error: new Error("Password input cancelled") };
	if (char === "\r" || char === "\n" || char === "\u0004") {
		return { done: true, value: value.length > 0 ? value : undefined, error: undefined };
	}
	if (char === "\u007f" || char === "\b") return { done: false, value: value.slice(0, -1) };

	return { done: false, value: char >= " " ? `${value}${char}` : value };
}

async function promptHiddenPassword(): Promise<string | undefined> {
	const input = process.stdin;
	const output = process.stderr;
	if (typeof input.setRawMode !== "function") {
		const prompt = createInterface({ input, output });
		try {
			const answer = await prompt.question("New password (leave empty to generate one): ");

			return answer.length > 0 ? answer : undefined;
		} finally {
			prompt.close();
		}
	}

	output.write("New password (leave empty to generate one): ");
	input.setRawMode(true);
	input.resume();
	input.setEncoding("utf8");
	return await new Promise<string | undefined>((resolve, reject) => {
		let value = "";
		let onData: ((chunk: string) => void) | null = null;
		const cleanup = () => {
			if (onData) input.off("data", onData);
			input.setRawMode(false);
			input.pause();
			output.write("\n");
		};
		const finish = (result: string | undefined, error?: unknown) => {
			cleanup();
			if (error) reject(error);
			else resolve(result);
		};
		onData = (chunk: string) => {
			for (const char of chunk) {
				const next = applyHiddenKey(char, value);
				if (next.done) {
					finish(next.value, next.error);
					return;
				}
				value = next.value;
			}
		};
		input.on("data", onData);
	});
}

async function readPasswordFromInput(): Promise<string | undefined> {
	if (process.stdin.isTTY) return await promptHiddenPassword();
	const text = await Bun.stdin.text();
	const line = text.split(NEWLINE_PATTERN, 1)[0] ?? "";

	return line.length > 0 ? line : undefined;
}

const args = process.argv.slice(2);
const providedPassword = readOption(args, "--password");
const email = args.find((arg) => !arg.startsWith("--") && arg !== providedPassword);
if (!email) {
	console.error("Usage: bun run admin:reset-password <email> [--disable-2fa]");
	process.exit(1);
}
if (providedPassword !== undefined) {
	console.error("Warning: --password is visible in process listings and shell history; pipe the password on stdin instead.");
}

let inputPassword: string | undefined;
try {
	inputPassword = providedPassword ?? (await readPasswordFromInput());
} catch (error) {
	console.error(`Password input failed: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
}
const newPassword = inputPassword ?? randomBytes(12).toString("base64url");

try {
	await migrateWithBackup();
	const { email: resolvedEmail } = await passwordRecoveryService.resetPassword(
		{
			email,
			newPassword,
			disableTwoFactor: args.includes("--disable-2fa"),
		},
		{ requestId: "cli-reset-password" },
	);
	console.log(`Password reset for ${resolvedEmail}. All sessions were revoked.`);
	if (!inputPassword) console.log(`New password (shown once): ${newPassword}`);
	databaseFactory.shutdown();
} catch (error) {
	console.error(`Password reset failed: ${error instanceof Error ? error.message : String(error)}`);
	process.exit(1);
}
