import { afterEach, beforeEach, expect, test } from "bun:test";

import { runWithQueryScope } from "@/utils/http/query-scope.utils";

import { DatabaseQueryLogger, drainQueryTrace } from "./query-logger.logger";

let logger: DatabaseQueryLogger;

beforeEach(() => {
	logger = new DatabaseQueryLogger({ enabled: true, slowThresholdMs: 50 });
});

afterEach(() => {
	logger.resetStats();
	drainQueryTrace();
});

test("counts each recorded query when enabled, and a fast one is not slow", async () => {
	logger.logQuery("SELECT * FROM users WHERE id = ?", [1]);
	logger.recordQuery("SELECT * FROM users WHERE id = ?", [1], 5);
	// One macrotask flushes every pending microtask (async log writes).
	await new Promise((resolve) => {
		setImmediate(resolve);
	});

	const stats = logger.getStats();
	expect(stats.queryCount).toBe(1);
	expect(stats.slowQueryCount).toBe(0);
});

test("does not log when disabled", async () => {
	const disabled = new DatabaseQueryLogger({ enabled: false });
	disabled.logQuery("SELECT 1", []);
	disabled.recordQuery("SELECT 1", [], 10);
	await new Promise((resolve) => {
		setImmediate(resolve);
	});

	expect(disabled.getStats().queryCount).toBe(0);
});

test("tracks slow queries exceeding threshold", () => {
	const slow = new DatabaseQueryLogger({ enabled: true, slowThresholdMs: 0 });

	slow.logQuery("SELECT * FROM media_files WHERE id = ?", ["file-1"]);
	slow.recordQuery("SELECT * FROM media_files WHERE id = ?", ["file-1"], 1);

	expect(slow.getStats().queryCount).toBe(1);
	expect(slow.getStats().slowQueryCount).toBe(1);
});

test("records statements with their async scope when tracing is enabled", () => {
	const traced = new DatabaseQueryLogger({ enabled: false, traceThresholdMs: 0 });
	drainQueryTrace();

	runWithQueryScope("request", () => {
		traced.recordQuery("SELECT 1", [], 2);
	});
	traced.recordQuery("SELECT 2", [], 0.5);

	expect(drainQueryTrace().map((record) => [record.query, record.scope, record.durationMs])).toEqual([
		["SELECT 1", "request", 2],
		["SELECT 2", "background", 0.5],
	]);
});

test("trace records carry only parameter type and length, never the bound value", () => {
	const traced = new DatabaseQueryLogger({ enabled: false, traceThresholdMs: 0 });
	drainQueryTrace();

	traced.recordQuery("SELECT * FROM sessions WHERE token = ?", ["secret-token"], 2);

	const [record] = drainQueryTrace();
	expect(record?.params).toEqual(["string(12)"]);
	expect(JSON.stringify(record)).not.toContain("secret-token");
});

test("resetStats clears counters", () => {
	logger.logQuery("SELECT 1", []);
	logger.logQuery("SELECT 2", []);
	logger.recordQuery("SELECT 2", [], 200);

	expect(logger.getStats().queryCount).toBe(2);
	expect(logger.getStats().slowQueryCount).toBe(1);

	logger.resetStats();
	expect(logger.getStats().queryCount).toBe(0);
	expect(logger.getStats().slowQueryCount).toBe(0);
});
