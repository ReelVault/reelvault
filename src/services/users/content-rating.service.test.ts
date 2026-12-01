import { afterEach, describe, expect, test } from "bun:test";
import { clearPolicyState } from "../../../tests/helpers/kids-policy.fixture";
import { insertProfilePolicies, insertProfiles, insertUsers } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { isRatingAllowed, ratingFilterForProfile } from "./content-rating.service";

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
});
