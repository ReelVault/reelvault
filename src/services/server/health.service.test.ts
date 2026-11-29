import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mediaRepository } from "@/repositories/media-files.repository";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { healthService, READY_CACHE_TTL_MS } from "./health.service";

beforeEach(() => {
	healthService.clearCaches();
});

afterEach(() => {
	healthService.clearCaches();
	setSystemTime();
});

test("two readiness probes inside the TTL share one database ping", async () => {
	const start = Date.parse("2026-01-01T00:00:00.000Z");
	setSystemTime(new Date(start));
	let pings = 0;
	const ping = stubMethod(mediaRepository, "ping", () => {
		pings++;

		return Promise.resolve();
	});

	try {
		const first = await healthService.checkReady();
		const second = await healthService.checkReady();

		expect(pings).toBe(1);
		expect(first.status).toBe("ok");
		expect(second.subsystems).toEqual([{ name: "database", status: "healthy" }]);
	} finally {
		ping.restore();
	}
});

test("a readiness probe after the TTL sees a changed database", async () => {
	const start = Date.parse("2026-02-01T00:00:00.000Z");
	setSystemTime(new Date(start));
	let pings = 0;
	const ping = stubMethod(mediaRepository, "ping", () => {
		pings++;
		if (pings === 2) return Promise.reject(new Error("db down"));

		return Promise.resolve();
	});

	try {
		const cached = await healthService.checkReady();
		expect(cached.status).toBe("ok");

		setSystemTime(new Date(start + READY_CACHE_TTL_MS + 1));
		const refreshed = await healthService.checkReady();

		expect(pings).toBe(2);
		expect(refreshed.status).toBe("degraded");
		expect(refreshed.subsystems[0]).toMatchObject({ name: "database", status: "unavailable" });
	} finally {
		ping.restore();
	}
});
