import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { buildContentRatingPolicyFilter } from "@/repositories/catalog/metadata-filters.utils";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";

import { clearPolicyState } from "../../../../tests/helpers/kids-policy.fixture";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { checkProperty, checkPropertyAsync, custom } from "../../../../tests/helpers/property.helper";
import {
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertMovies,
	insertProfilePolicies,
	insertProfiles,
	insertUsers,
} from "../../../../tests/helpers/rows.fixture";
import { countStatements } from "../../../../tests/helpers/statement-count.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { type ResolvedProfilePolicy, resolveProfilePolicy } from "../profiles/profile-policy.service";
import {
	assertMediaFileAllowedForProfile,
	assertTitleAllowedForProfile,
	assertTitlesAllowedForProfile,
	assertViewerProfileKnown,
	isRatingAllowed,
	mediaFileAccessRefusals,
	ratingFilterForProfile,
} from "./content-rating.service";

const { client, sqlite } = useTestDatabase();

afterEach(() => {
	clearPolicyState();
	setSystemTime();
	restoreModuleMocks();
});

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

async function seedFiles(): Promise<void> {
	await insertLibraries(client(), { id: "library-1", name: "Movies", type: "movies" });
	await insertMetadata(client(), [
		{ id: "title-g", stableKey: "title-g", title: "G", type: "movie", releaseDate: "2020-01-01", contentRating: "G" },
		{ id: "title-r", stableKey: "title-r", title: "R", type: "movie", releaseDate: "2020-01-01", contentRating: "R" },
		{ id: "title-unrated", stableKey: "title-unrated", title: "Unrated", type: "movie", releaseDate: "2020-01-01" },
	]);
	await insertMovies(client(), [
		{ id: "movie-g", stableKey: "movie-g", metadataId: "title-g" },
		{ id: "movie-r", stableKey: "movie-r", metadataId: "title-r" },
		{ id: "movie-unrated", stableKey: "movie-unrated", metadataId: "title-unrated" },
	]);
	await insertMediaFiles(client(), [
		{ id: "file-g", libraryId: "library-1", metadataId: "title-g", movieId: "movie-g", filePath: "/media/g.mkv", fileName: "g.mkv" },
		{ id: "file-r", libraryId: "library-1", metadataId: "title-r", movieId: "movie-r", filePath: "/media/r.mkv", fileName: "r.mkv" },
		{
			id: "file-unrated",
			libraryId: "library-1",
			metadataId: "title-unrated",
			movieId: "movie-unrated",
			filePath: "/media/unrated.mkv",
			fileName: "unrated.mkv",
		},
	]);
}

describe("media file refusals", () => {
	const upToPg = { allowedRatings: new Set(["G", "PG"]), includeUnrated: false };

	test("each media file is judged by its own title's rating", async () => {
		await seedFiles();

		const refusals = await mediaFileAccessRefusals(["file-g", "file-r"], upToPg);

		expect([...refusals.keys()]).toEqual(["file-r"]);
		expect(refusals.get("file-r")).toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "title-r" },
		});
	});

	test("an id without an identity row is refused as a missing MediaFile", async () => {
		await seedFiles();

		const refusals = await mediaFileAccessRefusals(["file-g", "ghost-file"], upToPg);

		expect([...refusals.keys()]).toEqual(["ghost-file"]);
		expect(refusals.get("ghost-file")?.params).toMatchObject({ entityType: "MediaFile", entityId: "ghost-file" });
	});

	test("a title with no rating is refused unless the policy keeps unrated titles", async () => {
		await seedFiles();

		const refused = await mediaFileAccessRefusals(["file-unrated"], upToPg);
		const kept = await mediaFileAccessRefusals(["file-unrated"], { ...upToPg, includeUnrated: true });

		expect([...refused.keys()]).toEqual(["file-unrated"]);
		expect(refused.get("file-unrated")?.params).toMatchObject({ entityType: "Metadata", entityId: "title-unrated" });
		expect(kept.size).toBe(0);
	});

	// The identity read is one row per media file id (primary key, many-to-one join),
	// so duplicate rows can only reach the map through the module seam. This pins the
	// last-wins contract a first-wins loop would silently break.
	test("a repeated identity id keeps the last metadata id", async () => {
		await seedFiles();
		mockModuleWithRealExports("@/repositories/media/media-files/identities.reader", {
			findIdentitiesWithLibraryByIds: async () => [
				{ id: "dup-file", metadataId: "title-g" },
				{ id: "other-file", metadataId: "title-g" },
				{ id: "dup-file", metadataId: "title-r" },
			],
		});

		const refusals = await mediaFileAccessRefusals(["dup-file", "other-file"], upToPg);

		expect([...refusals.keys()]).toEqual(["dup-file"]);
		expect(refusals.get("dup-file")?.params).toMatchObject({ entityType: "Metadata", entityId: "title-r" });
	});
});

describe("one-file media guard", () => {
	/** Two profiles over the seeded files: one refusing unrated titles, one keeping them. */
	async function seedGuardProfiles(): Promise<{ strict: ResolvedProfilePolicy; keeping: ResolvedProfilePolicy }> {
		await seedFiles();
		await insertUsers(client(), { id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true });
		await insertProfilePolicies(client(), [
			{
				id: "policy-strict",
				name: "Strict",
				rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": false },
			},
			{
				id: "policy-keeping",
				name: "Keeping",
				rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": true },
			},
		]);
		await insertProfiles(client(), [
			{ id: "profile-strict", userId: "user-1", name: "Strict", policyId: "policy-strict" },
			{ id: "profile-keeping", userId: "user-1", name: "Keeping", policyId: "policy-keeping" },
		]);

		return { strict: await resolveProfilePolicy("profile-strict"), keeping: await resolveProfilePolicy("profile-keeping") };
	}

	test("a refusal is settled with one joined statement", async () => {
		const { strict } = await seedGuardProfiles();

		const { statements } = await countStatements(sqlite(), async () => {
			await expect(assertMediaFileAllowedForProfile("profile-strict", "file-r", strict)).rejects.toMatchObject({
				category: "not_found",
				code: "entity.not_found",
				params: { entityType: "Metadata", entityId: "title-r" },
			});
		});

		expect(statements).toHaveLength(1);
		expect(statements[0]).toContain('inner join "libraries"');
		expect(statements[0]).toContain('left join "metadata"');
	});

	test("a listed title is admitted with the same single statement", async () => {
		const { strict } = await seedGuardProfiles();

		const { statements } = await countStatements(sqlite(), () => assertMediaFileAllowedForProfile("profile-strict", "file-g", strict));

		expect(statements).toHaveLength(1);
	});

	test("an unrated title keeps the policy's unrated decision through the joined read", async () => {
		const { strict, keeping } = await seedGuardProfiles();

		await expect(assertMediaFileAllowedForProfile("profile-strict", "file-unrated", strict)).rejects.toMatchObject({
			params: { entityType: "Metadata", entityId: "title-unrated" },
		});
		await expect(assertMediaFileAllowedForProfile("profile-keeping", "file-unrated", keeping)).resolves.toBeUndefined();
	});
});

const profileRequired = { category: "unauthorized", code: "auth.profile_required" };

async function seedGuardAccount(id: string): Promise<void> {
	await insertUsers(client(), { id, name: "Viewer", email: `${id}@example.com`, emailVerified: true });
}

describe("profile-less request guard", () => {
	test("a profile-less request on an account with no profiles", async () => {
		await seedGuardAccount("guard-none");

		await expect(assertViewerProfileKnown("guard-none", undefined)).resolves.toBeUndefined();
	});

	test("a profile-less request on an account whose only profile is open", async () => {
		await seedGuardAccount("guard-open");
		await insertProfiles(client(), { id: "guard-open-profile", userId: "guard-open", name: "Open" });

		await expect(assertViewerProfileKnown("guard-open", undefined)).resolves.toBeUndefined();
	});

	test("a profile-less request refuses an account with a PIN-locked profile", async () => {
		await seedGuardAccount("guard-pin");
		await insertProfiles(client(), { id: "guard-pin-profile", userId: "guard-pin", name: "Locked", pin: "hash" });

		await expect(assertViewerProfileKnown("guard-pin", undefined)).rejects.toMatchObject(profileRequired);
	});

	test("a profile-less request refuses an account with a policy-bound profile", async () => {
		await seedGuardAccount("guard-policy");
		await insertProfilePolicies(client(), {
			id: "guard-policy-row",
			name: "Kids",
			rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": false },
		});
		await insertProfiles(client(), { id: "guard-policy-profile", userId: "guard-policy", name: "Kids", policyId: "guard-policy-row" });

		await expect(assertViewerProfileKnown("guard-policy", undefined)).rejects.toMatchObject(profileRequired);
	});

	test("a named profile on a gated account reads the catalog", async () => {
		await seedGuardAccount("guard-named");
		await insertProfiles(client(), { id: "guard-named-profile", userId: "guard-named", name: "Locked", pin: "hash" });

		await expect(assertViewerProfileKnown("guard-named", "guard-named-profile")).resolves.toBeUndefined();
	});

	test("a gated account is rechecked on the next request after its PIN is removed", async () => {
		await seedGuardAccount("guard-removed-pin");
		await insertProfiles(client(), { id: "guard-removed-pin-profile", userId: "guard-removed-pin", name: "Locked", pin: "hash" });
		await expect(assertViewerProfileKnown("guard-removed-pin", undefined)).rejects.toMatchObject(profileRequired);

		await client().update(schema.profiles).set({ pin: null });
		await expect(assertViewerProfileKnown("guard-removed-pin", undefined)).resolves.toBeUndefined();
	});
});

describe("profile-less request guard cache", () => {
	test("a directly inserted gated profile stays invisible while the open verdict is cached", async () => {
		await seedGuardAccount("guard-stale");
		await insertProfiles(client(), { id: "guard-stale-open", userId: "guard-stale", name: "Open" });
		await expect(assertViewerProfileKnown("guard-stale", undefined)).resolves.toBeUndefined();

		await insertProfiles(client(), { id: "guard-stale-locked", userId: "guard-stale", name: "Locked", pin: "hash" });
		await expect(assertViewerProfileKnown("guard-stale", undefined)).resolves.toBeUndefined();
	});

	test("the cached open verdict stops serving after ten seconds", async () => {
		await seedGuardAccount("guard-expiry");
		await insertProfiles(client(), { id: "guard-expiry-open", userId: "guard-expiry", name: "Open" });
		await expect(assertViewerProfileKnown("guard-expiry", undefined)).resolves.toBeUndefined();
		await insertProfiles(client(), { id: "guard-expiry-locked", userId: "guard-expiry", name: "Locked", pin: "hash" });

		setSystemTime(new Date(Date.now() + 10_001));

		await expect(assertViewerProfileKnown("guard-expiry", undefined)).rejects.toMatchObject(profileRequired);
	});

	test("a gated profile created through the profiles repository refuses the next profile-less request", async () => {
		await seedGuardAccount("guard-created");
		await insertProfiles(client(), { id: "guard-created-open", userId: "guard-created", name: "Open" });
		await expect(assertViewerProfileKnown("guard-created", undefined)).resolves.toBeUndefined();

		await profilesRepository.createAndRead("guard-created", { name: "Locked", pin: "hash" });

		await expect(assertViewerProfileKnown("guard-created", undefined)).rejects.toMatchObject(profileRequired);
	});

	test("a PIN set through the profiles repository refuses the next profile-less request", async () => {
		await seedGuardAccount("guard-updated");
		await insertProfiles(client(), { id: "guard-updated-profile", userId: "guard-updated", name: "Open" });
		await expect(assertViewerProfileKnown("guard-updated", undefined)).resolves.toBeUndefined();

		await profilesRepository.updateAndRead("guard-updated-profile", { pin: "hash" });

		await expect(assertViewerProfileKnown("guard-updated", undefined)).rejects.toMatchObject(profileRequired);
	});

	test("a failing profile lookup raises its own error and the next request rechecks", async () => {
		await seedGuardAccount("guard-db-error");
		const failure = new Error("lookup failed");
		const stub = stubMethod(profilesRepository, "findByUserId", () => {
			throw failure;
		});

		try {
			await expect(assertViewerProfileKnown("guard-db-error", undefined)).rejects.toBe(failure);
		} finally {
			stub.restore();
		}

		await expect(assertViewerProfileKnown("guard-db-error", undefined)).resolves.toBeUndefined();
	});

	test("twenty concurrent profile-less requests on a gated account are all refused", async () => {
		await seedGuardAccount("guard-concurrent");
		await insertProfiles(client(), { id: "guard-concurrent-profile", userId: "guard-concurrent", name: "Locked", pin: "hash" });

		const settled = await Promise.allSettled(Array.from({ length: 20 }, () => assertViewerProfileKnown("guard-concurrent", undefined)));

		expect(settled.map((result) => result.status)).toEqual(Array.from({ length: 20 }, () => "rejected"));
		for (const result of settled) {
			if (result.status === "rejected") expect(result.reason).toMatchObject(profileRequired);
		}
	});

	test("twenty concurrent profile-less requests on an open account all pass", async () => {
		await seedGuardAccount("guard-concurrent-open");
		await insertProfiles(client(), { id: "guard-concurrent-open-profile", userId: "guard-concurrent-open", name: "Open" });

		const settled = await Promise.allSettled(
			Array.from({ length: 20 }, () => assertViewerProfileKnown("guard-concurrent-open", undefined)),
		);

		expect(settled.map((result) => result.status)).toEqual(Array.from({ length: 20 }, () => "fulfilled"));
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
