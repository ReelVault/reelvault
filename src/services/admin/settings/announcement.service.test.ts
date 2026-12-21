import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { systemSettingsRepository } from "@/repositories/admin/system-settings.repository";
import {
	getCachedResponseBody,
	invalidateResponseBodies,
	responseCacheKey,
	setCachedResponseBody,
} from "@/utils/cache/response-body.cache";

import { selectAdminAuditLogs } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { announcementService } from "./announcement.service";

const db = useTestDatabase();
const ISO_TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const SCRIPT_URL = ["javascript", "alert(1)"].join(":");

beforeEach(async () => {
	// Audit rows reference the administrator who made the change.
	await databaseFactory
		.getClient()
		.insert(schema.users)
		.values({ id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" });
});

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
	invalidateResponseBodies();
});

describe("announcementService persistence", () => {
	test("saves the banner as one system setting row with server-owned identity", async () => {
		const saved = await announcementService.save(
			{ title: "Maintenance", message: "Back at 10", link: "https://reelvault.org/status", level: "warning", active: true },
			{ actorUserId: "admin-1" },
		);

		expect(saved).toMatchObject({
			id: "announcement",
			title: "Maintenance",
			message: "Back at 10",
			link: "https://reelvault.org/status",
			level: "warning",
			active: true,
		});
		expect(saved.updatedAt).toMatch(ISO_TIMESTAMP);

		const [row] = await systemSettingsRepository.list();
		expect(row).toMatchObject({ key: "system.announcement", lastModifiedBy: "admin-1" });
		expect(JSON.parse(row?.value ?? "null")).toMatchObject({ title: "Maintenance", level: "warning", active: true });
		expect(await announcementService.get()).toEqual(saved);
	});

	test("a partial update keeps the fields the administrator did not send", async () => {
		await announcementService.save({ title: "Maintenance", message: "Back at 10", level: "warning", active: true });
		await announcementService.save({ active: false });

		expect(await announcementService.get()).toMatchObject({
			title: "Maintenance",
			message: "Back at 10",
			level: "warning",
			active: false,
		});
	});

	test("a null link clears the call to action", async () => {
		await announcementService.save({ title: "News", message: "New release", link: "https://reelvault.org", level: "info", active: true });
		await announcementService.save({ link: null });

		const current = await announcementService.get();
		expect(current).toMatchObject({ title: "News", level: "info", active: true });
		expect(current?.link).toBeUndefined();
	});

	test("markup in a text field is stored as plain text", async () => {
		await announcementService.save({
			title: "<script>alert(1)</script>",
			message: "<img src=x onerror=alert(1)>",
			level: "info",
			active: true,
		});

		expect(await announcementService.get()).toMatchObject({
			title: "<script>alert(1)</script>",
			message: "<img src=x onerror=alert(1)>",
		});
	});

	test("removing the banner drops the row and leaves no announcement", async () => {
		await announcementService.save({ title: "News", message: "New release", level: "info", active: true });
		await announcementService.remove();

		expect(await systemSettingsRepository.list()).toEqual([]);
		expect(await announcementService.get()).toBeNull();
	});
});

describe("announcementService validation", () => {
	test("accepts a root-relative link alongside absolute http and https links", async () => {
		await announcementService.save({ title: "News", message: "New release", link: "/admin/settings", level: "info", active: true });

		expect((await announcementService.get())?.link).toBe("/admin/settings");

		await announcementService.save({ link: "/admin/settings?tab=general" });
		expect((await announcementService.get())?.link).toBe("/admin/settings?tab=general");

		await announcementService.save({ link: "http://reelvault.org/news" });
		expect((await announcementService.get())?.link).toBe("http://reelvault.org/news");
	});

	test("refuses unsafe link forms and leaves the saved banner alone", async () => {
		await announcementService.save({ title: "News", message: "New release", link: "/admin/settings", level: "info", active: true });

		const rejected = [
			SCRIPT_URL,
			"data:text/html,hello",
			"//evil.example/path",
			String.raw`/admin\settings`,
			"/admin\u0000settings",
			"   ",
			`/${"a".repeat(2048)}`,
		];
		for (const link of rejected) {
			await expect(announcementService.save({ link })).rejects.toMatchObject({
				category: "validation",
				code: "announcement.invalid_link",
			});
		}

		expect(await announcementService.get()).toMatchObject({ link: "/admin/settings" });
	});
});

describe("announcementService visibility", () => {
	test("a stored banner with an unsafe link is not published", async () => {
		systemSettingsStore.setRuntimeValue(
			"system.announcement",
			JSON.stringify({
				id: "announcement",
				title: "Unsafe",
				message: "Click",
				link: SCRIPT_URL,
				level: "info",
				active: true,
				updatedAt: "2026-01-02T03:04:05.000Z",
			}),
		);

		expect(await announcementService.getActive()).toBeNull();
	});

	test("only an active banner is published", async () => {
		await announcementService.save({ title: "Draft", message: "Not yet", level: "info", active: false });

		expect(await announcementService.getActive()).toBeNull();

		await announcementService.save({ active: true });

		expect(await announcementService.getActive()).toMatchObject({ title: "Draft", active: true });
	});
});

describe("announcementService change effects", () => {
	const bootstrapKey = responseCacheKey({ pathWithQuery: "/v1/bootstrap", cookie: "c", profileId: "", auth: "", apiKey: "" });

	test("a saved banner flushes cached response bodies", async () => {
		setCachedResponseBody(bootstrapKey, {
			etag: "e",
			body: new TextEncoder().encode("{}"),
			bodyByteLength: 2,
			expiresAt: Date.now() + 60_000,
			encoded: new Map(),
		});

		await announcementService.save({ title: "News", message: "New release", level: "info", active: true });

		expect(getCachedResponseBody(bootstrapKey)).toBeUndefined();
	});

	test("removing the banner flushes cached response bodies", async () => {
		await announcementService.save({ title: "News", message: "New release", level: "info", active: true });
		setCachedResponseBody(bootstrapKey, {
			etag: "e",
			body: new TextEncoder().encode("{}"),
			bodyByteLength: 2,
			expiresAt: Date.now() + 60_000,
			encoded: new Map(),
		});

		await announcementService.remove();

		expect(getCachedResponseBody(bootstrapKey)).toBeUndefined();
	});

	test("each change records an audit entry with the resulting banner", async () => {
		await announcementService.save({ title: "News", message: "New release", level: "info", active: true }, { actorUserId: "admin-1" });
		await announcementService.save({ active: false }, { actorUserId: "admin-1" });
		// recordAuditSafe detaches its write — one macrotask flushes the microtask chain.
		await Bun.sleep(0);

		const entries = await selectAdminAuditLogs(db.client());
		expect(entries).toHaveLength(2);
		expect(entries[0]).toMatchObject({ action: "create", resourceType: "announcement", actorUserId: "admin-1" });
		expect(JSON.parse(entries[0]?.afterJson ?? "null")).toMatchObject({ title: "News", active: true });
		expect(entries[1]).toMatchObject({ action: "update", resourceType: "announcement", actorUserId: "admin-1" });
		expect(JSON.parse(entries[1]?.afterJson ?? "null")).toMatchObject({ title: "News", active: false });
	});
});
