import { describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilePoliciesRepository } from "@/repositories/users/profiles/profile-policies.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";

import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { insertProfilePolicies, insertProfiles, insertUsers } from "../../../tests/helpers/rows.fixture";
import { countStatements } from "../../../tests/helpers/statement-count.helper";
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

/** One G-rated series whose three episodes share its title and each carry one media file. */
async function seedSharedTitleEpisodes(): Promise<string[]> {
	const client = db.client();
	await insertUsers(client, { id: "user-series", name: "Viewer", email: "series@example.com", emailVerified: true });
	await insertProfilePolicies(client, {
		id: "policy-series-kids",
		name: "Series Kids",
		rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": false },
	});
	await insertProfiles(client, { id: "profile-series-kids", userId: "user-series", name: "Kids", policyId: "policy-series-kids" });
	await client.insert(schema.libraries).values({ id: "lib-series", name: "Series", type: "tv_shows" });
	await client.insert(schema.metadata).values({
		id: "show-g",
		stableKey: "show-g",
		title: "Show G",
		type: "tv_show",
		releaseDate: "2020-01-01",
		contentRating: "G",
	});
	await client.insert(schema.seasons).values({ id: "season-g", stableKey: "show-g-s1", metadataId: "show-g", seasonNumber: 1 });
	const episodeIds = ["ep-g-1", "ep-g-2", "ep-g-3"];
	await client.insert(schema.episodes).values(
		episodeIds.map((id, index) => ({
			id,
			stableKey: id,
			seasonId: "season-g",
			episodeNumber: index + 1,
		})),
	);
	const fileIds = episodeIds.map((_, index) => `file-g-${index + 1}`);
	await client.insert(schema.mediaFiles).values(
		fileIds.map((id, index) => ({
			id,
			libraryId: "lib-series",
			metadataId: "show-g",
			episodeId: episodeIds[index],
			filePath: `/tv/${id}.mkv`,
			fileName: `${id}.mkv`,
		})),
	);

	return fileIds;
}

describe("createRouteMediaAccessChecker", () => {
	test("reads one title rating for episodes sharing a series within one restricted bulk check", async () => {
		const fileIds = await seedSharedTitleEpisodes();
		await resolveProfilePolicy("profile-series-kids");
		const check = createRouteMediaAccessChecker({ user: { id: "user-series" }, profile: { id: "profile-series-kids" } }, "download");

		const { statements } = await countStatements(db.sqlite(), async () => {
			for (const fileId of fileIds) await check(fileId);
		});

		// Three media-file identity reads and one shared rating read, not one rating read per episode.
		expect(statements).toHaveLength(4);
		expect(statements.filter((statement) => statement.includes("content_rating"))).toHaveLength(1);
	});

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

	test("keeps distinct title verdicts and missing-file refusals across a restricted bulk check", async () => {
		const client = db.client();
		await insertUsers(client, { id: "user-mixed", name: "Viewer", email: "mixed@example.com", emailVerified: true });
		await insertProfilePolicies(client, {
			id: "policy-mixed-kids",
			name: "Mixed Kids",
			rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": false },
		});
		await insertProfiles(client, { id: "profile-mixed-kids", userId: "user-mixed", name: "Kids", policyId: "policy-mixed-kids" });
		const allowedFile = await insertMovieMediaFile(client, "/media/mixed-g.mkv", "mixed-g");
		const otherAllowedFile = await insertMovieMediaFile(client, "/media/mixed-pg.mkv", "mixed-pg");
		const blockedFile = await insertMovieMediaFile(client, "/media/mixed-r.mkv", "mixed-r");
		await client.update(schema.metadata).set({ contentRating: "G" }).where(eq(schema.metadata.id, "mixed-g"));
		await client.update(schema.metadata).set({ contentRating: "PG" }).where(eq(schema.metadata.id, "mixed-pg"));
		await client.update(schema.metadata).set({ contentRating: "R" }).where(eq(schema.metadata.id, "mixed-r"));
		const check = createRouteMediaAccessChecker({ user: { id: "user-mixed" }, profile: { id: "profile-mixed-kids" } }, "download");

		await expect(check(allowedFile)).resolves.toBeUndefined();
		await expect(check(blockedFile)).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "mixed-r" },
		});
		await expect(check(otherAllowedFile)).resolves.toBeUndefined();
		await expect(check("file-missing")).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: { entityType: "MediaFile", entityId: "file-missing" },
		});
		await expect(check(blockedFile)).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "mixed-r" },
		});
	});

	test("reads nothing per file for an unrestricted profile", async () => {
		const client = db.client();
		await insertUsers(client, { id: "user-open", name: "Viewer", email: "open@example.com", emailVerified: true });
		await insertProfiles(client, { id: "profile-open", userId: "user-open", name: "Open" });
		await resolveProfilePolicy("profile-open");
		const check = createRouteMediaAccessChecker({ user: { id: "user-open" }, profile: { id: "profile-open" } }, "download");

		const { statements } = await countStatements(db.sqlite(), async () => {
			await check("file-missing");
			await check("file-missing-2");
		});

		expect(statements).toEqual([]);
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
