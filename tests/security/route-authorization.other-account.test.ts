import { afterAll, beforeEach, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { sessions, users } from "@/integrations/drizzle-orm/schemas/auth/auth.schema";
import { notifications } from "@/integrations/drizzle-orm/schemas/notifications/notifications.schema";
import { playlists } from "@/integrations/drizzle-orm/schemas/playlists/playlists.schema";
import { profilePolicies } from "@/integrations/drizzle-orm/schemas/users/profile-policies.schema";
import { profiles } from "@/integrations/drizzle-orm/schemas/users/profiles.schema";

import { hasBody } from "./route-authorization.helper";
import { installSessionStub, listApiRoutes, prepareSecuritySuite, sendWithin } from "./security.helper";

/**
 * Cross-account IDOR sweep: every registered `/v1` route with a path parameter is called as a
 * second account, with the parameter filled by a row that belongs to the first account wherever
 * the parameter names a caller-owned resource (`:playlistId`, `:sessionId`, the `:id` of the
 * profile/notification/policy families, the admin `:userId`). Two findings are recorded:
 *
 * 1. a 2xx answer to a request that addressed the other account's row - reaching it, whether to
 *    read, change or delete, is the bug, whatever the body contains;
 * 2. any answer whose body carries the owner's private content (name, e-mail, title) - a leak
 *    even through an error path or a list.
 *
 * A 5xx or a hang on a probe id is a third finding. Shared catalog and media resources are
 * readable by every signed-in account by design, so their probes only have to answer sanely:
 * the sweep never expects a 403 on a shared resource.
 */

prepareSecuritySuite();

const sessionStub = installSessionStub();
afterAll(() => sessionStub.restore());

const client = databaseFactory.getClient();

/** Both accounts already exist to the session stub: `user-token` is the owner, `other-token` the prober. */
const OWNER = {
	userId: "security-user",
	profileId: "idor-owner-profile",
	notificationId: "idor-owner-notification",
	playlistId: "idor-owner-playlist",
	sessionId: "idor-owner-session",
	policyId: "idor-owner-policy",
} as const;
const PROBER = { userId: "security-other", profileId: "idor-other-profile" } as const;

/** A string that only a response carrying the owner's row can contain. */
const OWNER_MARKERS: readonly string[] = [
	"Idor owner user",
	"idor-owner@example.test",
	"Idor owner profile",
	"Idor owner notification",
	"Idor owner playlist",
	"idor-owner-session-token",
	"Idor owner policy",
];

/** Path parameters that always name a caller-owned row of one kind. */
const OWNED_BY_PARAMETER: ReadonlyMap<string, string> = new Map([
	["playlistId", OWNER.playlistId],
	["sessionId", OWNER.sessionId],
	["userId", OWNER.userId],
	["profileId", OWNER.profileId],
]);

/** `:id` is shared by many resources; only these route families address the owner's row. */
const OWNED_BY_TEMPLATE_PREFIX: ReadonlyArray<readonly [prefix: string, id: string]> = [
	["/v1/me/profiles/", OWNER.profileId],
	["/v1/me/notifications/", OWNER.notificationId],
	["/v1/profile-policies/", OWNER.policyId],
];

const PROBE_ID = "00000000-0000-4000-8000-000000000000";

interface OwnedRequest {
	method: string;
	key: string;
	path: string;
}

/** One request per parameterized route, with every owner-owned parameter filled by the owner's row. */
function ownedRequests(): OwnedRequest[] {
	const requests: OwnedRequest[] = [];

	for (const route of listApiRoutes()) {
		if (!route.template.includes(":")) continue;
		let owned = false;
		const path = route.template.replaceAll(/:([A-Za-z_]+)/g, (_, parameter: string) => {
			const byTemplate = OWNED_BY_TEMPLATE_PREFIX.find(([prefix]) => route.template.startsWith(prefix))?.[1];
			const id = parameter === "id" ? byTemplate : OWNED_BY_PARAMETER.get(parameter);
			if (id === undefined) return PROBE_ID;
			owned = true;

			return id;
		});
		if (owned) requests.push({ method: route.method, key: `${route.method} ${route.template}`, path });
	}

	return requests;
}

async function seedOwnerRows(): Promise<void> {
	const now = new Date();
	await client
		.insert(users)
		.values(
			[OWNER.userId, PROBER.userId].map((id) => ({
				id,
				name: id === OWNER.userId ? "Idor owner user" : "Idor prober user",
				email: id === OWNER.userId ? "idor-owner@example.test" : "idor-prober@example.test",
				emailVerified: true,
				role: "user",
				banned: false,
				createdAt: now,
				updatedAt: now,
			})),
		)
		.onConflictDoNothing();
	await client
		.insert(profiles)
		.values([
			{ id: OWNER.profileId, userId: OWNER.userId, name: "Idor owner profile", createdAt: now, updatedAt: now },
			{ id: PROBER.profileId, userId: PROBER.userId, name: "Idor prober profile", createdAt: now, updatedAt: now },
		])
		.onConflictDoNothing();
	await client
		.insert(profilePolicies)
		.values({ id: OWNER.policyId, name: "Idor owner policy", rules: {}, createdAt: now, updatedAt: now })
		.onConflictDoNothing();
	await client
		.insert(notifications)
		.values({
			id: OWNER.notificationId,
			userId: OWNER.userId,
			profileId: OWNER.profileId,
			type: "idor.test",
			title: "Idor owner notification",
			data: {},
			createdAt: now,
			updatedAt: now,
		})
		.onConflictDoNothing();
	await client
		.insert(playlists)
		.values({
			id: OWNER.playlistId,
			profileId: OWNER.profileId,
			kind: "custom",
			name: "Idor owner playlist",
			createdAt: now,
			updatedAt: now,
		})
		.onConflictDoNothing();
	await client
		.insert(sessions)
		.values({
			id: OWNER.sessionId,
			userId: OWNER.userId,
			token: "idor-owner-session-token",
			expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
			createdAt: now,
			updatedAt: now,
		})
		.onConflictDoNothing();
}

beforeEach(async () => {
	await seedOwnerRows();
});

/** Body text of a response, or a marker when it cannot be read. */
async function bodyText(response: Response): Promise<string> {
	try {
		return await response.text();
	} catch {
		return "<unreadable body>";
	}
}

/** The prober's sweep must leave every owner row exactly as seeded; a mutation that "succeeded" shows up here. */
async function ownerRowsUnchanged(): Promise<string[]> {
	const problems: string[] = [];
	const [notification] = await client.select().from(notifications).where(eq(notifications.id, OWNER.notificationId));
	if (notification?.title !== "Idor owner notification") problems.push("the owner's notification changed or disappeared");
	if (notification?.readAt !== null) problems.push("the owner's notification was marked read");
	const [playlist] = await client.select().from(playlists).where(eq(playlists.id, OWNER.playlistId));
	if (playlist?.name !== "Idor owner playlist") problems.push("the owner's playlist changed or disappeared");
	const [session] = await client.select().from(sessions).where(eq(sessions.id, OWNER.sessionId));
	if (session?.token !== "idor-owner-session-token") problems.push("the owner's session changed or disappeared");
	const [profile] = await client.select().from(profiles).where(eq(profiles.id, OWNER.profileId));
	if (profile?.name !== "Idor owner profile") problems.push("the owner's profile changed or disappeared");

	return problems;
}

test("no route hands the other account's rows to a caller, and no answer carries their content", async () => {
	// Pinned so a renamed route cannot silently shrink the sweep to nothing.
	const requests = ownedRequests();
	for (const pinned of [
		"GET /v1/me/profiles/:id/preferences",
		"GET /v1/me/playlists/:playlistId",
		"PATCH /v1/me/notifications/:id",
		"DELETE /v1/me/sessions/:sessionId",
		"PATCH /v1/profile-policies/:id",
		"GET /v1/admin/users/:userId",
	]) {
		expect(requests.map((request) => request.key)).toContain(pinned);
	}

	const findings: string[] = [];
	for (const request of requests) {
		clearRateLimitBuckets();
		const { method } = request;
		const response = await sendWithin(5000, method, request.path, {
			role: "other",
			headers: { "x-profile-id": PROBER.profileId },
			...(hasBody(method) ? { body: {} } : {}),
		});
		if (response === "timeout") {
			findings.push(`${request.key}: timed out`);
			continue;
		}
		if (response.status >= 500) {
			findings.push(`${request.key}: answered ${response.status}`);
			continue;
		}
		const text = await bodyText(response);
		// A successful read of the owner's row is the IDOR itself; a mutation is judged by its result below.
		if (method === "GET" && response.status < 300) findings.push(`${request.key}: read the owner's row (${response.status})`);
		const leaked = OWNER_MARKERS.filter((marker) => text.includes(marker));
		if (leaked.length > 0) findings.push(`${request.key}: leaked ${leaked.join(", ")}`);

		expect(await ownerRowsUnchanged()).toEqual([]);
	}

	expect(findings).toEqual([]);
});
