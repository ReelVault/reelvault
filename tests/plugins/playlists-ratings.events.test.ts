import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { defaultListService } from "@/services/playlists/default-list.service";
import { userRatingsService } from "@/services/users/ratings/user-ratings.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";

import { insertMetadata, selectPlaylists } from "../helpers/rows.fixture";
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

interface PlaylistChange {
	profileId: string;
	playlistId: string;
	metadataIds: string[];
	action: string;
}

/** Collects the playlist events the test triggers, in the order they were published. */
function observePlaylists(): PlaylistChange[] {
	const received: PlaylistChange[] = [];
	unsubscribers.push(
		pluginEventBus.on("event-observer", "playlist.changed", (payload) => {
			received.push({
				profileId: payload.profileId,
				playlistId: payload.playlistId,
				metadataIds: [...payload.metadataIds],
				action: payload.action,
			});
		}),
	);

	return received;
}

/** The id of the profile's system default list, read from the stored row. */
async function defaultListId(): Promise<string> {
	const row = (await selectPlaylists(db.client())).find((playlist) => playlist.kind === "watchlist");
	if (!row) throw new Error("default list was not created");

	return row.id;
}

describe("playlist.changed event", () => {
	it("announces a title added to the default list", async () => {
		const received = observePlaylists();

		await defaultListService.add("profile-1", "meta-1");
		await waitFor(() => received.length === 1);

		expect(received).toEqual([{ profileId: "profile-1", playlistId: await defaultListId(), metadataIds: ["meta-1"], action: "added" }]);
	});

	it("announces a title removed from the default list", async () => {
		await defaultListService.add("profile-1", "meta-1");
		const received = observePlaylists();

		await defaultListService.remove("profile-1", "meta-1");
		await waitFor(() => received.length === 1);

		expect(received).toEqual([{ profileId: "profile-1", playlistId: await defaultListId(), metadataIds: ["meta-1"], action: "removed" }]);
	});

	it("announces the titles bulk adds and removes on the default list", async () => {
		await defaultListService.add("profile-1", "meta-2");
		const received = observePlaylists();

		await defaultListService.bulkAdd("profile-1", ["meta-1"]);
		await defaultListService.bulkRemove("profile-1", ["meta-2"]);
		await waitFor(() => received.length === 2);

		const playlistId = await defaultListId();
		expect(received).toEqual([
			{ profileId: "profile-1", playlistId, metadataIds: ["meta-1"], action: "added" },
			{ profileId: "profile-1", playlistId, metadataIds: ["meta-2"], action: "removed" },
		]);
	});

	it("announces a cleared default list with every removed title", async () => {
		await defaultListService.add("profile-1", "meta-1");
		const received = observePlaylists();

		await defaultListService.clear("profile-1");
		await waitFor(() => received.length === 1);

		expect(received).toEqual([{ profileId: "profile-1", playlistId: await defaultListId(), metadataIds: ["meta-1"], action: "cleared" }]);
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

		await userRatingsService.rate({ metadataId: "meta-1", rating: 2 }, "profile-1");
		await waitFor(() => received.length === 1);

		expect(received).toEqual([{ profileId: "profile-1", metadataId: "meta-1", rating: 2 }]);
	});

	it("announces a deleted rating with no bucket", async () => {
		await userRatingsService.rate({ metadataId: "meta-1", rating: 2 }, "profile-1");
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
