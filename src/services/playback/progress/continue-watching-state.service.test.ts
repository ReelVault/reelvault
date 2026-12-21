import { afterEach, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertMetadata, insertProfilePolicies, insertProfiles, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { updateContinueWatchingState } from "./continue-watching-state.service";

const db = useTestDatabase();
const stubs: Array<{ restore(): void }> = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

async function seedTitleAndProfile(): Promise<void> {
	await insertUsers(db.client(), { id: "user-1", name: "Alice", email: "alice@example.test", emailVerified: true });
	await insertProfiles(db.client(), { id: "profile-1", userId: "user-1", name: "Main" });
	await insertMetadata(db.client(), { id: "meta-1", stableKey: "meta-1", title: "Movie", type: "movie", releaseDate: "2020-01-01" });
}

test("checks title existence and writes a continued-watching pin in the same transaction", async () => {
	await seedTitleAndProfile();
	let checkTx: DatabaseTransaction | undefined;
	let writeTx: DatabaseTransaction | undefined;
	const realExisting = metadataRepository.findExistingIds.bind(metadataRepository);
	const realPin = profilePreferencesRepository.setContinueWatchingPin.bind(profilePreferencesRepository);
	stubs.push(
		stubMethod(metadataRepository, "findExistingIds", (ids: readonly string[], tx?: DatabaseTransaction) => {
			checkTx = tx;
			return realExisting(ids, tx);
		}),
		stubMethod(profilePreferencesRepository, "setContinueWatchingPin", (input: Parameters<typeof realPin>[0]) => {
			writeTx = input.tx;
			return realPin(input);
		}),
	);

	await updateContinueWatchingState("meta-1", { pinned: true }, "profile-1");

	expect(checkTx).toBe(writeTx);
	expect(checkTx).not.toBeUndefined();
	expect(await profilePreferencesRepository.getContinueWatchingPins({ profileId: "profile-1" })).toEqual(["meta-1"]);
});

test("refuses to pin or dismiss a title above the profile's rating ceiling", async () => {
	await insertUsers(db.client(), { id: "user-1", name: "Alice", email: "alice@example.test", emailVerified: true });
	await insertProfilePolicies(db.client(), {
		id: "policy-pg",
		name: "Up to PG",
		rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": false },
	});
	await insertProfiles(db.client(), { id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-pg" });
	await insertMetadata(db.client(), { id: "meta-r", stableKey: "meta-r", title: "Thriller", type: "movie", releaseDate: "2020-01-01" });
	await db.client().update(schema.metadata).set({ contentRating: "R" }).where(eq(schema.metadata.id, "meta-r"));

	for (const state of [{ pinned: true }, { dismissed: true }]) {
		await expect(updateContinueWatchingState("meta-r", state, "profile-kids")).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "meta-r" },
		});
	}
	expect(await profilePreferencesRepository.getContinueWatchingPins({ profileId: "profile-kids" })).toEqual([]);
});
