import { expect, test } from "bun:test";

import { toResourceActionContext } from "@/services/auth/permissions/resource-actions.service";

import { seedTitle } from "../../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { getById } from "./queries.reader";

const db = useTestDatabase();

test("attaches server-owned actions to a media file detail without dropping its technical fields", async () => {
	await seedTitle(db.client());
	const context = toResourceActionContext(
		{ role: "admin" },
		{ id: "profile-1" },
		{ trickplay: false, downloads: true, cast: false, discovery: false },
	);

	const file = await getById("mf-1", undefined, context);

	expect(file.actions).toEqual({
		play: { allowed: true },
		download: { allowed: true },
		edit: { allowed: true },
		delete: { allowed: true },
		refresh: { allowed: true },
		identify: { allowed: true },
		manage: { allowed: true },
	});
	expect(file.fileName).toBe("heat.mkv");
	expect(file.filePath).toBe("/heat.mkv");
	expect(file.isEnabled).toBe(true);
});

test("keeps a regular user's playback but denies file management on the detail DTO", async () => {
	await seedTitle(db.client());
	const context = toResourceActionContext(
		{ role: "user" },
		{ id: "profile-1" },
		{ trickplay: false, downloads: true, cast: false, discovery: false },
	);

	const file = await getById("mf-1", undefined, context);

	expect(file.actions).toEqual({
		play: { allowed: true },
		download: { allowed: true },
		edit: { allowed: false, code: "permission.denied" },
		delete: { allowed: false, code: "permission.denied" },
		refresh: { allowed: false, code: "permission.denied" },
		identify: { allowed: false, code: "permission.denied" },
		manage: { allowed: false, code: "permission.denied" },
	});
	expect(file.metadataId).toBe("meta-1");
});
