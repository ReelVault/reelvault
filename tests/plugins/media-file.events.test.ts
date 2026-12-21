import { describe, expect, it } from "bun:test";

import { reassign } from "@/services/media/media-files/maintenance/reassign.service";
import { deleteOne } from "@/services/media/media-files/maintenance/remove.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";

import { insertMovieMediaFile } from "../helpers/media.fixture";
import { useTestDatabase } from "../helpers/test-database.helper";
import { waitFor } from "../helpers/wait.helper";

const db = useTestDatabase();

describe("media file maintenance events", () => {
	it("announces a reassigned file with the title it left and the title it joined", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/movies/wrong.mkv", "wrong-title");
		await insertMovieMediaFile(db.client(), "/movies/right.mkv", "right-title");
		const received: Array<{ mediaFileId: string; fromMetadataId: string | null; toMetadataId: string }> = [];
		const unsubscribe = pluginEventBus.on("event-observer", "media.file.reassigned", (payload) => {
			received.push({ mediaFileId: payload.mediaFileId, fromMetadataId: payload.fromMetadataId, toMetadataId: payload.toMetadataId });
		});

		try {
			await reassign(mediaFileId, { targetMetadataId: "right-title" });
			await waitFor(() => received.length === 1);
		} finally {
			unsubscribe();
		}

		expect(received).toEqual([{ mediaFileId, fromMetadataId: "wrong-title", toMetadataId: "right-title" }]);
	});

	it("announces a deleted file with its id", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/movies/gone.mkv", "gone-title");
		const received: string[] = [];
		const unsubscribe = pluginEventBus.on("event-observer", "media.file.deleted", (payload) => {
			received.push(payload.mediaFileId);
		});

		try {
			await deleteOne(mediaFileId);
			await waitFor(() => received.length === 1);
		} finally {
			unsubscribe();
		}

		expect(received).toEqual([mediaFileId]);
	});
});
