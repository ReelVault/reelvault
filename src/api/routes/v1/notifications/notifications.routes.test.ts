// awaits: sequential-file — the accounts and notifications are written before each request
import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";

import { seedTwoAccounts } from "../../../../../tests/helpers/accounts.fixture";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { insertNotifications, insertProfiles } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";

const { notificationsRoutes: routes } = await import("./notifications.routes");
const app = new Elysia().use(domainErrorsMiddleware).use(routes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

/** Sends a request as user-1 with profile-1 active. */
async function sendUnreadCount(): Promise<Response> {
	return await app.handle(
		new Request("http://localhost/me/notifications/unread-count", {
			method: "GET",
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
}

/** Sends a request as user-1 with profile-1 active. */
async function sendTypes(): Promise<Response> {
	return await app.handle(
		new Request("http://localhost/me/notifications/types", {
			method: "GET",
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
}

beforeEach(async () => {
	stubs.push(stubSignedInSession("user-1"));
	await seedTwoAccounts(client());
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

test("answers each notification type of the caller once, sorted", async () => {
	await insertNotifications(client(), [
		{ id: "n-1", userId: "user-1", profileId: "profile-1", type: "new_episode", title: "One", data: {} },
		{ id: "n-2", userId: "user-1", profileId: null, type: "system", title: "Two", data: {} },
		{ id: "n-3", userId: "user-1", profileId: "profile-1", type: "new_episode", title: "Three", data: {} },
		{ id: "n-4", userId: "user-1", profileId: "profile-1", type: "download_completed", title: "Four", data: {} },
	]);

	const response = await sendTypes();

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ types: ["download_completed", "new_episode", "system"] });
});

test("leaves out types that belong to another profile or account", async () => {
	await insertProfiles(client(), { id: "profile-3", userId: "user-1", name: "Second" });
	await insertNotifications(client(), [
		{ id: "n-own", userId: "user-1", profileId: "profile-1", type: "system", title: "Mine", data: {} },
		{ id: "n-sibling", userId: "user-1", profileId: "profile-3", type: "sibling_only", title: "Other profile", data: {} },
		{ id: "n-foreign", userId: "user-2", profileId: "profile-2", type: "foreign_only", title: "Other account", data: {} },
	]);

	const response = await sendTypes();

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ types: ["system"] });
});

test("answers an empty type list when the caller has no notifications", async () => {
	const response = await sendTypes();

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ types: [] });
});

test("counts only the caller's unread notifications for the active profile", async () => {
	await insertProfiles(client(), { id: "profile-3", userId: "user-1", name: "Second" });
	await insertNotifications(client(), [
		{ id: "n-1", userId: "user-1", profileId: "profile-1", type: "system", title: "One", data: {} },
		{ id: "n-2", userId: "user-1", profileId: "profile-1", type: "system", title: "Two", data: {}, readAt: new Date() },
		{ id: "n-3", userId: "user-1", profileId: "profile-1", type: "system", title: "Three", data: {} },
		{ id: "n-4", userId: "user-1", profileId: "profile-3", type: "system", title: "Other profile", data: {} },
		{ id: "n-5", userId: "user-2", profileId: "profile-2", type: "system", title: "Other account", data: {} },
	]);

	const response = await sendUnreadCount();

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ count: 2 });
});
