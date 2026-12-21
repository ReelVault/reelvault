import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn, test } from "bun:test";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";

import { DrizzleQueryError } from "drizzle-orm";
import pino from "pino";

import { DomainError } from "@/utils/errors/domain.errors";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { readFile } from "@/utils/filesystem/file.utils";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { checkPropertyAsync, custom } from "../../../tests/helpers/property.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { CoalescingStream } from "./coalescing.stream";
import { DailyRotatingStream } from "./daily-rotating.stream";
import { runWithLogContext, updateLogContextIdentity } from "./log-context.utils";
import { createLogger, currentLogLevel, formatAccessLine, logAccessRecord, logLevelOverrideMessage, setLogLevel } from "./logger.utils";
import { sanitizeLogValue } from "./sanitize.utils";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => removeTree(directory)));
});

describe("DailyRotatingStream", () => {
	it("archives the active file when the date changes", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-log-"));
		temporaryDirectories.push(directory);
		const activePath = join(directory, "reelvault.log");
		let date = "2026-08-01";
		const stream = new DailyRotatingStream(activePath, () => date);

		await write(stream, "first\n");
		date = "2026-08-02";
		await write(stream, "second\n");
		stream.end();
		await once(stream, "finish");

		expect(await readFile(join(directory, "2026-08-01", "reelvault.log"), "utf8")).toBe("first\n");
		expect(await readFile(activePath, "utf8")).toBe("second\n");
	});

	it("archives a leftover file from a previous day before opening the active stream", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-log-"));
		temporaryDirectories.push(directory);
		const activePath = join(directory, "reelvault.log");
		await writeFile(activePath, "stale\n");
		// The leftover file is dated local noon on 1 August 2026, so its archive folder is a literal.
		const staleMtime = new Date(2026, 7, 1, 12);
		await utimes(activePath, staleMtime, staleMtime);

		// Regression: the startup archive must complete before the write stream
		// opens — otherwise the rename moves the just-opened inode into the
		// archive and the active path never exists again.
		const stream = new DailyRotatingStream(activePath, () => "2030-01-01");
		await write(stream, "fresh\n");
		stream.end();
		await once(stream, "finish");

		expect(await readFile(join(directory, "2026-08-01", "reelvault.log"), "utf8")).toBe("stale\n");
		expect(await readFile(activePath, "utf8")).toBe("fresh\n");
	});

	it("keeps every chunk of a burst exactly, in order, whatever its content", async () => {
		const CHUNK_CHARACTERS = ["a", "b", " ", "\n", "\t", "é", "ż", "ó", "ł", "ć", "😀", '"', "\\", "{", "}", "[", "]"];

		await checkPropertyAsync(
			custom((random) => {
				// The leading block is larger than the file stream's buffer, so the
				// writes behind it queue and go through _writev, not one _write each.
				const chunks = [`${"x".repeat(256 * 1024 + Math.floor(random() * 512 * 1024))}\n`];
				for (let line = 0; line < 1 + Math.floor(random() * 3000); line++) {
					const length = 1 + Math.floor(random() * 12);
					let chunk = "";
					for (let index = 0; index < length; index++) chunk += CHUNK_CHARACTERS[Math.floor(random() * CHUNK_CHARACTERS.length)] ?? "";
					chunks.push(`${chunk}\n`);
				}

				return chunks;
			}),
			async (chunks) => {
				const directory = await mkdtemp(join(tmpdir(), "reelvault-log-"));
				temporaryDirectories.push(directory);
				const activePath = join(directory, "reelvault.log");
				const stream = new DailyRotatingStream(activePath, () => "2030-01-01");

				for (const chunk of chunks) stream.write(chunk);
				stream.end();
				await once(stream, "finish");

				expect(await readFile(activePath, "utf8")).toBe(chunks.join(""));
			},
			{ runs: 5, seed: 0x4c4f4742 },
		);
	});

	it("keeps the order of a burst written faster than the file drains", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-log-"));
		temporaryDirectories.push(directory);
		const activePath = join(directory, "reelvault.log");
		const stream = new DailyRotatingStream(activePath, () => "2030-01-01");

		// Synchronous writes without awaiting drain: the backlog is batched through _writev.
		const lines = Array.from({ length: 5000 }, (_, index) => `line ${index}\n`);
		for (const line of lines) stream.write(line);
		stream.end();
		await once(stream, "finish");

		expect(await readFile(activePath, "utf8")).toBe(lines.join(""));
	});

	it("rotates an oversized active file into the archive folder and keeps restrictive permissions", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-log-"));
		temporaryDirectories.push(directory);
		const activePath = join(directory, "reelvault.log");
		const stream = new DailyRotatingStream(activePath, () => "2030-01-01", 16);

		await write(stream, "12345678\n");
		await write(stream, "abcdefgh\n");
		stream.end();
		await once(stream, "finish");

		expect(await readFile(join(directory, "2030-01-01", "reelvault.log"), "utf8")).toBe("12345678\n");
		expect(await readFile(activePath, "utf8")).toBe("abcdefgh\n");
		expect((await stat(activePath)).mode & 0o777).toBe(0o600);
		expect((await stat(directory)).mode & 0o777).toBe(0o700);
	});
});

describe("DailyRotatingStream failure handling", () => {
	it("disables the sink without crashing when the log path cannot be written", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-log-"));
		temporaryDirectories.push(directory);
		const activePath = join(directory, "reelvault.log");
		await mkdir(activePath);
		const consoleError = spyOn(console, "error").mockImplementation(() => undefined);
		const stream = new DailyRotatingStream(activePath);
		try {
			await write(stream, "first line\n");
			await waitFor(() => consoleError.mock.calls.length > 0);
			await write(stream, "after failure\n");

			expect(stream.destroyed).toBe(false);
			expect(consoleError.mock.calls[0]?.[0]).toBe("[logger] log write failed; disabling sink:");
		} finally {
			consoleError.mockRestore();
			stream.destroy();
			await chmod(activePath, 0o700);
		}
	});
});

describe("CoalescingStream", () => {
	function collector(): { chunks: string[]; target: Writable } {
		const chunks: string[] = [];
		const target = new Writable({
			write(chunk: Buffer, _encoding, callback) {
				chunks.push(chunk.toString());
				callback();
			},
		});

		return { chunks, target };
	}

	it("batches writes within the flush window into one target write", async () => {
		const { chunks, target } = collector();
		const stream = new CoalescingStream(target);
		stream.write("a\n");
		stream.write("b\n");
		stream.write("c\n");
		stream.end();
		await once(stream, "finish");

		expect(chunks).toEqual(["a\nb\nc\n"]);
	});

	it("flushes without an end after the window passes", async () => {
		const { chunks, target } = collector();
		const stream = new CoalescingStream(target);
		stream.write("x\n");
		await Bun.sleep(20);

		expect(chunks).toEqual(["x\n"]);
		stream.end();
		await once(stream, "finish");
	});

	it("preserves order across a burst and still batches it", async () => {
		const { chunks, target } = collector();
		const stream = new CoalescingStream(target);
		const lines = Array.from({ length: 500 }, (_, index) => `line ${index}\n`);
		for (const line of lines) stream.write(line);
		stream.end();
		await once(stream, "finish");

		expect(chunks.join("")).toBe(lines.join(""));
		expect(chunks.length).toBeLessThan(lines.length);
	});

	it("batches pre-encoded lines passed to writeLine in arrival order", async () => {
		const { chunks, target } = collector();
		const stream = new CoalescingStream(target);
		const line = new TextEncoder().encode("access\n");
		stream.writeLine(line);
		stream.writeLine(line);
		stream.end();
		await once(stream, "finish");

		expect(chunks).toEqual(["access\naccess\n"]);
	});

	it("queues a Uint8Array line without copying it", async () => {
		const { chunks, target } = collector();
		const line = new TextEncoder().encode("access\n");
		const passed: Uint8Array[] = [];
		const targetWrite = target.write.bind(target);
		target.write = ((chunk: Uint8Array, ...rest: unknown[]) => {
			passed.push(chunk);

			return (targetWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
		}) as typeof target.write;
		const stream = new CoalescingStream(target);
		stream.writeLine(line);
		stream.end();
		await once(stream, "finish");

		expect(passed[0]).toBe(line);
		expect(chunks).toEqual(["access\n"]);
	});
});

function write(stream: DailyRotatingStream, value: string): Promise<void> {
	return new Promise((resolve, reject) => {
		stream.write(value, (error) => (error ? reject(error) : resolve()));
	});
}

test("NODE_ENV=test alone still writes the operational log file", async () => {
	const directory = await mkdtemp(join(tmpdir(), "reelvault-test-env-log-"));
	temporaryDirectories.push(directory);
	const moduleUrl = new URL("./logger.utils.ts", import.meta.url).href;
	const script = `import { logger, flushLogs } from ${JSON.stringify(moduleUrl)}; logger.info("test-env-sink-probe"); await flushLogs(); process.exit(0);`;
	const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
		cwd: process.cwd(),
		env: {
			HOME: directory,
			ROOT_DIR: directory,
			NODE_ENV: "test",
			LOG_LEVEL: "info",
			BETTER_AUTH_SECRET: "test-secret-with-at-least-32-characters",
		},
		stdout: "ignore",
		stderr: "ignore",
	});

	expect(await child.exited).toBe(0);
	expect(await readFile(join(directory, "logs", "reelvault.log"), "utf8")).toContain("test-env-sink-probe");
});

test("LOG_LEVEL=trace writes trace records to the debug log sink", async () => {
	const directory = await mkdtemp(join(tmpdir(), "reelvault-trace-log-"));
	temporaryDirectories.push(directory);
	const moduleUrl = new URL("./logger.utils.ts", import.meta.url).href;
	const script = `import { logger, flushLogs } from ${JSON.stringify(moduleUrl)}; logger.trace("trace-sink-probe"); await flushLogs(); process.exit(0);`;
	const child = Bun.spawn([process.execPath, "-e", script], {
		cwd: process.cwd(),
		env: {
			HOME: directory,
			ROOT_DIR: directory,
			NODE_ENV: "production",
			LOG_LEVEL: "trace",
			BETTER_AUTH_SECRET: "test-secret-with-at-least-32-characters",
		},
		stdout: "ignore",
		stderr: "ignore",
	});

	expect(await child.exited).toBe(0);
	expect(await readFile(join(directory, "logs", "debug.log"), "utf8")).toContain("trace-sink-probe");
});

test("sanitizeLogValue redacts credentials and filesystem locations", () => {
	const safe = sanitizeLogValue({
		authorization: "Bearer secret-token",
		password: "super-secret",
		nested: { accessToken: "another-secret", status: "failed" },
	}) as Record<string, unknown>;

	expect(safe).toEqual({
		authorization: "[REDACTED]",
		password: "[REDACTED]",
		nested: { accessToken: "[REDACTED]", status: "failed" },
	});
});

test("sanitizeLogValue returns clean payloads by reference without cloning benign keyword strings", () => {
	const payload = {
		keys: ["keyboard", "keyup", "Enter"],
		note: "token refresh scheduled",
		nested: { hint: "the key to success" },
	};

	expect(sanitizeLogValue(payload)).toBe(payload);
});

test("sanitizeLogValue does not treat a bare 'key' field as sensitive", () => {
	const payload = { key: "x" };

	expect(sanitizeLogValue(payload)).toBe(payload);
});

test("sanitizeLogValue redacts Bearer and kw= forms in nested values", () => {
	const safe = sanitizeLogValue({
		context: "request failed",
		detail: "Authorization: Bearer abc.def",
		query: "password=hunter2&user=ada",
	}) as Record<string, unknown>;

	expect(safe).toEqual({
		context: "request failed",
		detail: "Authorization: Bearer [REDACTED]",
		query: "password=[REDACTED]&user=ada",
	});
});

test("sanitizeLogValue redacts case variants of credential assignments", () => {
	const safe = sanitizeLogValue({
		query: "PASSWORD=hunter2&user=ada",
		header: "BEARER abc.def",
		benign: "Keyboard shortcuts",
	}) as Record<string, unknown>;

	expect(safe).toEqual({
		query: "PASSWORD=[REDACTED]&user=ada",
		header: "BEARER [REDACTED]",
		benign: "Keyboard shortcuts",
	});
});

test("sanitizeLogValue leaves benign keyword strings untouched inside a redacted payload", () => {
	const safe = sanitizeLogValue({
		authorization: "Bearer secret",
		note: "keyboard",
		tag: "token refresh scheduled",
	}) as Record<string, unknown>;

	expect(safe).toEqual({
		authorization: "[REDACTED]",
		note: "keyboard",
		tag: "token refresh scheduled",
	});
});

test("sanitizeLogValue redacts an Error cause chain", () => {
	const inner = new Error("connect failed password=hunter2");
	const outer = new Error("outer failed", { cause: inner });
	const safe = sanitizeLogValue(outer);

	expect(safe).toMatchObject({
		name: "Error",
		message: "outer failed",
		cause: {
			name: "Error",
			message: "connect failed password=[REDACTED]",
		},
	});
	expect(safe.stack).toBe(outer.stack);
});

test("sanitizeLogValue strips message, stack and bound params from a real DrizzleQueryError", () => {
	const error = new DrizzleQueryError("select * from sessions where token = ?", ["super-secret-session-token", 42], new Error("db cause"));

	const safe = sanitizeLogValue(error);
	const serialized = JSON.stringify(safe);

	expect(serialized).not.toContain("super-secret-session-token");
	expect(safe).toMatchObject({
		name: "DrizzleQueryError",
		message: "Failed query: select * from sessions where token = ? (params redacted)",
		params: ["string(26)", "number"],
	});
});

test("sanitizeLogValue redacts the whole newline-containing bound parameter from the stack", () => {
	const error = new DrizzleQueryError(
		"select * from sessions where token = ?",
		["first-line\n    at forged-frame\nsecret-tail-of-param"],
		new Error("db cause"),
	);

	const safe = sanitizeLogValue(error);
	const serialized = JSON.stringify(safe);

	expect(serialized).not.toContain("first-line");
	expect(serialized).not.toContain("secret-tail-of-param");
	expect(serialized).not.toContain("forged-frame");
});

test("sanitizeLogValue redacts an array of error params even on a plain Error", () => {
	const error = Object.assign(new Error("query failed"), { params: ["secret-session-token", { value: "secret" }] });

	const serialized = JSON.stringify(sanitizeLogValue(error));

	expect(serialized).not.toContain("secret-session-token");
	expect(serialized).not.toContain("secret");
	expect(JSON.parse(serialized)).toMatchObject({ params: ["string(20)", "object"] });
});

test("sanitizeLogValue keeps a DomainError code and sanitized params", () => {
	const error = new DomainError("validation", "Invalid input", {
		code: "validation.invalid_request",
		params: { field: "email", token: "secret-token-value" },
	});

	expect(sanitizeLogValue(error)).toMatchObject({
		code: "validation.invalid_request",
		category: "validation",
		params: { field: "email", token: "[REDACTED]" },
	});
});

test("a service log inside a request context carries requestId, userId and profileId", () => {
	const previousLevel = currentLogLevel();
	setLogLevel("info");
	const chunks: string[] = [];
	const stdout = spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
		chunks.push(chunk.toString());

		return true;
	});
	try {
		runWithLogContext({ requestId: "req-context-1" }, () => {
			updateLogContextIdentity({ userId: "user-1", profileId: "profile-1" });
			const probe = createLogger("Probe");
			probe.info("context probe", { extra: 1 });
			// No meta: the context is logged as-is, never dropped or copied.
			probe.info("context probe without meta");
			probe.error("context error probe");
		});
	} finally {
		stdout.mockRestore();
		setLogLevel(previousLevel);
	}

	const lines = chunks.join("").split("\n");
	const record = (message: string) => JSON.parse(lines.find((candidate) => candidate.includes(`"msg":"${message}"`)) ?? "{}");
	expect(record("context probe")).toMatchObject({
		module: "Probe",
		msg: "context probe",
		requestId: "req-context-1",
		userId: "user-1",
		profileId: "profile-1",
		extra: 1,
	});
	expect(record("context probe without meta")).toMatchObject({ requestId: "req-context-1", userId: "user-1", profileId: "profile-1" });
	expect(record("context error probe")).toMatchObject({ requestId: "req-context-1", userId: "user-1", profileId: "profile-1" });
});

test("an error line does not leak its fields into later lines of the same request", () => {
	const previousLevel = currentLogLevel();
	setLogLevel("info");
	const chunks: string[] = [];
	const stdout = spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
		chunks.push(chunk.toString());

		return true;
	});
	try {
		runWithLogContext({ requestId: "req-leak-1" }, () => {
			updateLogContextIdentity({ userId: "user-1" });
			const probe = createLogger("Probe");
			probe.error("failed", new Error("boom"), { detail: "error-only" });
			probe.info("after");
		});
	} finally {
		stdout.mockRestore();
		setLogLevel(previousLevel);
	}

	const lines = chunks.join("").split("\n");
	const after = JSON.parse(lines.find((line) => line.includes('"msg":"after"')) ?? "{}");
	expect(after).toMatchObject({ requestId: "req-leak-1", userId: "user-1", msg: "after" });
	// The error record's fields were written on a copy: they are gone from the next line.
	expect(after.err).toBeUndefined();
	expect(after.detail).toBeUndefined();
});

test("sanitizeLogValue marks cycles when redacting", () => {
	const node: Record<string, unknown> = { name: "root", detail: "Bearer cyc" };
	node.self = node;
	const safe = sanitizeLogValue(node);

	expect(safe).toEqual({
		name: "root",
		detail: "Bearer [REDACTED]",
		self: "[Circular]",
	});
});

test("sanitizeLogValue returns a clean cyclic payload by reference", () => {
	const node: Record<string, unknown> = { name: "root", count: 2 };
	node.self = node;

	expect(sanitizeLogValue(node)).toBe(node);
});

test("sanitizeLogValue replaces subtrees past the max depth when redaction runs", () => {
	const payload: Record<string, unknown> = { auth: "Bearer abc" };
	let cursor = payload;
	for (let i = 0; i < 9; i += 1) {
		const child: Record<string, unknown> = {};
		cursor.deep = child;
		cursor = child;
	}

	cursor.leaf = "value";

	const safe = sanitizeLogValue(payload);
	expect(safe.auth).toBe("Bearer [REDACTED]");

	let walked: unknown = safe;
	for (let i = 0; i < 8; i += 1) {
		walked = (walked as Record<string, unknown>).deep;
	}

	expect(walked).toBe("[MaxDepth]");
});

const EMPTY_META_ACCESS_LINE = /^\{"level":30,"time":\d+,"module":"Server","module":"RequestLogger","msg":"GET \/ → 200"\}$/;
const ACCESS_TIME_FIELD = /"time":\d+/;

describe("access log fast path", () => {
	it("serializes the same JSON shape pino emits for the access record", () => {
		const meta = { requestId: "req-1", path: "/v1/metadata", method: "GET", durationMs: 3, status: 200, userId: "user-1" };
		const line = formatAccessLine("GET /v1/metadata → 200", meta);

		// Key order matches pino: level, time, base module, child module, meta, msg.
		expect(line.startsWith('{"level":30,"time":')).toBe(true);
		expect(line).toContain('"module":"Server","module":"RequestLogger"');
		expect(line.endsWith(',"msg":"GET /v1/metadata → 200"}')).toBe(true);
		expect(JSON.parse(line)).toMatchObject({
			level: 30,
			module: "RequestLogger",
			requestId: "req-1",
			path: "/v1/metadata",
			method: "GET",
			durationMs: 3,
			status: 200,
			userId: "user-1",
			msg: "GET /v1/metadata → 200",
		});
	});

	it("omits the meta separator when the record has no fields", () => {
		expect(formatAccessLine("GET / → 200", {})).toMatch(EMPTY_META_ACCESS_LINE);
	});

	it("emits the exact bytes pino writes for the same access record", () => {
		const chunks: string[] = [];
		const target = new Writable({
			write(chunk: Buffer, _encoding, callback) {
				chunks.push(chunk.toString());
				callback();
			},
		});
		const meta = {
			requestId: "req-1",
			path: "/v1/items",
			method: "GET",
			durationMs: 3,
			status: 404,
			code: "not_found",
			clientIp: "10.0.0.5",
			userId: "user-1",
			profileId: "profile-1",
		};
		const message = "GET /v1/items → 404 (not_found)";
		const child = pino({ level: "info", base: { module: "Server" } }, target).child({ module: "RequestLogger" });
		child.info(meta, message);

		const pinoLine = chunks.join("").trim();
		const fastLine = formatAccessLine(message, meta);
		expect(fastLine.replace(ACCESS_TIME_FIELD, '"time":0')).toBe(pinoLine.replace(ACCESS_TIME_FIELD, '"time":0'));
	});

	it("reports the fast path unavailable while no access sink is installed", () => {
		expect(logAccessRecord("GET / → 200", { path: "/", method: "GET" })).toBe(false);
	});
});

describe("log level override message", () => {
	it("names the ignored LOG_LEVEL and the stored setting that wins", () => {
		const message = logLevelOverrideMessage("debug", "info");

		expect(message).toContain("LOG_LEVEL=debug");
		expect(message).toContain("system.logs.level");
		expect(message).toContain("info");
	});

	it("stays quiet when LOG_LEVEL is unset or agrees with the stored setting", () => {
		expect(logLevelOverrideMessage(undefined, "info")).toBeUndefined();
		expect(logLevelOverrideMessage("", "info")).toBeUndefined();
		expect(logLevelOverrideMessage("info", "info")).toBeUndefined();
	});
});

describe("error record sanitizing", () => {
	const initialLevel = currentLogLevel();
	afterAll(() => {
		setLogLevel(initialLevel);
	});

	test("redacts meta and the error together in one record", () => {
		setLogLevel("info");
		const chunks: string[] = [];
		const stdout = spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
			chunks.push(chunk.toString());

			return true;
		});
		try {
			const cause = new Error("db exploded token=abc123");
			const error = Object.assign(new Error("db failed password=hunter2"), { cause });
			createLogger("Probe").error("request failed", error, { authorization: "Bearer top-secret", requestId: "req-1" });
		} finally {
			stdout.mockRestore();
		}

		const record = JSON.parse(chunks.join("").trim());
		expect(record).toMatchObject({
			module: "Probe",
			requestId: "req-1",
			authorization: "[REDACTED]",
			msg: "request failed",
			err: { name: "Error", message: "db failed password=[REDACTED]: db exploded token=[REDACTED]" },
		});
		const serialized = JSON.stringify(record);
		expect(serialized).not.toContain("hunter2");
		expect(serialized).not.toContain("abc123");
		expect(serialized).not.toContain("top-secret");
	});
});

describe("error record level gate", () => {
	const realSanitizeLogValue = sanitizeLogValue;
	let sanitizeCalls = 0;
	const initialLevel = currentLogLevel();
	beforeAll(() => {
		mockModuleWithRealExports("@/utils/logging/sanitize.utils", {
			sanitizeLogValue: (...args: Parameters<typeof realSanitizeLogValue>) => {
				sanitizeCalls++;

				return realSanitizeLogValue(...args);
			},
		});
	});
	afterAll(() => {
		setLogLevel(initialLevel);
		restoreModuleMocks();
	});

	test("leaves an error record the level will drop unsanitized", () => {
		setLogLevel("fatal");
		sanitizeCalls = 0;
		createLogger("Probe").error("dropped", new Error("boom"), { requestId: "req-1" });

		expect(sanitizeCalls).toBe(0);
	});
});

describe("level gating before child creation", () => {
	const initialLevel = currentLogLevel();
	afterAll(() => {
		setLogLevel(initialLevel);
	});

	/** Runs `run` with pino's shared child factory counted; the pino prototype is shared by every logger. */
	function countChildCalls(run: () => void): number {
		const root = pino({ level: "info" }, { write: () => true });
		const sharedPrototype: { child: (...args: unknown[]) => unknown } = Object.getPrototypeOf(Object.getPrototypeOf(root));
		const originalChild = sharedPrototype.child;
		let childCalls = 0;
		sharedPrototype.child = function patchedChild(this: unknown, ...args: unknown[]) {
			childCalls++;

			return Reflect.apply(originalChild, this, args);
		};
		try {
			run();
		} finally {
			sharedPrototype.child = originalChild;
		}

		return childCalls;
	}

	test("builds no pino child for a record the level disables", () => {
		setLogLevel("info");

		const childCalls = countChildCalls(() => createLogger("Probe").debug("hidden debug"));

		expect(childCalls).toBe(0);
	});

	test("still builds the child for a logger configured more verbose than the root", () => {
		setLogLevel("info");

		const childCalls = countChildCalls(() => createLogger("Probe", { level: "debug" }).debug("kept at child level"));

		expect(childCalls).toBe(1);
	});
});
