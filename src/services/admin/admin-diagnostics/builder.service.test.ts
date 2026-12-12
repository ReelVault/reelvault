import { afterEach, expect, test } from "bun:test";
import { unzipSync, zipSync } from "fflate";
import { zipLogEntries } from "@/services/admin/admin-logs/log-bundle.runner";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { buildDiagnosticsBundle } from "./builder.service";
import { DIAGNOSTICS_LOG_LINES } from "./diagnostics.constants";
import type { DiagnosticsInput } from "./diagnostics.types";

const GENERATED_AT = "2026-01-01T12:00:00.000Z";
const STORAGE_HEALTH = {
	degradedRoots: [{ root: "/home/alice/bad-mount", failures: 6, distinctFiles: 3, reason: "read_timeout", remainingMs: 900_000 }],
	blockedFiles: [{ path: "/home/alice/bad-mount/a.mkv", failures: 2, reason: "read_timeout", remainingMs: 86_400_000 }],
};
const decoder = new TextDecoder();
const realZipLogEntries = zipLogEntries;

afterEach(() => restoreModuleMocks());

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

function largeInput(): DiagnosticsInput {
	const blockedFiles = Array.from({ length: 6000 }, (_, i) => ({
		path: `/home/alice/bad-mount/media-${i}.mkv`,
		failures: (i % 7) + 1,
		reason: "read_timeout",
		remainingMs: 86_400_000 - i * 1000,
	}));
	const logLines = Array.from(
		{ length: DIAGNOSTICS_LOG_LINES },
		(_, i) => `{"level":30,"seq":${i},"msg":"${"stream worker scanner probe session cache ".repeat(42)}${i}"}`,
	);

	return input({ system: { storageHealth: { degradedRoots: [], blockedFiles } }, logLines });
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

test("compresses through the log-bundle worker runner instead of zipping synchronously on the request thread", async () => {
	const received: Array<Record<string, string>> = [];
	mockModuleWithRealExports("@/services/admin/admin-logs/log-bundle.runner", {
		zipLogEntries: (entries: Record<string, Uint8Array>) => {
			received.push(Object.fromEntries(Object.entries(entries).map(([name, bytes]) => [name, decoder.decode(bytes)])));

			return realZipLogEntries(entries);
		},
	});

	const bundle = await buildDiagnosticsBundle(input());
	const entries = unzipSync(bundle.data);
	const handedToRunner = received[0];
	if (!handedToRunner) throw new Error("the worker runner was not called");

	const activityJson =
		'{\n  "activeStreams": 2,\n  "workerJobs": {\n    "active": 1,\n    "waiting": 0,\n    "completed": 3,\n    "failed": 0\n  }\n}';
	expect(received).toHaveLength(1);
	expect(Object.keys(handedToRunner).toSorted()).toEqual([
		"README.txt",
		"activity.json",
		"ffmpeg.json",
		"logs/recent-errors.json",
		"logs/server-tail.log",
		"manifest.json",
		"storage-health.json",
		"system.json",
	]);
	expect(handedToRunner["activity.json"]).toBe(activityJson);
	expect(readEntry(entries, "activity.json")).toBe(activityJson);
});

test("an oversized tail is capped and the archive stays under one megabyte", async () => {
	const lines = Array.from({ length: DIAGNOSTICS_LOG_LINES + 500 }, () => "x".repeat(20_000));
	const bundle = await buildDiagnosticsBundle(input({ logLines: lines }));
	const entries = unzipSync(bundle.data);

	expect(JSON.parse(readEntry(entries, "manifest.json")).counts.logLines).toBe(DIAGNOSTICS_LOG_LINES);
	expect(bundle.data.byteLength).toBeLessThan(1024 * 1024);
});

test("a near-maximum bundle lets the event loop keep ticking while it compresses", async () => {
	let maxGapMs = 0;
	let ticks = 0;
	let lastTickAt = performance.now();
	const sampler = setInterval(() => {
		const now = performance.now();
		if (now - lastTickAt > maxGapMs) maxGapMs = now - lastTickAt;
		lastTickAt = now;
		ticks++;
	}, 1);
	const startedAt = performance.now();
	const bundle = await buildDiagnosticsBundle(largeInput());
	const wallMs = performance.now() - startedAt;
	// Let an overdue sampler tick fire so a fully blocked loop records its real gap.
	await new Promise((resolve) => {
		setTimeout(resolve, 5);
	});
	clearInterval(sampler);

	expect(bundle.manifest.counts.uncompressedBytes).toBeGreaterThan(1_800_000);
	expect(ticks).toBeGreaterThanOrEqual(3);
	expect(maxGapMs).toBeLessThan(wallMs / 2);
});

test("every entry the worker returns is byte-identical to the bytes handed to it, at the in-process zip length", async () => {
	const handed: Array<Record<string, Uint8Array<ArrayBuffer>>> = [];
	mockModuleWithRealExports("@/services/admin/admin-logs/log-bundle.runner", {
		zipLogEntries: (entries: Record<string, Uint8Array>) => {
			const copy: Record<string, Uint8Array<ArrayBuffer>> = {};
			for (const [name, bytes] of Object.entries(entries)) copy[name] = new Uint8Array(bytes);
			handed.push(copy);

			return realZipLogEntries(entries);
		},
	});

	const bundle = await buildDiagnosticsBundle(input());
	const handedEntries = handed[0];
	if (!handedEntries) throw new Error("the worker runner was not called");

	const entries = unzipSync(bundle.data);
	for (const [name, bytes] of Object.entries(handedEntries)) {
		expect(entries[name]).toEqual(bytes);
	}
	expect(bundle.data.byteLength).toBe(zipSync(handedEntries, { level: 3 }).byteLength);
});
