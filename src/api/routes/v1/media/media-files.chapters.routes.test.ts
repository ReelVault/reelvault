import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { mediaChaptersRepository } from "@/repositories/media/media-chapters.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { pluginAccessBus } from "@/system/extensions/plugin.access";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile } from "../../../../../tests/helpers/media.fixture";
import type { MethodStub } from "../../../../../tests/helpers/method-stub.helper";
import { insertProfiles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { mediaFilesRoutes } from "./media-files.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(mediaFilesRoutes);
const db = useTestDatabase();
const stubs: MethodStub[] = [];
const unregisterPolicies: Array<() => void> = [];

beforeEach(async () => {
	profilesRepository.invalidateCached("profile-1");
	await insertUsers(db.client(), { id: "user-1", name: "User", email: "user@example.com", emailVerified: true });
	await insertProfiles(db.client(), { id: "profile-1", userId: "user-1", name: "Ada" });
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	for (const unregister of unregisterPolicies.splice(0)) unregister();
	profilesRepository.invalidateCached("profile-1");
});

test("the chapters route refuses an unauthenticated request", async () => {
	const response = await app.handle(new Request("http://localhost/media-files/media-1/chapters"));

	expect(response.status).toBe(401);
});

test("the chapters route refuses a file denied by the stream access policy", async () => {
	stubs.push(stubSignedInSession("user-1"));
	unregisterPolicies.push(
		pluginAccessBus.register("test-plugin", {
			id: "region-block",
			beforeAccess: () => ({ allowed: false, code: "stream.region_blocked", message: "Not available in your region" }),
		}),
	);

	const response = await app.handle(
		new Request("http://localhost/media-files/media-1/chapters", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(403);
	expect(await response.json()).toMatchObject({ code: "stream.plugin_denied" });
});

test("the chapters route returns a file's chapters in playback order", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(db.client(), "/media/route-chapters.mkv");
	await mediaChaptersRepository.replaceChaptersForMediaFile(mediaFileId, [
		{ title: "Second", startSeconds: 600, endSeconds: 1200, index: 1 },
		{ title: "First", startSeconds: 0, endSeconds: 600, index: 0 },
	]);
	const stored = await mediaChaptersRepository.findByMediaFileId(mediaFileId);

	const response = await app.handle(
		new Request(`http://localhost/media-files/${mediaFileId}/chapters`, {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(200);
	expect(await response.json()).toEqual(
		stored.map((row) => ({
			id: row.id,
			title: row.title,
			startSeconds: row.startSeconds,
			endSeconds: row.endSeconds,
			index: row.chapterIndex,
		})),
	);
});
