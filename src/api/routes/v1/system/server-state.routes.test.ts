import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { setupRoutes } from "@/api/routes/v1/auth/setup.routes";
import { meRoutes } from "@/api/routes/v1/users/me.routes";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { apiKeysService } from "@/services/admin/access/api-keys.service";
import { announcementService } from "@/services/admin/settings/announcement.service";
import { firstRunSetupService } from "@/services/auth/bootstrap/setup/setup/first-run-setup.service";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { announcementRoutes } from "./announcement.routes";

const USER_PAGES = ["home", "library", "search", "history", "collections", "playlists", "player", "settings", "my", "downloads", "remote"];
const ADMIN_PAGES = [
	"admin.dashboard",
	"admin.libraries",
	"admin.metadata",
	"admin.media",
	"admin.users",
	"admin.plugins",
	"admin.settings",
	"admin.audit",
	"admin.jobs",
	"admin.updates",
	"admin.backups",
];
const ALL_PERMISSIONS = [
	"admin.access",
	"library.manage",
	"metadata.edit",
	"metadata.delete",
	"metadata.refresh",
	"media.manage",
	"user.manage",
	"plugin.manage",
	"server.update",
	"settings.manage",
	"audit.read",
	"download.manage",
	"playback.play",
	"playlists.manage.own",
];

const { client } = useTestDatabase();
const app = new Elysia({ prefix: "/v1" }).use(domainErrorsMiddleware).use(setupRoutes).use(announcementRoutes).use(meRoutes);
const stubs: MethodStub[] = [];

beforeEach(async () => {
	clearRateLimitBuckets();
	await client()
		.insert(schema.users)
		.values([
			{ id: "user-1", name: "User", email: "user@example.com", emailVerified: true },
			{ id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" },
		]);
	await client()
		.insert(schema.profiles)
		.values([
			{ id: "profile-1", userId: "user-1", name: "Ada" },
			{ id: "admin-profile", userId: "admin-1", name: "Root" },
		]);
	profilesRepository.invalidateCached("profile-1");
	profilesRepository.invalidateCached("admin-profile");
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	profilesRepository.invalidateCached("profile-1");
	profilesRepository.invalidateCached("admin-profile");
	systemSettingsStore.clearRuntimeValues();
});

/** Every field the state reads in this file can return; each test asserts only the ones it needs. */
interface StateBody {
	required?: boolean;
	next?: string;
	permissions?: string[];
	profileSelectionRequired?: boolean;
	admin?: string[];
	user?: string[];
	hidden?: string[];
	pluginPages?: string[];
}

async function read(path: string, headers: HeadersInit = {}): Promise<{ status: number; body: StateBody }> {
	const response = await app.handle(new Request(`http://localhost/v1${path}`, { headers }));

	return { status: response.status, body: await response.json() };
}

const USER_AUTH = { authorization: "Bearer test", "x-profile-id": "profile-1" };

test("an anonymous caller is sent to login and has no permissions or navigation", async () => {
	const setup = await read("/setup");

	expect(setup.status).toBe(200);
	expect(setup.body).toMatchObject({ required: false, next: "login" });
	expect((await read("/me/permissions")).status).toBe(401);
	expect((await read("/me/navigation")).status).toBe(401);
});

test("a user with a selected profile gets self-service permissions, app next and the user navigation", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const setup = await read("/setup", USER_AUTH);
	const permissions = await read("/me/permissions", USER_AUTH);
	const navigation = await read("/me/navigation", USER_AUTH);

	expect(setup.body.next).toBe("app");
	expect(permissions.body).toMatchObject({ permissions: ["playback.play", "playlists.manage.own"], profileSelectionRequired: false });
	expect(navigation.body).toEqual({ admin: [], user: USER_PAGES, hidden: ADMIN_PAGES, pluginPages: [] });
});

test("an admin with a selected profile gets every permission and the admin navigation", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));
	const headers = { authorization: "Bearer test", "x-profile-id": "admin-profile" };

	const permissions = await read("/me/permissions", headers);
	const navigation = await read("/me/navigation", headers);

	expect(permissions.body.permissions).toEqual(ALL_PERMISSIONS);
	expect(navigation.body.admin).toEqual(ADMIN_PAGES);
	expect(navigation.body.hidden).toEqual([]);
});

test("an administrator using a read-only API key is offered no admin permissions or pages", async () => {
	stubs.push(
		stubMethod(apiKeysService, "authenticate", async () => ({
			id: "key-readonly",
			scope: "read_only",
			expiresAt: null,
			user: { id: "admin-1", name: "Admin", email: "admin@example.com", role: "admin", banned: false, banExpires: null },
		})),
	);
	const headers = { "x-api-key": "rv_readonly", "x-profile-id": "admin-profile" };

	const permissions = await read("/me/permissions", headers);
	const navigation = await read("/me/navigation", headers);

	expect(permissions.status).toBe(200);
	expect(permissions.body.permissions).toEqual(["playback.play", "playlists.manage.own"]);
	expect(navigation.status).toBe(200);
	expect(navigation.body.admin).toEqual([]);
	expect(navigation.body.hidden).toEqual(ADMIN_PAGES);
});

test("a user without a selected profile is sent to the profile picker", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const headers = { authorization: "Bearer test" };

	const setup = await read("/setup", headers);
	const permissions = await read("/me/permissions", headers);

	expect(setup.body.next).toBe("profiles");
	expect(permissions.body.profileSelectionRequired).toBe(true);
});

test("an unconfigured server sends the caller to setup", async () => {
	await client().delete(schema.users);

	const { status, body } = await read("/setup");

	expect(status).toBe(200);
	expect(body).toMatchObject({ required: true, next: "setup" });
});

test("the announcement is a 404 while none is published", async () => {
	expect((await read("/announcement")).status).toBe(404);
});

test("an active announcement is published with its text and level", async () => {
	await announcementService.save({
		title: "Maintenance",
		message: "Back at 10",
		link: "https://reelvault.org/status",
		level: "critical",
		active: true,
	});

	const { status, body } = await read("/announcement");

	expect(status).toBe(200);
	expect(body).toMatchObject({
		id: "announcement",
		title: "Maintenance",
		message: "Back at 10",
		link: "https://reelvault.org/status",
		level: "critical",
		active: true,
	});
});

test("a saved but inactive announcement stays hidden until an administrator activates it", async () => {
	await announcementService.save({ title: "Draft", message: "Not yet", level: "warning", active: false });
	expect((await read("/announcement")).status).toBe(404);

	await announcementService.save({ active: true });

	const { status, body } = await read("/announcement");
	expect(status).toBe(200);
	expect(body).toMatchObject({ title: "Draft", level: "warning", active: true });
});

test("the setup state carries the labeled LAN endpoints of a server that still needs setup", async () => {
	const lanEndpoints = [
		{
			url: "http://192.168.1.10:3030",
			address: "192.168.1.10",
			family: "IPv4" as const,
			interface: "eth0",
			label: "eth0 (IPv4)",
		},
		{
			url: "http://[fe80::1]:3030",
			address: "fe80::1",
			family: "IPv6" as const,
			interface: "eth0",
			label: "eth0 (IPv6)",
		},
	];
	stubs.push(
		stubMethod(firstRunSetupService, "getStatus", async () => ({
			required: true,
			tokenRequired: false,
			lanAddresses: ["http://192.168.1.10:3030", "http://[fe80::1]:3030"],
			lanEndpoints,
			discoveryEnabled: true,
		})),
	);

	const { body } = await read("/setup");

	expect(body).toMatchObject({
		required: true,
		next: "setup",
		lanAddresses: ["http://192.168.1.10:3030", "http://[fe80::1]:3030"],
		lanEndpoints,
		discoveryEnabled: true,
	});
});
