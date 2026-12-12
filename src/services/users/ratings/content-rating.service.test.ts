import { afterEach, describe, expect, test } from "bun:test";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { buildContentRatingPolicyFilter } from "@/repositories/catalog/metadata-filters.utils";
import { clearPolicyState } from "../../../../tests/helpers/kids-policy.fixture";
import { checkProperty, checkPropertyAsync, custom } from "../../../../tests/helpers/property.helper";
import { insertMetadata, insertProfilePolicies, insertProfiles, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import {
	assertTitleAllowedForProfile,
	assertTitlesAllowedForProfile,
	filterTitlesForProfile,
	isRatingAllowed,
	ratingFilterForProfile,
} from "./content-rating.service";

const { client } = useTestDatabase();

afterEach(clearPolicyState);

describe("rating allow-list", () => {
	const upToPg = { allowedRatings: new Set(["G", "PG", "TV-Y", "TV-G"]), includeUnrated: false };

	test.each([
		["G", true],
		["PG", true],
		[" PG ", true],
		["TV-G", true],
		["PG-13", false],
		["R", false],
		["pg", false],
		["MA-15", false],
		[null, false],
		["", false],
	])("rating %p on an up-to-PG list is allowed: %p", (rating, allowed) => {
		expect(isRatingAllowed(rating, upToPg)).toBe(allowed);
	});

	test("a rating outside every known scale is allowed once its value is listed", () => {
		const german = { allowedRatings: new Set(["FSK 0", "FSK 6", "FSK 12"]), includeUnrated: false };

		expect(isRatingAllowed("FSK 12", german)).toBe(true);
		expect(isRatingAllowed("FSK 16", german)).toBe(false);
	});

	test("includeUnrated changes only the missing-rating decision", () => {
		const withUnrated = { ...upToPg, includeUnrated: true };

		expect(isRatingAllowed(null, withUnrated)).toBe(true);
		expect(isRatingAllowed("", withUnrated)).toBe(true);
		expect(isRatingAllowed("R", withUnrated)).toBe(false);
	});

	test("the decision is exactly: unrestricted, blank with unrated included, or a trimmed member", () => {
		const RATINGS: Array<string | null | undefined> = [
			null,
			undefined,
			"",
			" ",
			"\t",
			"G",
			" g ",
			" PG ",
			" R ",
			"PG",
			"pg",
			"PG-13",
			"R",
			"TV-MA",
			"18",
			"FSK 12",
			"fsk 12",
			"ż",
		];
		const LISTED = ["G", "PG", "pg", "PG-13", "R", "TV-MA", "18", "FSK 12", "fsk 12"];

		checkProperty(
			custom((random) => ({
				rating: RATINGS[Math.floor(random() * RATINGS.length)],
				allowedRatings:
					random() < 0.2
						? null
						: new Set(Array.from({ length: Math.floor(random() * 5) }, () => LISTED[Math.floor(random() * LISTED.length)] ?? "G")),
				includeUnrated: random() < 0.5,
			})),
			({ rating, allowedRatings, includeUnrated }) => {
				const value = typeof rating === "string" ? rating.trim() : "";
				let expected = true;
				if (allowedRatings !== null) expected = value.length === 0 ? includeUnrated : allowedRatings.has(value);

				expect(isRatingAllowed(rating, { allowedRatings, includeUnrated })).toBe(expected);
			},
		);
	});

	test("a policy without a list admits rated, unknown and unrated titles", () => {
		for (const rating of ["G", "R", "TV-MA", "unknown-scale", null, ""]) {
			expect(isRatingAllowed(rating, { allowedRatings: null, includeUnrated: false })).toBe(true);
		}
	});
});

describe("profile filtering", () => {
	const rows = [
		{ id: "g", contentRating: "G" },
		{ id: "r", contentRating: "R" },
		{ id: "none", contentRating: null },
	];

	async function seedProfiles(includeUnrated: boolean): Promise<void> {
		await insertUsers(client(), { id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true });
		await insertProfilePolicies(client(), {
			id: "policy-kids",
			name: "Kids",
			rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": includeUnrated },
		});
		await insertProfiles(client(), [
			{ id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids" },
			{ id: "profile-adult", userId: "user-1", name: "Adult" },
		]);
	}

	test("only a profile whose policy restricts ratings is filtered", async () => {
		await seedProfiles(false);

		const forKids = await ratingFilterForProfile<(typeof rows)[number]>("profile-kids", (row) => row.contentRating);
		const forAdult = await ratingFilterForProfile<(typeof rows)[number]>("profile-adult", (row) => row.contentRating);

		expect(forKids(rows).map((row) => row.id)).toEqual(["g"]);
		expect(forAdult(rows).map((row) => row.id)).toEqual(["g", "r", "none"]);
	});

	test("unrated titles reach a restricted profile only when its policy keeps them", async () => {
		await seedProfiles(true);

		const forKids = await ratingFilterForProfile<(typeof rows)[number]>("profile-kids", (row) => row.contentRating);

		expect(forKids(rows).map((row) => row.id)).toEqual(["g", "none"]);
	});

	test("an empty rating list admits only unrated titles when the policy keeps them", async () => {
		await seedProfiles(false);
		await insertProfilePolicies(client(), [
			{
				id: "policy-empty",
				name: "Empty",
				rules: { "content.restrictRatings": true, "content.allowedRatings": [], "content.includeUnrated": false },
			},
			{
				id: "policy-empty-unrated",
				name: "EmptyUnrated",
				rules: { "content.restrictRatings": true, "content.allowedRatings": [], "content.includeUnrated": true },
			},
		]);
		await insertProfiles(client(), [
			{ id: "profile-empty", userId: "user-1", name: "Empty", policyId: "policy-empty" },
			{ id: "profile-empty-unrated", userId: "user-1", name: "EmptyUnrated", policyId: "policy-empty-unrated" },
		]);

		const forEmpty = await ratingFilterForProfile<(typeof rows)[number]>("profile-empty", (row) => row.contentRating);
		const forEmptyUnrated = await ratingFilterForProfile<(typeof rows)[number]>("profile-empty-unrated", (row) => row.contentRating);
		const forAnonymous = await ratingFilterForProfile<(typeof rows)[number]>(undefined, (row) => row.contentRating);

		expect(forEmpty(rows).map((row) => row.id)).toEqual([]);
		expect(forEmptyUnrated(rows).map((row) => row.id)).toEqual(["none"]);
		expect(forAnonymous(rows).map((row) => row.id)).toEqual(["g", "r", "none"]);
		expect(forAnonymous(rows)).toBe(rows);
		expect(forAnonymous([])).toEqual([]);
	});

	test("a restricted profile's rating filter returns a new array when every title passes", async () => {
		await seedProfiles(false);

		const forKids = await ratingFilterForProfile<(typeof rows)[number]>("profile-kids", (row) => row.contentRating);
		const passing = [{ id: "g", contentRating: "G" }];
		const kept = forKids(passing);

		expect(kept.map((row) => row.id)).toEqual(["g"]);
		expect(kept).not.toBe(passing);
	});

	test("an unrestricted profile's rating filter returns the input array itself", async () => {
		await seedProfiles(false);

		const forAdult = await ratingFilterForProfile<(typeof rows)[number]>("profile-adult", (row) => row.contentRating);

		expect(forAdult(rows)).toBe(rows);
	});

	test("an unrestricted profile's title filter returns the input array itself", async () => {
		await seedProfiles(false);
		const titles = [{ id: "title-g" }, { id: "title-r" }];

		expect(await filterTitlesForProfile("profile-adult", titles)).toBe(titles);
	});

	test("a restricted profile's title filter drops titles above its ceiling", async () => {
		await seedProfiles(false);
		await insertMetadata(client(), [
			{ id: "title-g", stableKey: "title-g", title: "G", type: "movie", releaseDate: "2020-01-01", contentRating: "G" },
			{ id: "title-r", stableKey: "title-r", title: "R", type: "movie", releaseDate: "2020-01-01", contentRating: "R" },
		]);

		const kept = await filterTitlesForProfile("profile-kids", [{ id: "title-g" }, { id: "title-r" }]);

		expect(kept.map((title) => title.id)).toEqual(["title-g"]);
	});
});

describe("rating ceiling parity", () => {
	const stored = [
		{ id: "rating-g", contentRating: "G" },
		{ id: "rating-padded-pg", contentRating: " PG " },
		{ id: "rating-r", contentRating: "R" },
		{ id: "rating-blank", contentRating: "   " },
		{ id: "rating-null", contentRating: null },
	];
	const policy = { allowedRatings: new Set(["G", "PG"]), includeUnrated: true };

	test("the SQL predicate and the in-memory decision agree on a padded stored rating", async () => {
		await insertMetadata(
			client(),
			stored.map(({ id, contentRating }) => ({
				id,
				stableKey: id,
				title: id,
				type: "movie",
				releaseDate: "2020-01-01",
				contentRating,
			})),
		);

		const projected = await client()
			.select({ id: schema.metadata.id })
			.from(schema.metadata)
			.where(buildContentRatingPolicyFilter({ allowedRatings: [...policy.allowedRatings], includeUnrated: policy.includeUnrated }))
			.orderBy(schema.metadata.id);
		const rows = await client()
			.select({ id: schema.metadata.id, contentRating: schema.metadata.contentRating })
			.from(schema.metadata)
			.orderBy(schema.metadata.id);

		expect(projected.map((row) => row.id)).toEqual(["rating-blank", "rating-g", "rating-null", "rating-padded-pg"]);
		expect(rows.filter((row) => isRatingAllowed(row.contentRating, policy)).map((row) => row.id)).toEqual([
			"rating-blank",
			"rating-g",
			"rating-null",
			"rating-padded-pg",
		]);
	});
});

describe("write ceiling", () => {
	async function seedCeiling(): Promise<void> {
		await insertUsers(client(), { id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true });
		await insertProfilePolicies(client(), {
			id: "policy-kids",
			name: "Kids",
			rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": false },
		});
		await insertProfiles(client(), [
			{ id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids" },
			{ id: "profile-adult", userId: "user-1", name: "Adult" },
		]);
		await insertMetadata(client(), [
			{ id: "title-g", stableKey: "title-g", title: "G", type: "movie", releaseDate: "2020-01-01", contentRating: "G" },
			{ id: "title-padded-pg", stableKey: "title-padded-pg", title: "PG", type: "movie", releaseDate: "2020-01-01", contentRating: " PG " },
			{ id: "title-r", stableKey: "title-r", title: "R", type: "movie", releaseDate: "2020-01-01", contentRating: "R" },
		]);
	}

	test("a title above the ceiling is reported as a title that does not exist", async () => {
		await seedCeiling();

		await expect(assertTitleAllowedForProfile("profile-kids", "title-r")).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "title-r" },
		});
	});

	test("a padded rating passes the ceiling its trimmed value belongs to", async () => {
		await seedCeiling();

		await expect(assertTitlesAllowedForProfile("profile-kids", ["title-g", "title-padded-pg"])).resolves.toBeUndefined();
	});

	test("a batch names the first title above the ceiling", async () => {
		await seedCeiling();

		await expect(assertTitlesAllowedForProfile("profile-kids", ["title-g", "title-r", "title-padded-pg"])).rejects.toMatchObject({
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "title-r" },
		});
	});

	test("an unrestricted profile passes a title above any ceiling", async () => {
		await seedCeiling();

		await expect(assertTitleAllowedForProfile("profile-adult", "title-r")).resolves.toBeUndefined();
	});
});

test("the SQL predicate and the in-memory decision agree over random stored ratings and policies", async () => {
	const RATINGS: Array<string | null> = [
		null,
		"",
		" ",
		"\t",
		"\n",
		"\u00a0",
		"\u3000",
		"\u200b",
		"G",
		" g ",
		" PG ",
		"PG",
		"pg",
		"PG-13",
		"R",
		"TV-MA",
		"18",
		"ż",
	];
	const LISTED = ["G", "PG", "pg", "PG-13", "R", "TV-MA", "18"];
	let runIndex = 0;

	await checkPropertyAsync(
		custom((random) => ({
			rows: Array.from({ length: 8 }, () => RATINGS[Math.floor(random() * RATINGS.length)]),
			allowed: Array.from({ length: 1 + Math.floor(random() * 4) }, () => LISTED[Math.floor(random() * LISTED.length)] ?? "G"),
			includeUnrated: random() < 0.5,
		})),
		async ({ rows, allowed, includeUnrated }) => {
			runIndex += 1;
			const ids = rows.map((_, index) => `run-${runIndex}-${index}`);
			await client().delete(schema.metadata);
			await insertMetadata(
				client(),
				ids.map((id, index) => ({
					id,
					stableKey: id,
					title: id,
					type: "movie" as const,
					releaseDate: "2020-01-01",
					contentRating: rows[index],
				})),
			);
			const policy = { allowedRatings: new Set(allowed), includeUnrated };

			const sqlRows = await client()
				.select({ id: schema.metadata.id })
				.from(schema.metadata)
				.where(buildContentRatingPolicyFilter({ allowedRatings: allowed, includeUnrated }))
				.orderBy(schema.metadata.id);
			const expected = ids.filter((_, index) => isRatingAllowed(rows[index], policy)).toSorted();

			expect(sqlRows.map((row) => row.id)).toEqual(expected);
		},
		{ runs: 100, seed: 0x50415249 },
	);
});
