import { afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { systemSettingsStore } from "@/config/system-settings.store";
import { API_CONTRACT_VERSION } from "@/config/version.constants";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { announcementService } from "@/services/admin/settings/announcement.service";
import { firstRunSetupService } from "@/services/auth/bootstrap/setup/setup/first-run-setup.service";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { bootstrapRoutes } from "./bootstrap.routes";

interface BootstrapBody {
	server: { version: string; apiContractVersion: string; minWebVersion: string; status: string };
	setup: { required: boolean; tokenRequired: boolean; next: string };
	session: {
		user: { id: string; role: string };
		profile: { id: string; userId: string; name: string } | null;
		permissions: string[];
		capabilities: Record<string, boolean>;
		profileSelectionRequired: boolean;
	} | null;
	navigation: { admin: string[]; user: string[]; hidden: string[]; pluginPages: string[] };
	preferences: { effective: { profileId: string } } | null;
	announcement?: {
		id: string;
		title: string;
		message: string;
		link?: string;
		level: string;
		active: boolean;
		updatedAt: string;
	} | null;
}

const USER_PAGES = ["home", "library", "search", "history", "collections", "playlists", "player", "settings", "my", "watchlist"];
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
	"watchlist.manage.own",
];

const { client } = useTestDatabase();
const app = new Elysia({ prefix: "/v1" }).use(domainErrorsMiddleware).use(bootstrapRoutes);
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

async function getBootstrap(headers: HeadersInit = {}): Promise<{ status: number; body: BootstrapBody }> {
	const response = await app.handle(new Request("http://localhost/v1/bootstrap", { headers }));

	return { status: response.status, body: (await response.json()) as BootstrapBody };
}

test("an anonymous caller gets a public payload with a null session and a login next step", async () => {
	const { status, body } = await getBootstrap();

	expect(status).toBe(200);
	expect(body.server.apiContractVersion).toBe(API_CONTRACT_VERSION);
	expect(body.server.minWebVersion).toBe(API_CONTRACT_VERSION);
	expect(body.setup).toMatchObject({ required: false, next: "login" });
	expect(body.session).toBeNull();
	expect(body.navigation).toEqual({
		admin: [],
		user: [],
		hidden: [...ADMIN_PAGES, ...USER_PAGES],
		pluginPages: [],
	});
	expect(body.preferences).toBeNull();
});

test("a user with a selected profile gets self-service permissions, app next and effective preferences", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const { status, body } = await getBootstrap({ authorization: "Bearer test", "x-profile-id": "profile-1" });

	expect(status).toBe(200);
	expect(body.setup.next).toBe("app");
	expect(body.session).toMatchObject({
		user: { id: "user-1", role: "user" },
		profile: { id: "profile-1", userId: "user-1", name: "Ada" },
		permissions: ["playback.play", "watchlist.manage.own"],
		profileSelectionRequired: false,
	});
	expect(Object.keys(body.session?.profile ?? {})).not.toContain("pin");
	expect(body.navigation).toEqual({
		admin: [],
		user: USER_PAGES,
		hidden: ADMIN_PAGES,
		pluginPages: [],
	});
	expect(body.preferences?.effective.profileId).toBe("profile-1");
});

test("an admin with a selected profile gets every permission and the admin navigation", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));

	const { status, body } = await getBootstrap({ authorization: "Bearer test", "x-profile-id": "admin-profile" });

	expect(status).toBe(200);
	expect(body.session?.user.role).toBe("admin");
	expect(body.session?.permissions).toEqual(ALL_PERMISSIONS);
	expect(body.session?.profileSelectionRequired).toBe(false);
	expect(body.setup.next).toBe("app");
	expect(body.navigation.admin).toEqual(ADMIN_PAGES);
	expect(body.navigation.hidden).toEqual([]);
});

test("a user without a selected profile is sent to the profile picker", async () => {
	stubs.push(stubSignedInSession("user-1"));

	const { status, body } = await getBootstrap({ authorization: "Bearer test" });

	expect(status).toBe(200);
	expect(body.setup.next).toBe("profiles");
	expect(body.session?.profile).toBeNull();
	expect(body.session?.profileSelectionRequired).toBe(true);
	expect(body.preferences).toBeNull();
});

test("an unconfigured server sends the caller to setup", async () => {
	await client().delete(schema.users);

	const { status, body } = await getBootstrap();

	expect(status).toBe(200);
	expect(body.setup.required).toBe(true);
	expect(body.setup.next).toBe("setup");
	expect(body.session).toBeNull();
});

test("bootstrap carries null when no announcement is published", async () => {
	const { status, body } = await getBootstrap();

	expect(status).toBe(200);
	expect(body.announcement).toBeNull();
});

test("bootstrap publishes an active announcement with its text and level", async () => {
	await announcementService.save({
		title: "Maintenance",
		message: "Back at 10",
		link: "https://reelvault.org/status",
		level: "critical",
		active: true,
	});

	const { status, body } = await getBootstrap();

	expect(status).toBe(200);
	expect(body.announcement).toMatchObject({
		id: "announcement",
		title: "Maintenance",
		message: "Back at 10",
		link: "https://reelvault.org/status",
		level: "critical",
		active: true,
	});
});

test("bootstrap hides an announcement that is saved but inactive", async () => {
	await announcementService.save({ title: "Draft", message: "Not yet", level: "info", active: false });

	const { status, body } = await getBootstrap();

	expect(status).toBe(200);
	expect(body.announcement).toBeNull();
});

test("bootstrap publishes an announcement once an administrator activates it", async () => {
	await announcementService.save({ title: "Draft", message: "Not yet", level: "warning", active: false });
	expect((await getBootstrap()).body.announcement).toBeNull();

	await announcementService.save({ active: true });

	const { status, body } = await getBootstrap();
	expect(status).toBe(200);
	expect(body.announcement).toMatchObject({ title: "Draft", level: "warning", active: true });
});

test("the bootstrap setup block carries the LAN addresses of a server that still needs setup", async () => {
	stubs.push(
		stubMethod(firstRunSetupService, "getStatus", async () => ({
			required: true,
			tokenRequired: false,
			lanAddresses: ["http://192.168.1.10:3030"],
			discoveryEnabled: true,
		})),
	);

	const { body } = await getBootstrap();

	expect(body.setup).toMatchObject({ required: true, next: "setup", lanAddresses: ["http://192.168.1.10:3030"], discoveryEnabled: true });
});
