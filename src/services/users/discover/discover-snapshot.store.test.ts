import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearRecommendationFeatureStats } from "@/repositories/users/discover/recommendation-census.reader";
import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { insertGenres, insertProfiles, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { DiscoverSnapshotStore, weighDiscoverSnapshot } from "./discover-snapshot.store";
import { DISCOVER_SNAPSHOT_INACTIVE_TTL_MS, DISCOVER_SNAPSHOT_MAX_BYTES, DISCOVER_SNAPSHOT_PREFIX } from "./discover-snapshot.types";
import { buildDiscoverFullView } from "./discover-view.builder";

const TITLE_PATTERN = /"title":"[^"]*"/;

const db = useTestDatabase();
let directory = "";
let store: DiscoverSnapshotStore;

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "rv-snapshot-store-"));
	store = new DiscoverSnapshotStore(() => directory);
	clearRecommendationFeatureStats();
	const client = db.client();
	await insertUsers(client, [
		{ id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true },
		{ id: "user-2", name: "Other", email: "other@example.com", emailVerified: true },
	]);
	await insertProfiles(client, [
		{ id: "profile-1", userId: "user-1", name: "Viewer" },
		{ id: "profile-2", userId: "user-2", name: "Other" },
	]);
	const mediaFileId = await insertMovieMediaFile(client, "/media/meta-a.mkv", "meta-a");
	await insertGenres(client, { id: "genre-drama", stableKey: "genre-drama", name: "Drama" });
	await client.insert(schema.metadataGenres).values({ metadataId: "meta-a", genreId: "genre-drama" });
	await client.insert(schema.watchedHistory).values({
		id: "watch-1",
		mediaFileId,
		profileId: "profile-1",
		durationWatched: 120,
		isFullWatch: true,
		watchedAt: new Date(),
		createdAt: new Date(),
		updatedAt: new Date(),
	});
});

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
	setSystemTime();
});

function snapshotPath(profileId: string): string {
	const file = readdirSync(directory).find((name) => name.startsWith(DISCOVER_SNAPSHOT_PREFIX));
	if (!file) throw new Error(`No snapshot file for ${profileId}`);

	return join(directory, file);
}

// Test-local copy of the on-disk date tagging, so the expected envelope bytes
// below are built from the persisted format rather than the store's serializer.
function snapshotEnvelopeDateReplacer(this: Record<string, unknown>, key: string, value: unknown): unknown {
	const original = this[key];

	return original instanceof Date ? { __rvDiscoverDate: original.toISOString() } : value;
}

describe("DiscoverSnapshotStore", () => {
	test("round-trips a full view and keeps Date values as Dates", async () => {
		const view = await buildDiscoverFullView("profile-1");
		const createdAt = new Date("2026-01-02T03:04:05.000Z");
		const withDates = {
			...view,
			recentlyAddedMovies: view.recentlyAddedMovies.map((item) => ({ ...item, createdAt })),
		};
		await store.put("profile-1", withDates);

		const reloaded = await new DiscoverSnapshotStore(() => directory).get("profile-1");
		expect(reloaded?.view.recentlyAddedMovies.map((item) => item.id)).toEqual(["meta-a"]);
		expect(reloaded?.view.recentlyAddedMovies[0]?.createdAt).toBeInstanceOf(Date);
		expect(reloaded?.view.recentlyAddedMovies[0]?.createdAt?.toISOString()).toBe("2026-01-02T03:04:05.000Z");
		expect(reloaded?.stale).toBe(false);
	});

	test("writes envelope bytes identical to the stringified envelope and reads them back with Dates intact", async () => {
		const view = await buildDiscoverFullView("profile-1");
		const createdAt = new Date("2026-01-02T03:04:05.000Z");
		const withDates = {
			...view,
			recentlyAddedMovies: view.recentlyAddedMovies.map((item) => ({ ...item, createdAt })),
		};
		const generatedAt = new Date("2026-02-03T04:05:06.000Z").getTime();
		setSystemTime(new Date(generatedAt));
		await store.put("profile-1", withDates, false, generatedAt);

		const raw = await Bun.file(snapshotPath("profile-1")).text();
		const checksum = createHash("sha256").update(JSON.stringify(withDates, snapshotEnvelopeDateReplacer)).digest("hex");
		const expectedBody = JSON.stringify(
			{
				version: 4,
				profileId: "profile-1",
				generatedAt: "2026-02-03T04:05:06.000Z",
				checksum,
				dirty: false,
				view: withDates,
			},
			snapshotEnvelopeDateReplacer,
		);
		expect(raw).toBe(expectedBody);

		const coldStore = new DiscoverSnapshotStore(() => directory);
		const reloaded = await coldStore.get("profile-1");
		expect(reloaded?.view.recentlyAddedMovies.map((item) => item.id)).toEqual(["meta-a"]);
		expect(reloaded?.view.recentlyAddedMovies[0]?.createdAt).toBeInstanceOf(Date);
		expect(reloaded?.view.recentlyAddedMovies[0]?.createdAt?.toISOString()).toBe("2026-01-02T03:04:05.000Z");
		expect(reloaded?.generatedAt).toBe(generatedAt);
		expect(reloaded?.stale).toBe(false);

		const warm = await coldStore.get("profile-1");
		expect(warm && Object.keys(warm).toSorted()).toEqual(["generatedAt", "stale", "view"]);
	});

	test("writes one atomic file with no leftover temp file", async () => {
		const view = await buildDiscoverFullView("profile-1");
		await store.put("profile-1", view);

		const names = readdirSync(directory);
		expect(names).toHaveLength(1);
		expect(names[0]?.startsWith(DISCOVER_SNAPSHOT_PREFIX)).toBe(true);
		expect(names[0]?.endsWith(".json")).toBe(true);
	});

	test("treats a corrupt file as a miss instead of failing the read", async () => {
		const view = await buildDiscoverFullView("profile-1");
		await store.put("profile-1", view);
		writeFileSync(snapshotPath("profile-1"), "{ not json");

		expect(await new DiscoverSnapshotStore(() => directory).get("profile-1")).toBeNull();
	});

	test("rejects a snapshot whose payload no longer matches its checksum", async () => {
		const view = await buildDiscoverFullView("profile-1");
		await store.put("profile-1", view);
		const path = snapshotPath("profile-1");
		const raw = await Bun.file(path).text();
		const tampered = raw.replace(TITLE_PATTERN, '"title":"tampered"');
		expect(tampered).not.toBe(raw);
		writeFileSync(path, tampered);

		expect(await new DiscoverSnapshotStore(() => directory).get("profile-1")).toBeNull();
	});

	test("keeps every snapshot file at or below one MiB", async () => {
		const view = await buildDiscoverFullView("profile-1");
		const oversized = {
			...view,
			recentlyAddedMovies: view.recentlyAddedMovies.map((item) => ({ ...item, overview: "x".repeat(2 * 1024 * 1024) })),
		};
		await store.put("profile-1", oversized);

		expect(statSync(snapshotPath("profile-1")).size).toBeLessThanOrEqual(DISCOVER_SNAPSHOT_MAX_BYTES);
	});

	test("prunes files of profiles that no longer have activity", async () => {
		const view = await buildDiscoverFullView("profile-1");
		await store.put("profile-1", view);
		await store.put("profile-2", view);

		const pruned = await store.prune(["profile-1"]);

		expect(pruned).toBe(1);
		expect(await store.get("profile-1")).not.toBeNull();
		expect(readdirSync(directory)).toHaveLength(1);
	});
});

describe("DiscoverSnapshotStore pruning", () => {
	test("keeps a stale snapshot while its profile is still active", async () => {
		const now = new Date("2026-02-01T00:00:00.000Z").getTime();
		setSystemTime(new Date(now));
		const view = await buildDiscoverFullView("profile-1");
		await store.put("profile-1", view, false, now - DISCOVER_SNAPSHOT_INACTIVE_TTL_MS - 1);
		store.markStale("profile-1");

		await store.prune(["profile-1"]);

		expect(store.agesMs()).toEqual([DISCOVER_SNAPSHOT_INACTIVE_TTL_MS + 1]);
	});

	test("sweeps snapshots of inactive profiles that are dirty or past the inactive TTL", async () => {
		const now = new Date("2026-02-01T00:00:00.000Z").getTime();
		setSystemTime(new Date(now));
		const view = await buildDiscoverFullView("profile-1");
		await store.put("profile-1", view, false, now);
		await store.put("profile-2", view, false, now);
		await store.put("deleted-profile", view, false, now - DISCOVER_SNAPSHOT_INACTIVE_TTL_MS - 1);
		store.markStale("profile-2");

		const pruned = await store.prune(["profile-1"]);

		expect(pruned).toBe(2);
		expect(await store.get("profile-1")).toMatchObject({ stale: false });
		expect(await store.get("profile-2")).toBeNull();
		expect(await store.get("deleted-profile")).toBeNull();
	});

	test("keeps a fresh snapshot for a profile absent from the active set", async () => {
		const now = new Date("2026-02-01T00:00:00.000Z").getTime();
		setSystemTime(new Date(now));
		const view = await buildDiscoverFullView("profile-1");
		await store.put("profile-1", view, false, now);
		await store.put("profile-2", view, false, now);

		await store.prune(["profile-1"]);

		expect((await store.get("profile-2"))?.stale).toBe(false);
	});

	test("evicts the oldest snapshot once the in-memory byte cap is exceeded", async () => {
		const now = new Date("2026-01-01T00:00:00.000Z").getTime();
		setSystemTime(new Date(now));
		const view = await buildDiscoverFullView("profile-1");
		const enlarged = {
			...view,
			recentlyAddedMovies: view.recentlyAddedMovies.map((item) => ({ ...item, overview: "x".repeat(20_000) })),
		};
		const capped = new DiscoverSnapshotStore(() => directory, { maxWeight: 1000, maxSize: -1 });
		await capped.put("profile-1", enlarged, false, now - 10_000);
		await capped.put("profile-2", enlarged, false, now - 5_000);

		// The one title grows by 20,000 serialized bytes and three times as much heap.
		const bigger = {
			...enlarged,
			recentlyAddedMovies: enlarged.recentlyAddedMovies.map((item) => ({ ...item, overview: "x".repeat(40_000) })),
		};
		expect(weighDiscoverSnapshot(bigger) - weighDiscoverSnapshot(enlarged)).toBe(60_000);
		expect(capped.agesMs()).toEqual([5_000]);
	});
});
