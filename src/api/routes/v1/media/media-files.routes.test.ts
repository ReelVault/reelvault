import { afterEach, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { responseCacheMiddleware } from "@/api/middleware/cache/response-cache.middleware";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { mediaService } from "@/services/media/media-files/media-files.service";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile } from "../../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { mediaFilesRoutes } from "./media-files.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(responseCacheMiddleware).use(mediaFilesRoutes);
const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

beforeEach(async () => {
	invalidateResponseBodies();
	profilesRepository.invalidateCached("profile-1");
	await client().insert(schema.users).values({ id: "user-1", name: "User", email: "user@example.com", emailVerified: true });
	await client().insert(schema.profiles).values({ id: "profile-1", userId: "user-1", name: "Ada" });
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	profilesRepository.invalidateCached("profile-1");
});

test("media file markers reject an unauthenticated request", async () => {
	const response = await app.handle(new Request("http://localhost/media-files/media-1/markers"));

	expect(response.status).toBe(401);
});

test("the media file response exposes the probed color range of each video stream", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/media/color-range.mkv");
	await client()
		.insert(schema.mediaFileVideoStreams)
		.values([
			{
				mediaFileId,
				index: 0,
				codecName: "h264",
				width: 1920,
				height: 1080,
				isDefault: true,
				colorRange: "pc",
			},
			{ mediaFileId, index: 1, codecName: "h264", width: 640, height: 360 },
		]);

	const response = await app.handle(
		new Request(`http://localhost/media-files/${mediaFileId}?fields=videoStreams`, {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as { videoStreams: Array<{ index: number; colorRange: string | null }> };
	expect(body.videoStreams.map((stream) => [stream.index, stream.colorRange])).toEqual([
		[0, "pc"],
		[1, null],
	]);
});

test("a repeated media-files list is served from the short response cache until a write flushes it", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await insertMovieMediaFile(client(), "/media/list-cache.mkv");
	const realGetAll = mediaService.getAll.bind(mediaService);
	let listReads = 0;
	stubs.push(
		stubMethod(mediaService, "getAll", () => {
			listReads++;

			return realGetAll();
		}),
	);
	const list = () =>
		app.handle(
			new Request("http://localhost/media-files?limit=10", {
				headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
			}),
		);

	const first = await list();
	const second = await list();
	expect(first.status).toBe(200);
	expect(second.status).toBe(200);
	expect(((await first.json()) as { total: number }).total).toBe(1);
	expect(listReads).toBe(1);

	invalidateResponseBodies();
	await list();
	expect(listReads).toBe(2);
});
