import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import {
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertMovies,
	insertPlaybackProgress,
	insertProfiles,
	insertVerifiedUser,
	selectPlaybackProgress,
} from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { adminUsersRoutes } from "./admin-users.routes";

const app = new Elysia({ prefix: "/admin" }).use(domainErrorsMiddleware).use(adminUsersRoutes);
const db = useTestDatabase();
const stubs: MethodStub[] = [];
const TRANSFER = { sourceProfileId: "source", targetProfileId: "target", metadataId: "show", mode: "copy" } as const;

function request(path: string, payload: unknown = TRANSFER) {
	return app.handle(
		new Request(`http://localhost/admin${path}`, {
			method: "POST",
			headers: { authorization: "Bearer test", "content-type": "application/json" },
			body: JSON.stringify(payload),
		}),
	);
}

beforeEach(async () => {
	clearRateLimitBuckets();
	await insertVerifiedUser(db.client(), "admin-1", "Admin");
	await insertVerifiedUser(db.client(), "user-1", "Owner");
	await insertProfiles(db.client(), { id: "source", userId: "user-1", name: "Source" });
	await insertProfiles(db.client(), { id: "target", userId: "user-1", name: "Target" });
	const [library] = await insertLibraries(db.client(), { name: "Shows", type: "tv_shows" });
	if (!library) throw new Error("Expected the library to be inserted");
	await insertMetadata(db.client(), { id: "show", stableKey: "show", title: "Show", type: "tv_show", releaseDate: "2020-01-01" });
	await insertMovies(db.client(), { id: "movie-entry", stableKey: "movie-entry", metadataId: "show" });
	await insertMediaFiles(db.client(), {
		id: "file-1",
		libraryId: library.id,
		metadataId: "show",
		movieId: "movie-entry",
		filePath: "/media/show/1.mkv",
		fileName: "1.mkv",
	});
	await insertPlaybackProgress(db.client(), {
		id: "source-progress",
		profileId: "source",
		mediaFileId: "file-1",
		position: 30,
		duration: 100,
		completed: false,
	});
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

test("a dry-run transfer reports counts and leaves the rows untouched", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));

	const response = await request("/users/user-1/profiles/progress-transfer", { ...TRANSFER, dryRun: true });
	const body = (await response.json()) as { dryRun: boolean; counts: { progressCopied: number } };

	expect(response.status).toBe(200);
	expect(body).toMatchObject({ dryRun: true, counts: { progressCopied: 1 } });
	expect((await selectPlaybackProgress(db.client())).map((row) => row.profileId)).toEqual(["source"]);
});

test("the transfer endpoint applies a copy with a stable audit resource", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));

	const response = await request("/users/user-1/profiles/progress-transfer", { ...TRANSFER, mode: "move" });
	const result = (await response.json()) as { applied: boolean; counts: { sourceProgressDeleted: number } };

	expect(response.status).toBe(200);
	expect(result).toMatchObject({ applied: true, counts: { sourceProgressDeleted: 1 } });
	expect((await selectPlaybackProgress(db.client())).map((row) => row.profileId)).toEqual(["target"]);
});

test("the transfer endpoint returns stable codes for a foreign profile", async () => {
	stubs.push(stubSignedInSession("admin-1", "admin"));

	const response = await request("/users/user-1/profiles/progress-transfer", { ...TRANSFER, targetProfileId: "foreign" });

	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({ code: "progress_transfer.foreign_profile" });
});
