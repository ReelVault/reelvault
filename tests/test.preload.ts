import { mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const testRoot = join(tmpdir(), `reelvault-tests-${process.pid}`);

process.env.NODE_ENV = "test";
process.env.REELVAULT_TEST_MODE = "true";
process.env.APP_PORT = "3030";
process.env.ROOT_DIR = testRoot;
process.env.DB_FILE_NAME = "reelvault-tests.sqlite";
// Unconditional: a shorter or different secret from the developer's shell
// would fail env validation and take the whole suite down with a config error.
process.env.BETTER_AUTH_SECRET = "test-secret-with-at-least-32-characters";

// PIDs are reused across runs; without a clean root a leftover migrated DB from
// an earlier process makes isolated stub-table suites fail intermittently.
rmSync(testRoot, { recursive: true, force: true });
mkdirSync(testRoot, { recursive: true });
process.on("exit", () => {
	rmSync(testRoot, { recursive: true, force: true });
});

const requireModule = createRequire(import.meta.url);
const net = requireModule("node:net") as typeof import("node:net");

/** Only loopback test servers are reachable; a test that accidentally calls the network fails loudly. */
function isLocalTestHost(hostname: string): boolean {
	const host = hostname.replaceAll(/^\[|\]$/g, "").toLowerCase();
	if (host === "localhost" || host === "::1" || host === "0.0.0.0" || host.endsWith(".localhost")) return true;

	return net.isIP(host) === 4 && host.startsWith("127.");
}

function assertLocalTestUrl(input: RequestInfo | URL): void {
	let raw: string;
	if (typeof input === "string") raw = input;
	else if (input instanceof URL) raw = input.href;
	else raw = input.url;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return;
	}
	if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) return;
	if (isLocalTestHost(url.hostname)) return;

	throw new Error(`[test-network-guard] blocked real outbound request to ${url.href}`);
}

const realFetch = globalThis.fetch;
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
	try {
		assertLocalTestUrl(input);
	} catch (error) {
		return Promise.reject(error instanceof Error ? error : new Error(String(error)));
	}

	return realFetch(input, init);
}) as typeof fetch;

function assertLocalNetArgs(args: unknown[]): void {
	const first = args[0];
	if (typeof first === "number") {
		const host = args[1];
		if (typeof host === "string" && !isLocalTestHost(host)) {
			throw new Error(`[test-network-guard] blocked real outbound socket to ${host}`);
		}

		return;
	}
	if (typeof first === "object" && first !== null && "host" in first) {
		const host = (first as { host?: unknown }).host;
		if (typeof host === "string" && !isLocalTestHost(host)) {
			throw new Error(`[test-network-guard] blocked real outbound socket to ${host}`);
		}
	}
}
const realConnect = net.connect;
const guardedConnect = ((...args: Parameters<typeof net.connect>) => {
	assertLocalNetArgs(args);

	return realConnect(...args);
}) as typeof net.connect;
net.connect = guardedConnect;
net.createConnection = guardedConnect;
const realSocketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedSocketConnect(this: unknown, ...args: unknown[]) {
	assertLocalNetArgs(args);

	return (realSocketConnect as (this: unknown, ...connectArgs: unknown[]) => unknown).apply(this, args);
} as typeof net.Socket.prototype.connect;

// Better Auth's own user writes create the first profile, as at boot. Imported
// after the environment above is set, because the auth config reads it.
const { registerAuthListeners } = await import("../src/services/auth/auth.service");
registerAuthListeners();

// Domain-owned pre-migration data repairs register here, as at boot, so suites
// that call `DatabaseFactory#migrate` directly run them before migrating.
const { registerPreMigrationRepairs } = await import("../src/services/admin/database/migration-safety.service");
registerPreMigrationRepairs();
