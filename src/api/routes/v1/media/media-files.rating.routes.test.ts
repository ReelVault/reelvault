// awaits: sequential-file — the session, profiles and media rows are written before each request
import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile } from "../../../../../tests/helpers/media.fixture";
import { insertProfilePolicies, insertProfiles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";

const { mediaFilesRoutes } = await import("./media-files.routes");
const { metadataRoutes } = await import("@/api/routes/v1/catalog/metadata.routes");
const app = new Elysia().use(domainErrorsMiddleware).use(mediaFilesRoutes).use(metadataRoutes);
const { client } = useTestDatabase();
const profileIds = ["profile-kids", "profile-adult"];
const stubs: Array<{ restore(): void }> = [];
let fileR = "";
let fileG = "";

function get(path: string, profileId: string): Promise<Response> {
	return app.handle(new Request(`http://localhost${path}`, { headers: { authorization: "Bearer test", "x-profile-id": profileId } }));
}

beforeEach(async () => {
	invalidateResponseBodies();
	for (const id of profileIds) profilesRepository.invalidateCached(id);
	stubs.push(stubSignedInSession("user-1"));
	await insertUsers(client(), { id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true });
	await insertProfilePolicies(client(), {
		id: "policy-pg",
		name: "Up to PG",
		rules: { "content.restrictRatings": true, "content.allowedRatings": ["G", "PG"], "content.includeUnrated": false },
	});
	await insertProfiles(client(), [
		{ id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-pg" },
		{ id: "profile-adult", userId: "user-1", name: "Adult" },
	]);
	fileR = await insertMovieMediaFile(client(), "/media/adult.mkv", "movie-r");
	fileG = await insertMovieMediaFile(client(), "/media/kids.mkv", "movie-g");
	await client().update(schema.metadata).set({ contentRating: "R", title: "Rated Thriller" }).where(eq(schema.metadata.id, "movie-r"));
	await client().update(schema.metadata).set({ contentRating: "G", title: "Rated Cartoon" }).where(eq(schema.metadata.id, "movie-g"));
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	for (const id of profileIds) profilesRepository.invalidateCached(id);
	invalidateResponseBodies();
});

test("the media file list of a restricted profile leaves out files of titles above its ceiling", async () => {
	const kids = (await (await get("/media-files/?fields=id", "profile-kids")).json()) as { data: Array<{ id: string }> };
	const adult = (await (await get("/media-files/?fields=id", "profile-adult")).json()) as { data: Array<{ id: string }> };

	expect(kids.data.map((file) => file.id)).toEqual([fileG]);
	expect(adult.data.map((file) => file.id).toSorted()).toEqual([fileG, fileR].toSorted());
});

test("a restricted profile cannot read a media file of a hidden title by its id", async () => {
	expect((await get(`/media-files/${fileR}`, "profile-kids")).status).toBe(404);
	expect((await get(`/media-files/${fileG}`, "profile-kids")).status).toBe(200);
	expect((await get(`/media-files/${fileR}`, "profile-adult")).status).toBe(200);
});

test("the global title search leaves out titles above the ceiling of a restricted profile", async () => {
	const kids = (await (await get("/metadata/search/global?q=Rated", "profile-kids")).json()) as { titles: Array<{ id: string }> };
	const adult = (await (await get("/metadata/search/global?q=Rated", "profile-adult")).json()) as { titles: Array<{ id: string }> };

	expect(kids.titles.map((title) => title.id)).toEqual(["movie-g"]);
	expect(adult.titles.map((title) => title.id).toSorted()).toEqual(["movie-g", "movie-r"]);
});

test("a request that names no profile is refused on an account that has a restricted profile", async () => {
	const withoutProfile = (path: string) =>
		app.handle(new Request(`http://localhost${path}`, { headers: { authorization: "Bearer test" } }));

	expect((await withoutProfile(`/media-files/${fileR}`)).status).toBe(401);
	expect((await withoutProfile("/metadata/movie-r")).status).toBe(401);
});

test("a request that names no profile still reads on an account whose profiles are all open", async () => {
	await client().delete(schema.profiles).where(eq(schema.profiles.id, "profile-kids"));
	profilesRepository.invalidateCached("profile-kids");

	const response = await app.handle(new Request(`http://localhost/media-files/${fileR}`, { headers: { authorization: "Bearer test" } }));

	expect(response.status).toBe(200);
});
