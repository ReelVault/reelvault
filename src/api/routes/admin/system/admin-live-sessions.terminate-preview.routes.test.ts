import { afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { auth } from "@/integrations/better-auth/better-auth.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { adminLiveSessionsRoutes } from "./admin-live-sessions.routes";

const ADMIN_HEADERS = { authorization: "Bearer admin", "content-type": "application/json" };
const db = useTestDatabase();
const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminLiveSessionsRoutes);
const stubs: MethodStub[] = [];

function post(body: unknown): Request {
	return new Request("http://localhost/admin/live-activity/terminate", {
		method: "POST",
		headers: ADMIN_HEADERS,
		body: JSON.stringify(body),
	});
}

beforeEach(async () => {
	await db.client().insert(schema.users).values({
		id: "streams-admin",
		name: "streams-admin",
		email: "streams-admin@example.com",
		emailVerified: true,
		role: "admin",
	});
	stubs.push(
		stubMethod(auth.api, "getSession", async () => ({
			user: {
				id: "streams-admin",
				name: "streams-admin",
				email: "streams-admin@example.com",
				emailVerified: true,
				role: "admin" as const,
				banned: false,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			session: { id: "session-streams-admin" },
		})),
		stubMethod(streamingManager, "getSessionAccess", (sessionId: string) =>
			sessionId === "live-1" ? { mediaFileId: "media-1", profileId: undefined } : undefined,
		),
		stubMethod(streamingManager, "getTerminatedSession", () => undefined),
		stubMethod(streamingManager, "releaseSession", () => {
			throw new Error("a dry run must never release a stream");
		}),
	);
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

test("a bulk terminate preview reports live and missing sessions without releasing them", async () => {
	const response = await app.handle(post({ sessionIds: ["live-1", "missing-1"], reason: "maintenance", dryRun: true }));

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		terminated: 1,
		failed: 1,
		dryRun: true,
		wouldTerminate: 1,
		results: [
			{ sessionId: "live-1", success: true },
			{ sessionId: "missing-1", success: false, errorCode: "stream.session_not_found" },
		],
	});
});
