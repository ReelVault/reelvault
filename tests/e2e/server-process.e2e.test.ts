import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { freePort, waitForHttp } from "../helpers/live-server.helper";

/**
 * The whole server as one process: boot from the real entry, serve the
 * liveness probe, then stop on SIGTERM. Shutdown ordering, the database close
 * and the instance-lock release only exist here, not in the in-process app.
 */

const REPO_ROOT = join(import.meta.dir, "..", "..");
const BOOT_TIMEOUT_MS = 60_000;
const SHUTDOWN_TIMEOUT_MS = 30_000;
/** What the public liveness probe answers: uptime is withheld from anonymous callers. */
const LIVENESS_BODY = { status: "ok", uptime: 0 };
const roots: string[] = [];

afterAll(() => {
	for (const dir of roots.splice(0)) removeTreeSync(dir);
});

interface ServerProcessOutcome {
	health: unknown;
	exitCode: number | "timeout";
	log: string;
	instanceLockReleased: boolean;
}

/**
 * Boots the real entry with its own data directory and port, waits for
 * liveness, sends SIGTERM and collects what the process did. Never leaves a
 * child behind: any failure kills and reaps it, then reports the boot log.
 */
async function bootAndStop(root: string, port: number): Promise<ServerProcessOutcome> {
	const proc = Bun.spawn([process.execPath, "--no-env-file", "src/index.ts"], {
		cwd: REPO_ROOT,
		env: {
			...Bun.env,
			NODE_ENV: "production",
			ROOT_DIR: root,
			DB_FILE_NAME: "reelvault.sqlite",
			APP_HOST: "127.0.0.1",
			APP_PORT: String(port),
			SETUP_TOKEN_ENABLED: "false",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	// Drain both pipes from the start: a full pipe would block the child.
	const logPromise = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]).then(
		([stdout, stderr]) => `${stdout}${stderr}`,
	);

	try {
		const response = await waitForHttp(`http://127.0.0.1:${port}/v1/health/live`, BOOT_TIMEOUT_MS);
		const health: unknown = await response.json();
		proc.kill("SIGTERM");
		const exitCode = await Promise.race([proc.exited, Bun.sleep(SHUTDOWN_TIMEOUT_MS).then(() => "timeout" as const)]);
		const log = await logPromise;

		return { health, exitCode, log, instanceLockReleased: !existsSync(join(root, "reelvault.pid")) };
	} catch (error) {
		proc.kill("SIGKILL");
		await proc.exited;
		throw new Error(`${error instanceof Error ? error.message : String(error)}\n--- server output ---\n${await logPromise}`, {
			cause: error,
		});
	} finally {
		if (proc.exitCode === null) {
			proc.kill("SIGKILL");
			await proc.exited;
		}
	}
}

test("the booted server answers its liveness probe and exits 0 on SIGTERM", async () => {
	const root = mkdtempSync(join(tmpdir(), "rv-server-process-"));
	roots.push(root);

	const outcome = await bootAndStop(root, await freePort());

	expect(outcome.health).toEqual(LIVENESS_BODY);
	expect(outcome.exitCode).toBe(0);
	expect(outcome.log).toContain("Server started successfully");
	expect(outcome.log).toContain("Graceful shutdown completed");
	expect(outcome.instanceLockReleased).toBe(true);
}, 120_000);
