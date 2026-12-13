import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilePoliciesRepository } from "@/repositories/users/profiles/profile-policies.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { insertProfilePolicies } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { assertRouteMediaAccessMany, createRouteMediaAccessChecker, requireProfileId } from "./access-context.utils";

const db = useTestDatabase();

describe("requireProfileId", () => {
	test("returns the active profile id", () => {
		expect(requireProfileId({ id: "profile-1" })).toBe("profile-1");
	});

	// The refusal itself is owned by src/utils/errors.test.ts, where assertProfileId
	// lives. Here only the wiring around it is at stake.
	test("refuses a missing profile with the profile-required code", () => {
		expect(() => requireProfileId(null)).toThrow(expect.objectContaining({ category: "unauthorized", code: "auth.profile_required" }));
		expect(() => requireProfileId(undefined)).toThrow(expect.objectContaining({ category: "unauthorized", code: "auth.profile_required" }));
	});
});

describe("createRouteMediaAccessChecker", () => {
	test("allows a file for an unrestricted profile", async () => {
		const client = db.client();
		await client.insert(schema.users).values({ id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
		await client.insert(schema.profiles).values({ id: "profile-1", userId: "user-1", name: "Ann" });

		const check = createRouteMediaAccessChecker({ user: { id: "user-1" }, profile: { id: "profile-1" } }, "download");

		await expect(check("file-1")).resolves.toBeUndefined();
	});

	test("keeps the policy from the first check for the rest of the bulk request", async () => {
		const client = db.client();
		await client.insert(schema.users).values({ id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
		await insertProfilePolicies(client, { id: "policy-blocked", name: "Blocked", rules: { "downloads.block": true } });
		await client.insert(schema.profiles).values({ id: "profile-1", userId: "user-1", name: "Ann", policyId: "policy-blocked" });

		const check = createRouteMediaAccessChecker({ user: { id: "user-1" }, profile: { id: "profile-1" } }, "download");
		await expect(check("file-1")).rejects.toMatchObject({ category: "forbidden", code: "profile.downloads_blocked" });

		// The profile is unrestricted from here on; a fresh resolution would allow the
		// next file, so a second refusal proves the first resolution is still in force.
		await client.update(schema.profiles).set({ policyId: null }).where(eq(schema.profiles.id, "profile-1"));
		profilesRepository.invalidateAllCached();
		profilePoliciesRepository.invalidate();

		await expect(check("file-2")).rejects.toMatchObject({ category: "forbidden", code: "profile.downloads_blocked" });
	});
});

describe("assertRouteMediaAccessMany", () => {
	const kids = { user: { id: "user-1" }, profile: { id: "profile-kids" } };
	const adult = { user: { id: "user-1" }, profile: { id: "profile-adult" } };
	const deniedTitle = { entityType: "Metadata", entityId: "title-r" };
	const missingFile = { entityType: "MediaFile", entityId: "file-missing" };
	let fileG = "";
	let fileG2 = "";
	let fileR = "";

	async function seedBulkFiles(): Promise<void> {
		const client = db.client();
		await client.insert(schema.users).values({ id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true });
		await insertProfilePolicies(client, {
			id: "policy-kids",
			name: "Kids",
			rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": false },
		});
		await client.insert(schema.profiles).values([
			{ id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids" },
			{ id: "profile-adult", userId: "user-1", name: "Adult" },
		]);
		fileG = await insertMovieMediaFile(client, "/media/bulk-g.mkv", "title-g");
		fileG2 = await insertMovieMediaFile(client, "/media/bulk-g2.mkv", "title-g2");
		fileR = await insertMovieMediaFile(client, "/media/bulk-r.mkv", "title-r");
		await client.update(schema.metadata).set({ contentRating: "G" }).where(eq(schema.metadata.id, "title-g"));
		await client.update(schema.metadata).set({ contentRating: " PG " }).where(eq(schema.metadata.id, "title-g2"));
		await client.update(schema.metadata).set({ contentRating: "R" }).where(eq(schema.metadata.id, "title-r"));
	}

	test("allows every file of a restricted profile whose titles are within the ceiling", async () => {
		await seedBulkFiles();

		await expect(assertRouteMediaAccessMany(kids, [fileG, fileG2])).resolves.toBeUndefined();
	});

	test("allows an unrestricted profile a title above any ceiling and a missing file", async () => {
		await seedBulkFiles();

		await expect(assertRouteMediaAccessMany(adult, [fileR, "file-missing"])).resolves.toBeUndefined();
	});

	test("allows an empty list", async () => {
		await seedBulkFiles();

		await expect(assertRouteMediaAccessMany(kids, [])).resolves.toBeUndefined();
	});

	test("names a title above the ceiling as a missing Metadata when it comes first", async () => {
		await seedBulkFiles();

		await expect(assertRouteMediaAccessMany(kids, [fileR, fileG])).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: deniedTitle,
		});
	});

	test("names a title above the ceiling as a missing Metadata when it comes in the middle", async () => {
		await seedBulkFiles();

		await expect(assertRouteMediaAccessMany(kids, [fileG, fileR, fileG2])).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: deniedTitle,
		});
	});

	test("names a title above the ceiling as a missing Metadata when it comes last", async () => {
		await seedBulkFiles();

		await expect(assertRouteMediaAccessMany(kids, [fileG, fileG2, fileR])).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: deniedTitle,
		});
	});

	test("names a missing file as a missing MediaFile ahead of a title above the ceiling", async () => {
		await seedBulkFiles();

		await expect(assertRouteMediaAccessMany(kids, ["file-missing", fileR])).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: missingFile,
		});
	});

	test("names a title above the ceiling as a missing Metadata ahead of a missing file behind it", async () => {
		await seedBulkFiles();

		await expect(assertRouteMediaAccessMany(kids, [fileR, "file-missing"])).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: deniedTitle,
		});
	});
});
