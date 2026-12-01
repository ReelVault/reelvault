import { afterEach, describe, expect, test } from "bun:test";
import { systemSettingsStore } from "@/config/system-settings.store";
import { insertProfiles, insertUsers } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { currentKidsRatingPolicy, isKidsProfile, isRatingAllowedForKids, ratingFilterForProfile } from "./kids-content.service";

const { client } = useTestDatabase();

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
});

describe("kids rating policy", () => {
	test("a PG ceiling admits only known ratings at or below PG", () => {
		for (const rating of ["G", "PG", "TV-Y", "TV-Y7", "TV-G", "TV-PG"]) {
			expect(isRatingAllowedForKids(rating, "PG", false)).toBe(true);
		}
		for (const rating of ["PG-13", "R", "NC-17", "TV-14", "TV-MA", "MA-15", "pg", null, undefined, ""]) {
			expect(isRatingAllowedForKids(rating, "PG", false)).toBe(false);
		}
	});

	test("an R ceiling still refuses TV-MA and NC-17", () => {
		expect(isRatingAllowedForKids("R", "R", false)).toBe(true);
		expect(isRatingAllowedForKids("TV-14", "R", false)).toBe(true);
		expect(isRatingAllowedForKids("TV-MA", "R", false)).toBe(false);
		expect(isRatingAllowedForKids("NC-17", "R", false)).toBe(false);
	});

	test("includeUnrated changes only the missing-rating decision", () => {
		expect(isRatingAllowedForKids(null, "PG", true)).toBe(true);
		expect(isRatingAllowedForKids("", "PG", true)).toBe(true);
		expect(isRatingAllowedForKids("R", "PG", true)).toBe(false);
		expect(isRatingAllowedForKids("unknown-scale", "PG", true)).toBe(false);
	});

	test("an unrestricted ceiling admits known, unknown and unrated titles", () => {
		for (const rating of ["G", "R", "TV-MA", "unknown-scale", null, ""]) {
			expect(isRatingAllowedForKids(rating, "unrestricted", false)).toBe(true);
		}
	});

	test("the request policy comes from the server settings", () => {
		systemSettingsStore.setRuntimeValue("profiles.kids.maxContentRating", "R");
		systemSettingsStore.setRuntimeValue("profiles.kids.includeUnrated", true);

		expect(currentKidsRatingPolicy()).toEqual({ ceiling: "R", includeUnrated: true });
	});
});

describe("kids profile filtering", () => {
	const rows = [
		{ id: "g", contentRating: "G" },
		{ id: "r", contentRating: "R" },
		{ id: "none", contentRating: null },
	];

	async function seedProfiles(): Promise<void> {
		await insertUsers(client(), [
			{ id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true },
			{ id: "user-2", name: "Other", email: "other@example.com", emailVerified: true },
		]);
		await insertProfiles(client(), [
			{ id: "profile-kids", userId: "user-1", name: "Kids", kids: true },
			{ id: "profile-adult", userId: "user-2", name: "Adult", kids: false },
		]);
	}

	test("only profiles marked kids are filtered", async () => {
		await seedProfiles();
		systemSettingsStore.setRuntimeValue("profiles.kids.maxContentRating", "PG");

		expect(await isKidsProfile("profile-kids")).toBe(true);
		expect(await isKidsProfile("profile-adult")).toBe(false);
		expect(await isKidsProfile(undefined)).toBe(false);

		const forKids = await ratingFilterForProfile<(typeof rows)[number]>("profile-kids", (row) => row.contentRating);
		const forAdult = await ratingFilterForProfile<(typeof rows)[number]>("profile-adult", (row) => row.contentRating);

		expect(forKids(rows).map((row) => row.id)).toEqual(["g"]);
		expect(forAdult(rows).map((row) => row.id)).toEqual(["g", "r", "none"]);
	});

	test("unrated titles reach kids profiles only when the server allows them", async () => {
		await seedProfiles();
		systemSettingsStore.setRuntimeValue("profiles.kids.maxContentRating", "PG");
		systemSettingsStore.setRuntimeValue("profiles.kids.includeUnrated", true);

		const forKids = await ratingFilterForProfile<(typeof rows)[number]>("profile-kids", (row) => row.contentRating);

		expect(forKids(rows).map((row) => row.id)).toEqual(["g", "none"]);
	});
});
