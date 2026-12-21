import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { eq } from "drizzle-orm";

import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { discoverSnapshotStore } from "@/services/users/discover/discover-snapshot.store";
import { buildDiscoverFullView } from "@/services/users/discover/discover-view.builder";
import { fileExists } from "@/utils/filesystem/file.utils";

import { insertImages, insertProfiles, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTempDir } from "../../../../tests/helpers/temp-dir.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { cleanupDeletedAccountFiles } from "./account-file-cleanup.service";

const db = useTestDatabase();
const tempDir = useTempDir("rv-account-cleanup-");
const defaultSnapshotDirectory = (): string => serverConfig.paths.cache;

beforeEach(async () => {
	await insertUsers(db.client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(db.client(), { id: "profile-1", userId: "user-1", name: "Ann", avatarUrl: "/v1/images/avatar-1" });
});

afterEach(() => {
	systemSettingsStore.deleteRuntimeValues(["paths.downloads"]);
	discoverSnapshotStore.setDirectory(defaultSnapshotDirectory);
});

describe("cleanupDeletedAccountFiles", () => {
	test("reaps the avatar row and file a deleted account left behind", async () => {
		const avatarPath = join(serverConfig.paths.images, "profiles", "avatar-1.webp");
		mkdirSync(dirname(avatarPath), { recursive: true });
		writeFileSync(avatarPath, Buffer.from([1, 2, 3]));
		const old = new Date(Date.now() - 3_600_000);
		utimesSync(avatarPath, old, old);
		await insertImages(db.client(), {
			id: "avatar-1",
			stableKey: "profile:profile-1:avatar",
			localPath: avatarPath,
			contentType: "image/webp",
		});

		// The deletion cascade removes the profile; the image row and its file are left behind.
		await db.client().delete(schema.users).where(eq(schema.users.id, "user-1"));
		expect(await db.client().select().from(schema.profiles).where(eq(schema.profiles.id, "profile-1"))).toEqual([]);
		await cleanupDeletedAccountFiles(["/v1/images/avatar-1"]);

		expect(await db.client().select().from(schema.images).where(eq(schema.images.id, "avatar-1"))).toEqual([]);
		expect(await fileExists(avatarPath)).toBe(false);
	});

	test("removes the download artifacts of a deleted account", async () => {
		const downloadsRoot = join(tempDir(), "downloads");
		systemSettingsStore.setRuntimeValue("paths.downloads", downloadsRoot);
		const artifact = join(downloadsRoot, "11111111-1111-1111-1111-111111111111");
		mkdirSync(artifact, { recursive: true });
		writeFileSync(join(artifact, "movie.mkv"), "downloaded");

		await cleanupDeletedAccountFiles([]);

		expect(await fileExists(artifact)).toBe(false);
	});

	test("removes the discover snapshots of a deleted account", async () => {
		const snapshotDirectory = join(tempDir(), "cache");
		discoverSnapshotStore.setDirectory(() => snapshotDirectory);
		await discoverSnapshotStore.put("profile-1", await buildDiscoverFullView("profile-1"));
		expect(readdirSync(snapshotDirectory).length).toBe(1);

		await db.client().delete(schema.users).where(eq(schema.users.id, "user-1"));
		await cleanupDeletedAccountFiles([]);

		expect(readdirSync(snapshotDirectory)).toEqual([]);
	});
});
