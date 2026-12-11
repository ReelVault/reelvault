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
	test("hydrated items carry the title even when the request projects the list fields", async () => {
		await seedProfileWithTitles(["metadata-1"]);
		await watchlistService.toggle({ metadataId: "metadata-1" }, "profile-1");

		const result = await watchlistService.getAll({ fields: "id,metadataId,createdAt", hydrate: true }, "profile-1");

		// The hydrated branch requires profileId/updatedAt — a projection would 400 the response.
		expect(result.data).toEqual([
			expect.objectContaining({
				profileId: "profile-1",
				metadataId: "metadata-1",
				metadata: expect.objectContaining({ id: "metadata-1", title: "Title metadata-1" }),
			}),
		]);
	});

	test("hydrated responses satisfy the response union schema", async () => {
		// The route validates against this union — a projection that drops
		// profileId/updatedAt used to fail response validation with a cryptic 400.
		await seedProfileWithTitles(["metadata-1"]);
		await watchlistService.toggle({ metadataId: "metadata-1" }, "profile-1");

		const result = await watchlistService.getAll({ fields: "id,metadataId,createdAt", hydrate: true }, "profile-1");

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

describe("WatchlistService toggle", () => {
	test("an unknown title is a 404, not an FK violation", async () => {
		await seedProfileWithTitles([]);

		await expect(watchlistService.toggle({ metadataId: "metadata-missing" }, "profile-1")).rejects.toMatchObject({
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "metadata-missing" },
		});
		expect(await watchlistMetadataIds()).toEqual([]);
	});
});

describe("WatchlistService bulk update and clear", () => {
	test("adds the catalog titles once and removes the listed ones in one batch", async () => {
		await seedProfileWithTitles(["metadata-1", "metadata-2", "metadata-3"]);
		await watchlistService.toggle({ metadataId: "metadata-3" }, "profile-1");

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

	test("toggling a title above the ceiling is refused and stores nothing", async () => {
		await expect(watchlistService.toggle({ metadataId: "movie-r" }, "profile-kids")).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "movie-r" },
		});
		expect(await watchlistMetadataIds()).toEqual([]);
	});

	test("a title the ceiling now hides can still be toggled off the watchlist", async () => {
		await insertWatchlist(db.client(), { profileId: "profile-kids", metadataId: "movie-r" });

		expect(await watchlistService.toggle({ metadataId: "movie-r" }, "profile-kids")).toEqual({ added: false });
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
		await watchlistService.toggle({ metadataId: "movie-g" }, "profile-kids");

		expect(await watchlistMetadataIds()).toEqual(["movie-g", "movie-padded-pg"]);
	});

	test("an unrestricted profile stores a title above the kids ceiling", async () => {
		await watchlistService.add("movie-r", "profile-adult");

		expect(await watchlistMetadataIds()).toEqual(["movie-r"]);
	});
});
