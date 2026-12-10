import { expect, test } from "bun:test";
import { unzipSync } from "fflate";
import { buildDiagnosticsBundle } from "./builder.service";
import { DIAGNOSTICS_LOG_LINES } from "./diagnostics.constants";
import type { DiagnosticsInput } from "./diagnostics.types";

const GENERATED_AT = "2026-01-01T12:00:00.000Z";
const STORAGE_HEALTH = {
	degradedRoots: [{ root: "/home/alice/bad-mount", failures: 6, distinctFiles: 3, reason: "read_timeout", remainingMs: 900_000 }],
	blockedFiles: [{ path: "/home/alice/bad-mount/a.mkv", failures: 2, reason: "read_timeout", remainingMs: 86_400_000 }],
};
const decoder = new TextDecoder();

function readEntry(entries: Record<string, Uint8Array>, name: string): string {
	const bytes = entries[name];
	if (!bytes) throw new Error(`Missing zip entry: ${name}`);

	return decoder.decode(bytes);
}

function input(overrides: Partial<DiagnosticsInput> = {}): DiagnosticsInput {
	return {
		generatedAt: GENERATED_AT,
		system: {
			version: { server: "1.4.0" },
			environment: { NODE_ENV: "production", BETTER_AUTH_SECRET: "do-not-leak" },
		},
		ffmpeg: {
			version: "7.0",
			binaryPath: "/home/alice/bin/ffmpeg",
			effective: { device: "/dev/dri/renderD128" },
		},
		activity: { activeStreams: 2, workerJobs: { active: 1, waiting: 0, completed: 3, failed: 0 } },
		logLines: [
			'{"level":50,"msg":"setup failed SETUP_TOKEN=super-secret-value"}',
			"authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SflKxwRJSM",
			"/home/alice/logs/server.log is available",
		],
		errorEntries: [{ timestamp: GENERATED_AT, levelName: "error", module: "Test", msg: "cookie: session=abc123def456" }],
		...overrides,
	};
}

test("bundle carries the manifest, README and every diagnostics section", async () => {
	const entries = unzipSync((await buildDiagnosticsBundle(input())).data);

	expect(Object.keys(entries).toSorted()).toEqual([
		"README.txt",
		"activity.json",
		"ffmpeg.json",
		"logs/recent-errors.json",
		"logs/server-tail.log",
		"manifest.json",
		"storage-health.json",
		"system.json",
	]);
	expect(JSON.parse(readEntry(entries, "manifest.json"))).toMatchObject({
		bundleVersion: 1,
		generatedAt: GENERATED_AT,
		counts: { entries: 8, logLines: 3, errorEntries: 1 },
	});
});

test("every entry has secrets, tokens, cookies and home paths replaced", async () => {
	const entries = unzipSync((await buildDiagnosticsBundle(input())).data);
	const text = Object.values(entries)
		.map((bytes) => decoder.decode(bytes))
		.join("\n");

	expect(text).not.toContain("super-secret-value");
	expect(text).not.toContain("do-not-leak");
	expect(text).not.toContain("SflKxwRJSM");
	expect(text).not.toContain("abc123def456");
	expect(text).not.toContain("/home/alice");
	expect(text).toContain("<redacted>");
	expect(text).toContain("renderD128");
});

test("the storage-health section keeps failure counts but drops full home paths", async () => {
	const entries = unzipSync((await buildDiagnosticsBundle(input({ system: { storageHealth: STORAGE_HEALTH } }))).data);
	const section = readEntry(entries, "storage-health.json");
	const system = readEntry(entries, "system.json");

	expect(JSON.parse(section)).toMatchObject({
		degradedRoots: [{ root: "bad-mount", failures: 6, distinctFiles: 3, reason: "read_timeout" }],
		blockedFiles: [{ path: "a.mkv", failures: 2 }],
	});
	expect(JSON.parse(system).storageHealth).toEqual(JSON.parse(section));
	expect(section).not.toContain("/home/alice");
	expect(system).not.toContain("/home/alice");
});

test("an oversized tail is capped and the archive stays under one megabyte", async () => {
	const lines = Array.from({ length: DIAGNOSTICS_LOG_LINES + 500 }, () => "x".repeat(20_000));
	const bundle = await buildDiagnosticsBundle(input({ logLines: lines }));
	const entries = unzipSync(bundle.data);

	expect(JSON.parse(readEntry(entries, "manifest.json")).counts.logLines).toBe(DIAGNOSTICS_LOG_LINES);
	expect(bundle.data.byteLength).toBeLessThan(1024 * 1024);
});
