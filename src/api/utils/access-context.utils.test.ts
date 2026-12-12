import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilePoliciesRepository } from "@/repositories/users/profiles/profile-policies.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { insertProfilePolicies } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { createRouteMediaAccessChecker, requireProfileId } from "./access-context.utils";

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
