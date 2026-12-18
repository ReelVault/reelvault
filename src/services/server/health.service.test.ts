import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { systemSettingsStore } from "@/config/system-settings.store";
import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import type { ResourceSnapshot } from "@/system/resource-allocator/resource-allocator.types";
import { resourceAllocator } from "@/system/resource-allocator.service";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { HealthService, healthService, READY_CACHE_TTL_MS } from "./health.service";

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

test("a missing FFmpeg binary is reported without the configured binary path", async () => {
	const ffmpeg = stubMethod(ffMpegService, "isAvailable", () => false);

	try {
		const status = await healthService.check({ fresh: true });

		expect(status.subsystems.find((subsystem) => subsystem.name === "ffmpeg")?.message).toBe("FFmpeg binary is unavailable");
	} finally {
		ffmpeg.restore();
	}
});

test("a failing database probe returns a stable message and logs the raw error", async () => {
	const raw = new Error("SQLITE_CANTOPEN: cannot open /home/operator/private/reelvault.sqlite");
	const ping = stubMethod(mediaRepository, "ping", () => Promise.reject(raw));
	const warn = stubMethod(healthService.logger, "warn", () => undefined);

	try {
		const status = await healthService.checkReady();

		expect(status.subsystems[0]).toMatchObject({ name: "database", status: "unavailable", message: "Database is unavailable" });
		expect(warn.calls).toHaveLength(1);
		expect(warn.calls[0]?.[1]).toMatchObject({ error: raw });
	} finally {
		ping.restore();
		warn.restore();
	}
});

test("a disk reading that never settles is reported unavailable instead of hanging the health check", async () => {
	const snapshot = stubMethod(resourceAllocator, "getCurrentSnapshot", () => undefined);
	const ping = stubMethod(mediaRepository, "ping", () => Promise.resolve());
	const service = new HealthService(
		() =>
			new Promise<never>(() => {
				// Never settles: the health deadline must cut the reading off.
			}),
	);

	try {
		const status = await service.check({ fresh: true });

		expect(status.subsystems.find((subsystem) => subsystem.name === "disk")?.status).toBe("unavailable");
		expect(status.subsystems.find((subsystem) => subsystem.name === "disk")?.message).toBe("Disk status is unavailable");
		expect(status.status).toBe("degraded");
	} finally {
		snapshot.restore();
		ping.restore();
	}
});

test("a resource reading is graded by the configured thresholds, not a fixed band", async () => {
	const snapshot: ResourceSnapshot = {
		timestamp: Date.now(),
		cpu: { usedPercent: 0, loadAvg: [0, 0, 0] },
		memory: { usedMb: 512, totalMb: 1024, percent: 50 },
		disk: { usedGb: 50, totalGb: 100, percent: 50 },
		pressure: "low",
		activeStreams: 0,
		workers: {},
	};
	const current = stubMethod(resourceAllocator, "getCurrentSnapshot", () => snapshot);
	const ping = stubMethod(mediaRepository, "ping", () => Promise.resolve());
	const originalGet = systemSettingsStore.get.bind(systemSettingsStore);
	const configured: Record<string, number> = {
		"system.resources.memoryThresholdPercent": 10,
		"system.resources.memoryCriticalPercent": 95,
		"system.resources.diskThresholdPercent": 10,
	};
	const settings = stubMethod(systemSettingsStore, "get", (key: string) => configured[key] ?? originalGet(key));

	try {
		// 50% is healthy under the shipped 85% band but over the lowered warning threshold.
		const warned = await healthService.check({ fresh: true });
		expect(warned.subsystems.find((subsystem) => subsystem.name === "memory")?.status).toBe("degraded");
		expect(warned.subsystems.find((subsystem) => subsystem.name === "disk")?.status).toBe("degraded");

		configured["system.resources.memoryCriticalPercent"] = 20;
		const critical = await healthService.check({ fresh: true });
		expect(critical.subsystems.find((subsystem) => subsystem.name === "memory")?.status).toBe("unavailable");
	} finally {
		settings.restore();
		ping.restore();
		current.restore();
	}
});

test("the health check reports the oldest contract the server still answers, so a 1.6 page does not block itself", async () => {
	const ping = stubMethod(mediaRepository, "ping", () => Promise.resolve());

	try {
		expect((await healthService.checkReady()).apiContractVersion).toBe("1.6.0");
		expect((await healthService.check({ fresh: true })).apiContractVersion).toBe("1.6.0");
	} finally {
		ping.restore();
	}
});
