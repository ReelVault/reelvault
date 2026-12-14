import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { unitOfWorkRepository } from "@/repositories/shared/unit-of-work.repository";
import { insertMetadata } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { countContentRatings, findCardContentRatings } from "./content-rating.reader";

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
