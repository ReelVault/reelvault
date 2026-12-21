import { expect, test } from "bun:test";

import { toResourceActionContext } from "@/services/auth/permissions/resource-actions.service";

import { seedTitle } from "../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { readLegacyDetailsView } from "./api-1-6-details.reader";

const db = useTestDatabase();

test("attaches title actions while keeping the details view fields", async () => {
	await seedTitle(db.client());
	const context = toResourceActionContext(
		{ role: "user" },
		{ id: "profile-1" },
		{ trickplay: false, downloads: true, cast: false, discovery: false },
	);

	const view = await readLegacyDetailsView("meta-1", "profile-1", context);

	expect(view.actions).toEqual({
		play: { allowed: true },
		download: { allowed: true },
		edit: { allowed: false, code: "permission.denied" },
		delete: { allowed: false, code: "permission.denied" },
		refresh: { allowed: false, code: "permission.denied" },
		identify: { allowed: false, code: "permission.denied" },
		manage: { allowed: false, code: "permission.denied" },
	});
	expect(view.metadata.title).toBe("Heat");
	expect(view.mediaFiles[0]?.fileName).toBe("heat.mkv");
	expect(view.userState.inDefaultList).toBe(false);
});
