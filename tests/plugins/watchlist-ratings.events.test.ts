import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { userRatingsService } from "@/services/users/ratings/user-ratings.service";
import { watchlistService } from "@/services/users/watchlist/watchlist.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { insertMetadata } from "../helpers/rows.fixture";
import { useTestDatabase } from "../helpers/test-database.helper";
import { waitFor } from "../helpers/wait.helper";

const db = useTestDatabase();
const unsubscribers: Array<() => void> = [];

beforeEach(async () => {
	const client = db.client();
	await client.insert(schema.users).values({ id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true });
	await client.insert(schema.profiles).values({ id: "profile-1", userId: "user-1", name: "Default" });
	await insertMetadata(client, [
		{ id: "meta-1", stableKey: "meta-1", title: "First", type: "movie", releaseDate: "2020-01-01" },
		{ id: "meta-2", stableKey: "meta-2", title: "Second", type: "movie", releaseDate: "2021-01-01" },
	]);
});

afterEach(() => {
	for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
});

interface WatchlistChange {
	profileId: string;
	metadataIds: string[];
	action: string;
}

/** Collects the watchlist events the test triggers, in the order they were published. */
function observeWatchlist(): WatchlistChange[] {
	const received: WatchlistChange[] = [];
	unsubscribers.push(
		pluginEventBus.on("event-observer", "watchlist.changed", (payload) => {
			received.push({ profileId: payload.profileId, metadataIds: [...payload.metadataIds], action: payload.action });
		}),
	);

	return received;
}

describe("watchlist.changed event", () => {
	it("announces a title added to the watchlist", async () => {
		const received = observeWatchlist();

		await watchlistService.add("meta-1", "profile-1");
		await waitFor(() => received.length === 1);

		expect(received).toEqual([{ profileId: "profile-1", metadataIds: ["meta-1"], action: "added" }]);
	});

	it("announces a title removed from the watchlist", async () => {
		await watchlistService.add("meta-1", "profile-1");
		const received = observeWatchlist();

		await watchlistService.remove("meta-1", "profile-1");
		await waitFor(() => received.length === 1);

		expect(received).toEqual([{ profileId: "profile-1", metadataIds: ["meta-1"], action: "removed" }]);
	});

	it("announces the titles a bulk update added and removed", async () => {
		await watchlistService.add("meta-2", "profile-1");
		const received = observeWatchlist();

		await watchlistService.bulkUpdate({ add: ["meta-1"], remove: ["meta-2"] }, "profile-1");
		await waitFor(() => received.length === 2);

		expect(received).toEqual([
			{ profileId: "profile-1", metadataIds: ["meta-1"], action: "added" },
			{ profileId: "profile-1", metadataIds: ["meta-2"], action: "removed" },
		]);
	});

	it("announces a cleared watchlist with every removed title", async () => {
		await watchlistService.add("meta-1", "profile-1");
		const received = observeWatchlist();

		await watchlistService.clear("profile-1");
		await waitFor(() => received.length === 1);

		expect(received).toEqual([{ profileId: "profile-1", metadataIds: ["meta-1"], action: "cleared" }]);
	});
});

describe("rating.changed event", () => {
	it("announces a rating with the bucket it was stored under", async () => {
		const received: Array<{ profileId: string; metadataId: string; rating: number | null }> = [];
		unsubscribers.push(
			pluginEventBus.on("event-observer", "rating.changed", (payload) => {
				received.push({ profileId: payload.profileId, metadataId: payload.metadataId, rating: payload.rating });
			}),
		);

		await userRatingsService.rate({ metadataId: "meta-1", ratingValue: 8 }, "profile-1");
		await waitFor(() => received.length === 1);

		expect(received).toEqual([{ profileId: "profile-1", metadataId: "meta-1", rating: 2 }]);
	});

	it("announces a deleted rating with no rating value", async () => {
		await userRatingsService.rate({ metadataId: "meta-1", ratingValue: 8 }, "profile-1");
		const received: Array<{ profileId: string; metadataId: string; rating: number | null }> = [];
		unsubscribers.push(
			pluginEventBus.on("event-observer", "rating.changed", (payload) => {
				received.push({ profileId: payload.profileId, metadataId: payload.metadataId, rating: payload.rating });
			}),
		);

		await userRatingsService.delete("meta-1", "profile-1");
		await waitFor(() => received.length === 1);

		expect(received).toEqual([{ profileId: "profile-1", metadataId: "meta-1", rating: null }]);
	});
});
