import { afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { apiRouter } from "@/api/routes/api.routes";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../tests/helpers/method-stub.helper";
import { insertNotifications, insertProfiles, insertUsers, selectNotifications } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { createLegacyApiRoutes } from "./api-1-6.routes";

const { client } = useTestDatabase();
const app = new Elysia()
	.use(domainErrorsMiddleware)
	.use(apiRouter)
	.use(createLegacyApiRoutes((request) => apiRouter.handle(request)));
const stubs: MethodStub[] = [];

beforeEach(async () => {
	profilesRepository.invalidateCached("profile-1");
	await insertUsers(client(), [
		{ id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true },
		{ id: "user-2", name: "Other", email: "other@example.com", emailVerified: true },
	]);
	await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Default" });
	await insertNotifications(client(), [
		{ id: "n-episode", userId: "user-1", profileId: "profile-1", type: "new_episode", title: "Episode", data: {} },
		{ id: "n-system", userId: "user-1", profileId: "profile-1", type: "system", title: "System", data: {} },
		{
			id: "n-read",
			userId: "user-1",
			profileId: "profile-1",
			type: "system",
			title: "Read",
			data: {},
			readAt: new Date("2026-01-01T00:00:00.000Z"),
		},
		{ id: "n-other", userId: "user-2", profileId: null, type: "new_episode", title: "Theirs", data: {} },
	]);
	stubs.push(stubSignedInSession("user-1"));
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	profilesRepository.invalidateCached("profile-1");
});

const SESSION_COOKIE = "better-auth.session_token=test; current_profile_id=profile-1";

/** A request as a 1.6 client sends it; the session itself is stubbed, the cookie only makes the request carry credentials. */
function legacy(method: string, path: string, body?: unknown, cookie: string | null = SESSION_COOKIE): Promise<Response> {
	const headers = new Headers();
	if (cookie) headers.set("cookie", cookie);
	if (body !== undefined) headers.set("content-type", "application/json");

	return app.handle(new Request(`http://localhost/v1${path}`, { method, headers, body: body === undefined ? null : JSON.stringify(body) }));
}

async function unreadIds(): Promise<string[]> {
	const rows = await selectNotifications(client());

	return rows
		.filter((row) => row.readAt === null)
		.map((row) => row.id)
		.toSorted();
}

test("the 1.6 unread count answers the caller's unread notifications as { count }", async () => {
	const response = await legacy("GET", "/notifications/unread-count");

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ count: 2 });
});

test("marking all notifications of one type read keeps the 1.6 { success } answer and leaves other types unread", async () => {
	const response = await legacy("PATCH", "/notifications", { all: true, type: "new_episode" });

	expect(await response.json()).toEqual({ success: true });
	expect(await unreadIds()).toEqual(["n-other", "n-system"]);
});

test("deleting a notification answers the 1.6 { deleted } count and removes only that row", async () => {
	const response = await legacy("DELETE", "/notifications/n-system");

	expect(await response.json()).toEqual({ deleted: 1 });
	expect((await selectNotifications(client())).map((row) => row.id).toSorted()).toEqual(["n-episode", "n-other", "n-read"]);
});

test("a legacy answer is flagged as deprecated", async () => {
	const response = await legacy("GET", "/notifications/unread-count");

	expect(response.headers.get("deprecation")).toBe("true");
});

test("a legacy route refuses an unauthenticated caller like its 1.7 route does", async () => {
	const response = await legacy("GET", "/notifications/unread-count", undefined, null);

	expect(response.status).toBe(401);
});
