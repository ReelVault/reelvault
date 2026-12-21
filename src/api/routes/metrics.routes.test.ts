import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { env } from "@/config/env.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { systemSettingsStore } from "@/config/system-settings.store";
import { API_CONTRACT_VERSION } from "@/config/version.constants";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { rebuildMediaStats } from "@/repositories/media/media-stats.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { databaseBackupService } from "@/services/admin/database/database-backup.service";
import { sessionResolver } from "@/services/auth/sessions/session-resolver.service";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { stubSignedInSession } from "../../../tests/helpers/better-auth-session.helper";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import {
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertProfilePolicies,
	insertProfiles,
	insertUsers,
	insertWorkerJobs,
} from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { metricsRoutes } from "./metrics.routes";

const db = useTestDatabase();
const app = new Elysia().use(domainErrorsMiddleware).use(metricsRoutes);
const stubs: Array<{ restore(): void }> = [];
const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const TOKEN = "test-metrics-token-value";
const originalToken = env.METRICS_TOKEN;
const BUILD_INFO_LINE = new RegExp(
	`reelvault_build_info\\{version="[^"]+",api_contract_version="${API_CONTRACT_VERSION}",environment="test"\\} 1`,
);
const METRIC_NAMES = [
	"reelvault_process_uptime_seconds",
	"reelvault_process_resident_memory_bytes",
	"reelvault_process_heap_used_bytes",
	"reelvault_process_heap_total_bytes",
	"reelvault_process_heap_limit_bytes",
	"reelvault_process_cpu_cores",
	"reelvault_streams_active",
	"reelvault_streams_capacity",
	"reelvault_libraries_total",
	"reelvault_media_files_total",
	"reelvault_metadata_total",
	"reelvault_worker_queue_pending",
	"reelvault_worker_queue_running",
	"reelvault_worker_queue_failed",
	"reelvault_worker_queue_oldest_pending_age_seconds",
	"reelvault_last_backup_timestamp_seconds",
	"reelvault_last_backup_age_seconds",
	"reelvault_last_backup_status",
	"reelvault_build_info",
] as const;

let backupDir: string | undefined;

function scrape(headers: Record<string, string> = {}): Promise<Response> {
	return app.handle(new Request("http://localhost/metrics", { headers }));
}

function tokenHeaders(authorization = `Bearer ${TOKEN}`): Record<string, string> {
	return { authorization };
}

function stubNoSession(): void {
	stubs.push(stubMethod(betterAuthApi, "getSession", async () => null));
}

async function seedPendingJob(id: string, createdAt: Date): Promise<void> {
	await insertWorkerJobs(db.client(), { id, workerId: "scan", data: "{}", status: "pending", runAt: createdAt, createdAt });
}

async function seedLegacyBackup(fileName: string, mtime: Date): Promise<void> {
	backupDir ??= mkdtempSync(join(tmpdir(), "rv-metrics-backup-"));
	systemSettingsStore.setParsedRuntimeValue("paths.backups", backupDir);
	const backupPath = join(backupDir, fileName);
	await Bun.write(backupPath, "SQLite format 3\0probe");
	utimesSync(backupPath, mtime, mtime);
}

beforeEach(() => {
	setSystemTime(new Date(NOW));
	clearRateLimitBuckets();
	workerJobRepository.clearStatsCache();
	env.METRICS_TOKEN = TOKEN;
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	env.METRICS_TOKEN = originalToken;
	systemSettingsStore.deleteRuntimeValues(["paths.backups", "stream.maxSessions"]);
	if (backupDir) removeTreeSync(backupDir);
	backupDir = undefined;
	setSystemTime();
});

test("reports seeded catalog, stream, worker and backup values", async () => {
	stubNoSession();
	await insertLibraries(db.client(), [
		{ id: "lib-1", name: "Movies", type: "movies" },
		{ id: "lib-2", name: "Shows", type: "tv_shows" },
	]);
	await insertMetadata(db.client(), [
		{ id: "meta-1", stableKey: "meta-1", title: "One", type: "movie", releaseDate: "2020-01-01" },
		{ id: "meta-2", stableKey: "meta-2", title: "Two", type: "tv_show", releaseDate: "2020-01-01" },
		{ id: "meta-3", stableKey: "meta-3", title: "Three", type: "movie", releaseDate: "2020-01-01" },
	]);
	await db
		.client()
		.insert(schema.movies)
		.values([
			{ id: "movie-1", stableKey: "movie-1", metadataId: "meta-1" },
			{ id: "movie-2", stableKey: "movie-2", metadataId: "meta-2" },
		]);
	await insertMediaFiles(db.client(), [
		{
			id: "file-1",
			libraryId: "lib-1",
			metadataId: "meta-1",
			movieId: "movie-1",
			filePath: "/movies/one.mkv",
			fileName: "one.mkv",
			duration: 100,
		},
		{
			id: "file-2",
			libraryId: "lib-2",
			metadataId: "meta-2",
			movieId: "movie-2",
			filePath: "/tv/two.mkv",
			fileName: "two.mkv",
			duration: 100,
		},
	]);
	await rebuildMediaStats();
	await seedPendingJob("job-old", new Date(NOW - 7_200_000));
	await seedPendingJob("job-new", new Date(NOW - 60_000));
	await insertWorkerJobs(db.client(), [
		{ id: "job-running", workerId: "scan", data: "{}", status: "running", runAt: new Date(NOW - 30_000) },
		{ id: "job-failed", workerId: "scan", data: "{}", status: "failed", runAt: new Date(NOW - 20_000) },
	]);
	stubs.push(stubMethod(streamingManager, "getActiveSessions", () => 2));
	stubs.push(stubMethod(systemResourcesService, "detectAvailableCores", () => 4));
	stubs.push(
		stubMethod(databaseBackupService, "getHeartbeat", () => ({
			lastRunAt: new Date(NOW - 60_000).toISOString(),
			lastSuccessAt: new Date(NOW - 120_000).toISOString(),
			lastFailureAt: null,
		})),
	);
	systemSettingsStore.setParsedRuntimeValue("stream.maxSessions", 7);

	await seedLegacyBackup("reelvault_backup_probe.sqlite", new Date(NOW - 7_200_000));

	const response = await scrape(tokenHeaders());
	const body = await response.text();

	expect(response.status).toBe(200);
	expect(body).toContain("reelvault_libraries_total 2\n");
	expect(body).toContain("reelvault_media_files_total 2\n");
	expect(body).toContain("reelvault_metadata_total 3\n");
	expect(body).toContain("reelvault_streams_active 2\n");
	expect(body).toContain("reelvault_streams_capacity 7\n");
	expect(body).toContain("reelvault_process_cpu_cores 4\n");
	expect(body).toContain("reelvault_worker_queue_pending 2\n");
	expect(body).toContain("reelvault_worker_queue_running 1\n");
	expect(body).toContain("reelvault_worker_queue_failed 1\n");
	expect(body).toContain("reelvault_worker_queue_oldest_pending_age_seconds 7200\n");
	expect(body).toContain(`reelvault_last_backup_timestamp_seconds ${(NOW - 7_200_000) / 1000}\n`);
	expect(body).toContain("reelvault_last_backup_age_seconds 7200\n");
	expect(body).toContain('reelvault_last_backup_status{status="legacy"} 1\n');
	expect(body).toContain(`reelvault_backup_worker_last_run_timestamp_seconds ${(NOW - 60_000) / 1000}\n`);
	expect(body).toContain(`reelvault_backup_worker_last_success_timestamp_seconds ${(NOW - 120_000) / 1000}\n`);
	expect(body).toContain("reelvault_backup_worker_heartbeat_age_seconds 60\n");
	expect(body).toMatch(BUILD_INFO_LINE);
	expect(body).not.toContain("reelvault_backup_probe.sqlite");
	expect(body).not.toContain(backupDir);
});

test("uses Prometheus text format with a help and type line for every metric", async () => {
	stubNoSession();
	await seedPendingJob("job-format", new Date(NOW - 1000));
	await seedLegacyBackup("reelvault_backup_format.sqlite", new Date(NOW - 1000));

	const response = await scrape(tokenHeaders());
	const body = await response.text();

	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
	for (const name of METRIC_NAMES) {
		expect(body).toContain(`# HELP ${name} `);
		expect(body).toContain(`# TYPE ${name} gauge\n`);
		expect(body).toMatch(new RegExp(`^${name}(?:\\{[^}]*\\})? [0-9]+(?:\\.[0-9]+)?$`, "m"));
	}
});

test("refuses a scrape without credentials", async () => {
	stubNoSession();

	const response = await scrape();

	expect(response.status).toBe(401);
	expect(await response.json()).toMatchObject({ statusCode: 401, code: "metrics.unauthorized" });
});

test("refuses a non-admin session", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const response = await scrape(tokenHeaders("Bearer user-session"));

	expect(response.status).toBe(401);
	expect(await response.json()).toMatchObject({ statusCode: 401, code: "metrics.unauthorized" });
});

test("accepts an admin session without a metrics token", async () => {
	env.METRICS_TOKEN = undefined;
	stubs.push(stubSignedInSession("admin-1", "admin"));

	const response = await scrape(tokenHeaders("Bearer admin-session"));

	expect(response.status).toBe(200);
	expect(await response.text()).toContain("# TYPE reelvault_build_info gauge\n");
});

test("refuses a read-only API key acting as an administrator", async () => {
	env.METRICS_TOKEN = undefined;
	stubs.push(
		stubMethod(sessionResolver, "fromApiKey", () =>
			Promise.resolve({
				user: { id: "admin-1", role: "admin" },
				session: null,
				profile: null,
				apiKey: { id: "key-1", scope: "read_only" },
			}),
		),
	);

	const response = await scrape({ "x-api-key": "rv_read-only-key" });

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ statusCode: 403, code: "api_key.read_only" });
});

test("refuses an administrator acting through a profile whose policy locks switching", async () => {
	env.METRICS_TOKEN = undefined;
	profilesRepository.invalidateCached("profile-locked");
	await insertUsers(db.client(), { id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });
	await insertProfilePolicies(db.client(), { id: "policy-lock", name: "Locked", rules: { "profiles.lockSwitching": true } });
	await insertProfiles(db.client(), { id: "profile-locked", userId: "admin-1", name: "Kiosk", policyId: "policy-lock" });
	stubs.push(stubSignedInSession("admin-1", "admin"));

	const response = await scrape({ ...tokenHeaders("Bearer admin-session"), "x-profile-id": "profile-locked" });

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "auth.admin_profile_restricted" });
});

test("accepts the configured bearer token and refuses a different one", async () => {
	stubNoSession();

	const accepted = await scrape(tokenHeaders());
	const refused = await scrape(tokenHeaders("Bearer wrong-token-value"));

	expect(accepted.status).toBe(200);
	expect(await accepted.text()).toContain("reelvault_build_info{");
	expect(refused.status).toBe(401);
	expect(await refused.json()).toMatchObject({ statusCode: 401, code: "metrics.unauthorized" });
});

test("does not accept a bearer token when METRICS_TOKEN is unset", async () => {
	env.METRICS_TOKEN = undefined;
	stubNoSession();

	const response = await scrape(tokenHeaders());

	expect(response.status).toBe(401);
	expect(await response.json()).toMatchObject({ statusCode: 401, code: "metrics.unauthorized" });
});
