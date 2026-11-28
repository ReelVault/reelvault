import { afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/domain-errors.middleware";
import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { systemSettingsRepository } from "@/repositories/system-settings.repository";
import { stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { adminAnnouncementRoutes } from "./admin-announcement.routes";

useTestDatabase();

const app = new Elysia().use(domainErrorsMiddleware).use(adminAnnouncementRoutes);
const stubs: MethodStub[] = [];
const ISO_TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const SCRIPT_URL = ["javascript", "alert(1)"].join(":");

beforeEach(async () => {
	// The audit row written by a banner change references the acting administrator.
	await databaseFactory
		.getClient()
		.insert(schema.users)
		.values({ id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	systemSettingsStore.clearRuntimeValues();
});

function announcementRequest(method: "GET" | "POST" | "PUT" | "DELETE", body?: unknown): Request {
	return new Request("http://localhost/announcement", {
		method,
		headers: { authorization: "Bearer admin", ...(body === undefined ? {} : { "content-type": "application/json" }) },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
}

async function createBanner(): Promise<void> {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const response = await app.handle(
		announcementRequest("POST", { title: "Maintenance", message: "Back at 10", level: "warning", active: true }),
	);
	expect(response.status).toBe(200);
}

test("the announcement endpoint rejects unauthenticated requests", async () => {
	const response = await app.handle(new Request("http://localhost/announcement"));

	expect(response.status).toBe(401);
});

test("a signed-in non-admin cannot change the announcement", async () => {
	stubs.push(stubSignedInSession("user-1", "user"));

	const response = await app.handle(announcementRequest("POST", { title: "News", message: "Hello", level: "info", active: true }));

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "auth.admin_required" });
	expect(await systemSettingsRepository.list()).toEqual([]);
});

test("an admin creates the banner through POST", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));

	const response = await app.handle(
		announcementRequest("POST", {
			title: "Maintenance",
			message: "Back at 10",
			link: "https://reelvault.org/status",
			level: "warning",
			active: true,
		}),
	);

	expect(response.status).toBe(200);
	const body = await response.json();
	expect(body).toMatchObject({
		id: "announcement",
		title: "Maintenance",
		message: "Back at 10",
		link: "https://reelvault.org/status",
		level: "warning",
		active: true,
	});
	expect(body.updatedAt).toMatch(ISO_TIMESTAMP);
});

test("an admin reads the stored banner through GET", async () => {
	await createBanner();

	const response = await app.handle(announcementRequest("GET"));

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ title: "Maintenance", message: "Back at 10", level: "warning", active: true });
});

test("PUT toggles active without changing the other fields", async () => {
	await createBanner();

	const response = await app.handle(announcementRequest("PUT", { active: false }));

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ title: "Maintenance", message: "Back at 10", level: "warning", active: false });
});

test("PUT with a null link clears the call to action", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	await app.handle(
		announcementRequest("POST", {
			title: "Maintenance",
			message: "Back at 10",
			link: "https://reelvault.org/status",
			level: "warning",
			active: true,
		}),
	);

	const response = await app.handle(announcementRequest("PUT", { link: null }));

	expect(response.status).toBe(200);
	const body = await response.json();
	expect(body).toMatchObject({ title: "Maintenance", level: "warning", active: true });
	expect(body.link).toBeUndefined();
});

test("DELETE removes the banner and GET then reports none", async () => {
	await createBanner();

	const deleted = await app.handle(announcementRequest("DELETE"));
	expect(deleted.status).toBe(200);
	expect(await deleted.json()).toEqual({ success: true });

	const response = await app.handle(announcementRequest("GET"));
	expect(response.status).toBe(200);
	expect(await response.json()).toBeNull();
	expect(await systemSettingsRepository.list()).toEqual([]);
});

test("POST accepts a root-relative link", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));

	const response = await app.handle(
		announcementRequest("POST", { title: "News", message: "Hello", link: "/admin/settings", level: "info", active: true }),
	);

	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ link: "/admin/settings" });
});

test("POST refuses a script link", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));

	const response = await app.handle(
		announcementRequest("POST", { title: "News", message: "Hello", link: SCRIPT_URL, level: "info", active: true }),
	);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "announcement.invalid_link" });
	expect(await systemSettingsRepository.list()).toEqual([]);
});

test("POST refuses protocol-relative, data, backslash and over-long links", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));

	const rejected = ["//evil.example", "data:text/html,hello", String.raw`/admin\settings`, `/${"a".repeat(2048)}`];
	for (const link of rejected) {
		const response = await app.handle(announcementRequest("POST", { title: "News", message: "Hello", link, level: "info", active: true }));

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ code: "announcement.invalid_link" });
	}

	expect(await systemSettingsRepository.list()).toEqual([]);
});

test("POST refuses an unknown level", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));

	const response = await app.handle(announcementRequest("POST", { title: "News", message: "Hello", level: "notice", active: true }));

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "announcement.invalid_level" });
	expect(await systemSettingsRepository.list()).toEqual([]);
});
