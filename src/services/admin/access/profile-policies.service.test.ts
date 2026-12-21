import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { connectSocketDouble, unregisterSocketDoubles } from "../../../../tests/helpers/realtime-socket.helper";
import { insertProfilePolicies, insertProfiles, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { profilePoliciesService } from "./profile-policies.service";

const db = useTestDatabase();

beforeEach(async () => {
	await insertUsers(db.client(), { id: "user-1", name: "Owner", email: "owner@example.com", emailVerified: true });
	await insertProfilePolicies(db.client(), { id: "policy-kids", name: "Kids", rules: {} });
	await insertProfiles(db.client(), [
		{ id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids" },
		{ id: "profile-open", userId: "user-1", name: "Open" },
	]);
});

afterEach(() => {
	unregisterSocketDoubles();
});

describe("profilePoliciesService templates", () => {
	test("the Teens template locks switching so a teen cannot leave for an unlocked profile", () => {
		const teens = profilePoliciesService.listTemplates().find((template) => template.id === "teens");

		expect(teens?.rules["profiles.lockSwitching"]).toBe(true);
	});
});

describe("profilePoliciesService.update", () => {
	test("a rule edit ends the sockets of every profile under the policy", async () => {
		const affected = connectSocketDouble("conn-affected", "user-1", "session-1", "profile-kids");
		const unrelated = connectSocketDouble("conn-unrelated", "user-1", "session-1", "profile-open");

		await profilePoliciesService.update("policy-kids", { rules: { "profiles.lockSwitching": true } });

		expect(affected.closed).toBe(true);
		expect(unrelated.closed).toBe(false);
	});

	test("a rename leaves the profiles' sockets connected", async () => {
		const socket = connectSocketDouble("conn-rename", "user-1", "session-1", "profile-kids");

		await profilePoliciesService.update("policy-kids", { name: "Younger kids" });

		expect(socket.closed).toBe(false);
	});
});
