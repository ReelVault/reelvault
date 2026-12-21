import { describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { unitOfWorkRepository } from "@/repositories/shared/unit-of-work.repository";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { insertMetadata } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { countContentRatings, findCardContentRatings, findMediaFileIdentityWithRating } from "./content-rating.reader";

const db = useTestDatabase();

test("counts padded ratings under their trimmed value and drops blank ones", async () => {
	await insertMetadata(db.client(), [
		{ id: "padded", stableKey: "padded", title: "Padded", type: "movie", releaseDate: "2020-01-01", contentRating: " PG " },
		{ id: "plain", stableKey: "plain", title: "Plain", type: "movie", releaseDate: "2020-01-01", contentRating: "PG" },
		{ id: "restricted", stableKey: "restricted", title: "Restricted", type: "movie", releaseDate: "2020-01-01", contentRating: "R" },
		{ id: "blank", stableKey: "blank", title: "Blank", type: "movie", releaseDate: "2020-01-01", contentRating: "   " },
	]);

	expect(await countContentRatings()).toEqual([
		{ value: "PG", titleCount: 2 },
		{ value: "R", titleCount: 1 },
	]);
});

test("reads ratings inside the caller's transaction", async () => {
	await insertMetadata(db.client(), [
		{ id: "tx-rating", stableKey: "tx-rating", title: "Tx", type: "movie", releaseDate: "2020-01-01", contentRating: "G" },
	]);
	const ratings = await unitOfWorkRepository.run(
		async (tx) => {
			await databaseFactory
				.getClient({ tx })
				.update(schema.metadata)
				.set({ contentRating: "R" })
				.where(eq(schema.metadata.id, "tx-rating"));

			return await findCardContentRatings([{ id: "tx-rating", type: "movie" }], tx);
		},
		{ immediate: true },
	);

	expect(ratings.get("tx-rating")).toBe("R");
});

describe("one-file identity with rating", () => {
	test("answers the file's title and rating in one row", async () => {
		const id = await insertMovieMediaFile(db.client(), "/media/identity-rated.mkv", "identity-rated");
		await db.client().update(schema.metadata).set({ contentRating: "R" }).where(eq(schema.metadata.id, "identity-rated"));

		expect(await findMediaFileIdentityWithRating(id)).toEqual({ metadataId: "identity-rated", contentRating: "R" });
	});

	test("keeps a title without a rating as an explicit null", async () => {
		const id = await insertMovieMediaFile(db.client(), "/media/identity-unrated.mkv", "identity-unrated");

		expect(await findMediaFileIdentityWithRating(id)).toEqual({ metadataId: "identity-unrated", contentRating: null });
	});

	test("reads a file whose library is gone as absent", async () => {
		const client = db.client();
		const id = await insertMovieMediaFile(client, "/media/identity-orphan.mkv", "identity-orphan");
		expect(await findMediaFileIdentityWithRating(id)).toEqual({ metadataId: "identity-orphan", contentRating: null });

		db.sqlite().run("PRAGMA foreign_keys = OFF");
		try {
			await client.update(schema.mediaFiles).set({ libraryId: "library-gone" }).where(eq(schema.mediaFiles.id, id));
		} finally {
			db.sqlite().run("PRAGMA foreign_keys = ON");
		}

		expect(await findMediaFileIdentityWithRating(id)).toBeUndefined();
	});
});
