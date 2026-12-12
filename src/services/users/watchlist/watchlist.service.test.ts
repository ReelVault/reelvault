import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { HydratedWatchlistItemSchema, PaginatedResponseSchema } from "@reelvault/sdk/common";
import { Value } from "@sinclair/typebox/value";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { clearPolicyState, insertPolicyProfiles } from "../../../../tests/helpers/kids-policy.fixture";
import { insertMetadata, insertProfiles, insertUsers, insertWatchlist, selectWatchlist } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { watchlistService } from "./watchlist.service";

const db = useTestDatabase();

async function seedProfileWithTitles(titleIds: string[]): Promise<void> {
	const client = db.client();
	await insertUsers(client, { id: "user-1", name: "User", email: "user@example.com", emailVerified: true });
	await insertProfiles(client, { id: "profile-1", userId: "user-1", name: "Default" });
	for (const id of titleIds) {
		await insertMetadata(client, { id, stableKey: id, title: `Title ${id}`, type: "movie", releaseDate: "2020-01-01" });
	}
}

async function watchlistMetadataIds(): Promise<string[]> {
	const rows = await selectWatchlist(db.client());

	return rows.map((row) => row.metadataId).toSorted();
}

describe("WatchlistService getAll", () => {
	test("a hydrated watchlist projects the card to the requested fields while the row stays complete", async () => {
		await seedProfileWithTitles(["metadata-1"]);
		await watchlistService.add("metadata-1", "profile-1");

		const result = await watchlistService.getAll({ fields: "id,title", hydrate: true }, "profile-1");
		const [item] = result.data;
		const metadata = item && "metadata" in item ? item.metadata : undefined;

		// The row stays full in hydrate mode — `fields` projects the card only.
		expect(metadata).toEqual({ id: "metadata-1", title: "Title metadata-1" });
		expect(Object.keys(metadata ?? {}).toSorted()).toEqual(["id", "title"]);
		expect(Object.keys(item ?? {}).toSorted()).toEqual(["createdAt", "id", "metadata", "metadataId", "profileId", "updatedAt"]);
		expect(item).toEqual(
			expect.objectContaining({
				profileId: "profile-1",
				metadataId: "metadata-1",
			}),
		);
	});

	test("a non-hydrated watchlist page projects each row to the requested fields", async () => {
		await seedProfileWithTitles(["metadata-1", "metadata-2"]);
		const stamp = new Date("2026-01-01T00:00:00.000Z");
		await insertWatchlist(db.client(), [
			{ id: "wl-1", profileId: "profile-1", metadataId: "metadata-1", createdAt: stamp, updatedAt: stamp },
			{ id: "wl-2", profileId: "profile-1", metadataId: "metadata-2", createdAt: stamp, updatedAt: stamp },
		]);

		const result = await watchlistService.getAll({ fields: "id,metadataId" }, "profile-1");

		const rows = result.data.map((item) => ({ id: item.id, metadataId: item.metadataId })).toSorted((a, b) => a.id.localeCompare(b.id));
		expect(rows).toEqual([
			{ id: "wl-1", metadataId: "metadata-1" },
			{ id: "wl-2", metadataId: "metadata-2" },
		]);
		expect(Object.keys(result.data[0] ?? {}).toSorted()).toEqual(["id", "metadataId"]);
	});

	test("an empty watchlist page with fields returns no rows", async () => {
		await seedProfileWithTitles([]);

		const result = await watchlistService.getAll({ fields: "id,metadataId" }, "profile-1");

		expect(result.data).toEqual([]);
	});

	test("a hydrated watchlist without fields returns the full card", async () => {
		// The route validates against this union — a projection that drops
		// profileId/updatedAt used to fail response validation with a cryptic 400.
		await seedProfileWithTitles(["metadata-1"]);
		await watchlistService.add("metadata-1", "profile-1");

		const result = await watchlistService.getAll({ hydrate: true }, "profile-1");

		expect(result.data).toEqual([
			expect.objectContaining({
				profileId: "profile-1",
				metadataId: "metadata-1",
				metadata: expect.objectContaining({
					id: "metadata-1",
					title: "Title metadata-1",
					type: "movie",
					releaseDate: "2020-01-01",
					stableKey: "metadata-1",
				}),
			}),
		]);
		expect(Value.Check(PaginatedResponseSchema(HydratedWatchlistItemSchema), result)).toBeTrue();
	});
});

describe("WatchlistService add and status checks", () => {
	test("adding a title reports it as added and stores the row", async () => {
		await seedProfileWithTitles(["metadata-1"]);

		expect(await watchlistService.add("metadata-1", "profile-1")).toEqual({ success: true, added: true });
		expect(await watchlistMetadataIds()).toEqual(["metadata-1"]);
	});

	test("status checks are capped at 500 ids", async () => {
		await seedProfileWithTitles([]);
		const ids = Array.from({ length: 501 }, (_, index) => `metadata-${index}`);

		const { statuses } = await watchlistService.getStatuses(ids, "profile-1");

		expect(statuses).toHaveLength(500);
		expect(statuses[0]).toEqual({ metadataId: "metadata-0", inWatchlist: false });
	});
});

describe("WatchlistService add", () => {
	test("an unknown title is a 404, not an FK violation", async () => {
		await seedProfileWithTitles([]);

		await expect(watchlistService.add("metadata-missing", "profile-1")).rejects.toMatchObject({
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "metadata-missing" },
		});
		expect(await watchlistMetadataIds()).toEqual([]);
	});
});

describe("WatchlistService bulk update and clear", () => {
	test("adds the catalog titles once and removes the listed ones in one batch", async () => {
		await seedProfileWithTitles(["metadata-1", "metadata-2", "metadata-3"]);
		await watchlistService.add("metadata-3", "profile-1");

		const result = await watchlistService.bulkUpdate(
			{ add: ["metadata-1", "metadata-2", "metadata-1"], remove: ["metadata-3"] },
			"profile-1",
		);

		expect(result).toEqual({ success: true, added: 2, removed: 1 });
		expect(await watchlistMetadataIds()).toEqual(["metadata-1", "metadata-2"]);
	});

	test("refuses the whole batch when one title is missing from the catalog", async () => {
		await seedProfileWithTitles(["metadata-1"]);

		await expect(watchlistService.bulkUpdate({ add: ["metadata-1", "metadata-missing"] }, "profile-1")).rejects.toMatchObject({
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "metadata-missing" },
		});
		expect(await watchlistMetadataIds()).toEqual([]);
	});

	test("rejects a title that is both added and removed, and changes nothing", async () => {
		await seedProfileWithTitles(["metadata-1"]);

		await expect(watchlistService.bulkUpdate({ add: ["metadata-1"], remove: ["metadata-1"] }, "profile-1")).rejects.toMatchObject({
			code: "watchlist.bulk_conflict",
		});
		expect(await watchlistMetadataIds()).toEqual([]);
	});

	test("clearing announces every removed title", async () => {
		await seedProfileWithTitles(["metadata-1", "metadata-2"]);
		await watchlistService.bulkUpdate({ add: ["metadata-1", "metadata-2"] }, "profile-1");
		const cleared: string[][] = [];
		const unsubscribe = pluginEventBus.on("watchlist-observer", "watchlist.changed", (payload) => {
			if (payload.action === "cleared") cleared.push(payload.metadataIds);
		});

		try {
			expect(await watchlistService.clear("profile-1")).toEqual({ success: true, removed: 2 });
			await waitFor(() => cleared.length === 1);
		} finally {
			unsubscribe();
		}

		expect(cleared).toEqual([["metadata-1", "metadata-2"]]);
		expect(await watchlistMetadataIds()).toEqual([]);
	});
});

describe("WatchlistService rating ceiling", () => {
	beforeEach(async () => {
		await insertPolicyProfiles(db.client());
		await insertMetadata(db.client(), [
			{ id: "movie-g", stableKey: "movie-g", title: "G", type: "movie", releaseDate: "2020-01-01", contentRating: "G" },
			{ id: "movie-padded-pg", stableKey: "movie-padded-pg", title: "PG", type: "movie", releaseDate: "2020-01-01", contentRating: " PG " },
			{ id: "movie-r", stableKey: "movie-r", title: "R", type: "movie", releaseDate: "2020-01-01", contentRating: "R" },
		]);
	});

	afterEach(clearPolicyState);

	test("adding a title above the ceiling is refused and stores nothing", async () => {
		await expect(watchlistService.add("movie-r", "profile-kids")).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "movie-r" },
		});
		expect(await watchlistMetadataIds()).toEqual([]);
	});

	test("a title the ceiling now hides can still be taken off the watchlist", async () => {
		await insertWatchlist(db.client(), { profileId: "profile-kids", metadataId: "movie-r" });

		await watchlistService.remove("movie-r", "profile-kids");
		expect(await watchlistMetadataIds()).toEqual([]);
	});

	test("a bulk add is refused whole when one title is above the ceiling", async () => {
		await expect(watchlistService.bulkUpdate({ add: ["movie-g", "movie-r"] }, "profile-kids")).rejects.toMatchObject({
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "movie-r" },
		});
		expect(await watchlistMetadataIds()).toEqual([]);
	});

	test("a restricted profile stores an allowed title, including a padded rating", async () => {
		await watchlistService.add("movie-padded-pg", "profile-kids");
		await watchlistService.add("movie-g", "profile-kids");

		expect(await watchlistMetadataIds()).toEqual(["movie-g", "movie-padded-pg"]);
	});

	test("an unrestricted profile stores a title above the kids ceiling", async () => {
		await watchlistService.add("movie-r", "profile-adult");

		expect(await watchlistMetadataIds()).toEqual(["movie-r"]);
	});
});
