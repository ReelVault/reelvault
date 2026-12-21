import { afterEach, expect, setSystemTime, test } from "bun:test";

import { DAY, HOUR } from "@/config/server/server.constants";
import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { insertWatchedHistory } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { createPreMajorChecklistService } from "./pre-major-checklist.service";

const db = useTestDatabase();
const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const DISK = { usedGb: 40, totalGb: 100, percent: 40 };

function serviceWith(options?: {
	backups?: Array<{ createdAt: string; manifestStatus: "valid" | "legacy" | "invalid" }>;
	activeStreams?: number;
	pendingMigrations?: number;
	counts?: { libraries: number; mediaFiles: number; titles: number; watchedHistory: number };
}) {
	return createPreMajorChecklistService({
		listBackups: async () => options?.backups ?? [{ createdAt: new Date(NOW - HOUR).toISOString(), manifestStatus: "valid" }],
		countActiveStreams: () => options?.activeStreams ?? 0,
		countPendingMigrations: async () => options?.pendingMigrations ?? 0,
		countCatalogRows: async () => options?.counts ?? { libraries: 2, mediaFiles: 12, titles: 7, watchedHistory: 31 },
		diskSnapshot: () => DISK,
		now: () => new Date(NOW),
	});
}

afterEach(() => {
	setSystemTime();
});

test("is ready with a fresh verified backup and no streams or migrations", async () => {
	setSystemTime(new Date(NOW));

	const checklist = await serviceWith().getChecklist();

	expect(checklist.ready).toBe(true);
	expect(checklist.blockingReasons).toEqual([]);
	expect(checklist.items.backup).toEqual({
		code: "backup",
		status: "ok",
		details: {
			lastVerifiedAt: new Date(NOW - HOUR).toISOString(),
			ageHours: 1,
			maxAgeHours: 168,
			validBackups: 1,
		},
	});
	expect(checklist.items.activeStreams).toEqual({ code: "active_streams", status: "ok", details: { count: 0 } });
	expect(checklist.items.pendingMigrations).toEqual({ code: "pending_migrations", status: "ok", details: { count: 0 } });
	expect(checklist.items.diskSpace).toEqual({ code: "disk_space", status: "ok", details: DISK });
});

test("blocks while streams are active and reports how many", async () => {
	setSystemTime(new Date(NOW));

	const checklist = await serviceWith({ activeStreams: 3 }).getChecklist();

	expect(checklist.ready).toBe(false);
	expect(checklist.blockingReasons).toEqual(["active_streams"]);
	expect(checklist.items.activeStreams).toEqual({ code: "active_streams", status: "blocked", details: { count: 3 } });
});

test("blocks with a stale verified backup and reports its age", async () => {
	setSystemTime(new Date(NOW));

	const checklist = await serviceWith({
		backups: [{ createdAt: new Date(NOW - 8 * DAY).toISOString(), manifestStatus: "valid" }],
	}).getChecklist();

	expect(checklist.ready).toBe(false);
	expect(checklist.blockingReasons).toEqual(["backup_stale"]);
	expect(checklist.items.backup).toMatchObject({ status: "blocked", details: { ageHours: 192 } });
});

test("blocks when backups exist but none carries a valid manifest", async () => {
	setSystemTime(new Date(NOW));

	const checklist = await serviceWith({
		backups: [{ createdAt: new Date(NOW - HOUR).toISOString(), manifestStatus: "invalid" }],
	}).getChecklist();

	expect(checklist.blockingReasons).toEqual(["backup_invalid"]);
	expect(checklist.items.backup).toMatchObject({ status: "blocked", details: { lastVerifiedAt: null, validBackups: 0 } });
});

test("blocks when no backup exists", async () => {
	setSystemTime(new Date(NOW));

	const checklist = await serviceWith({ backups: [] }).getChecklist();

	expect(checklist.blockingReasons).toEqual(["backup_missing"]);
});

test("blocks on pending migrations", async () => {
	setSystemTime(new Date(NOW));

	const checklist = await serviceWith({ pendingMigrations: 2 }).getChecklist();

	expect(checklist.ready).toBe(false);
	expect(checklist.blockingReasons).toEqual(["pending_migrations"]);
	expect(checklist.items.pendingMigrations).toEqual({ code: "pending_migrations", status: "blocked", details: { count: 2 } });
});

test("catalog and history counts come from the seeded rows, without their paths", async () => {
	setSystemTime(new Date(NOW));
	const client = db.client();
	const secretPath = "/secret/library/private-movie.mkv";
	const mediaFileId = await insertMovieMediaFile(client, secretPath, "checklist-movie");
	await client.insert(schema.libraries).values({ name: "Checklist Shows", type: "tv_shows" });
	const [user] = await client
		.insert(schema.users)
		.values({ id: "checklist-user", name: "checklist-user", email: "checklist@example.com", emailVerified: true, role: "user" })
		.returning({ id: schema.users.id });
	if (!user) throw new Error("Expected the seeded user");
	const [profile] = await client
		.insert(schema.profiles)
		.values({ userId: user.id, name: "checklist-profile" })
		.returning({ id: schema.profiles.id });
	if (!profile) throw new Error("Expected the seeded profile");
	await insertWatchedHistory(client, [
		{ mediaFileId, profileId: profile.id, watchedAt: new Date(NOW - 3 * DAY) },
		{ mediaFileId, profileId: profile.id, watchedAt: new Date(NOW - 2 * DAY) },
		{ mediaFileId, profileId: profile.id, watchedAt: new Date(NOW - DAY) },
	]);
	const service = createPreMajorChecklistService({
		listBackups: async () => [{ createdAt: new Date(NOW - HOUR).toISOString(), manifestStatus: "valid" }],
		countActiveStreams: () => 0,
		countPendingMigrations: async () => 0,
		diskSnapshot: () => DISK,
		now: () => new Date(NOW),
	});

	const checklist = await service.getChecklist();

	expect(checklist.items.counts.details).toEqual({ libraries: 2, mediaFiles: 1, titles: 1 });
	expect(checklist.items.watchedHistory).toEqual({ code: "watched_history", status: "ok", details: { count: 3 } });
	expect(JSON.stringify(checklist)).not.toContain(secretPath);
});
