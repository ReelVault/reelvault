import { expect, test } from "bun:test";

import { Value } from "@sinclair/typebox/value";
import { eq } from "drizzle-orm";
import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { apiRouter } from "@/api/routes/api.routes";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { mediaChaptersRepository } from "@/repositories/media/media-chapters.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { Api16PlaybackViewResponseSchema } from "@/services/compat/api-1-6-playback-view.schema";
import { subtitleDelayService } from "@/services/playback/preferences/subtitle-delay.service";
import { resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";

import { stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import { insertMovieMediaFile, insertSeriesEpisode } from "../../../../tests/helpers/media.fixture";
import { PLAYBACK_VIEW_MOVIE_BODY, seedPlaybackViewMovie } from "../../../../tests/helpers/playback-view.fixture";
import { insertImages, insertMediaMarkers, insertProfilePolicies, updateMediaFileDuration } from "../../../../tests/helpers/rows.fixture";
import { countStatements } from "../../../../tests/helpers/statement-count.helper";
import { useStreamRouteFixtures } from "../../../../tests/helpers/stream-route.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { createLegacyApiRoutes } from "./api-1-6.routes";

const { client, sqlite } = useTestDatabase();
const { stubs } = useStreamRouteFixtures(client);
const app = new Elysia()
	.use(domainErrorsMiddleware)
	.use(apiRouter)
	.use(createLegacyApiRoutes((request) => apiRouter.handle(request)));

/** A request the released 1.6 app sends to the legacy playback view. */
function legacyView(mediaFileId: string, query = ""): Promise<Response> {
	return app.handle(
		new Request(`http://localhost/v1/playback-sessions/view/${mediaFileId}${query}`, {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
}

test("the 1.6 playback view keeps its frozen wire shape and is flagged as deprecated", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await seedPlaybackViewMovie(client());

	const response = await legacyView("shape-file");
	const body = await response.json();

	expect(response.status).toBe(200);
	expect(response.headers.get("deprecation")).toBe("true");
	expect(body).toEqual(PLAYBACK_VIEW_MOVIE_BODY);
	expect(Value.Check(Api16PlaybackViewResponseSchema, body)).toBe(true);
	expect(Object.keys(body)).toEqual(["mediaFile", "metadata", "effectivePreferences"]);
});

test("the 1.6 playback view carries the library's public fields and none of its administrator configuration", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await seedPlaybackViewMovie(client());
	await insertImages(client(), {
		id: "lib-image",
		stableKey: "library:lib-shape",
		localPath: "/images/lib-shape.webp",
		contentType: "image/webp",
	});
	await client()
		.update(schema.libraries)
		.set({
			sortOrder: 7,
			imageId: "lib-image",
			icon: "lucide:film",
			metadataStorageMode: "sidecar",
			sidecarFlavor: "kodi",
			trickplayStorageMode: "sidecar",
			trickplayAutoOnRefresh: true,
			subtitleStorageMode: "sidecar",
			downloadsPolicy: "disabled",
			metadataRefreshPolicy: "never",
			recognitionStrategy: "name_only",
			artworkPolicy: "none",
			scanIgnorePatterns: "*.private",
			scanMaxDepth: 3,
			nfoLookupDepth: 2,
			nfoCaseInsensitive: true,
			metadataLanguage: "pl",
			scanTimeoutMinutes: 15,
		})
		.where(eq(schema.libraries.id, "lib-shape"));

	const response = await legacyView("shape-file");
	const body = (await response.json()) as { mediaFile: { library: Record<string, unknown> } };

	expect(response.status).toBe(200);
	expect(body.mediaFile.library).toEqual({
		id: "lib-shape",
		name: "Shape",
		type: "movies",
		sortOrder: 7,
		imageId: "lib-image",
		icon: "lucide:film",
		createdAt: "2025-01-02T03:04:05.000Z",
		updatedAt: "2025-01-02T03:04:05.000Z",
	});
});

test("the 1.7 router does not register the legacy playback view path", () => {
	const currentViewRoutes = Object.values(apiRouter.routes).flatMap((route) => {
		if (typeof route !== "object" || route === null || !("method" in route) || !("path" in route)) return [];
		if (route.method === "GET" && route.path === "/v1/playback-sessions/view/:mediaFileId") {
			return [`${route.method} ${route.path}`];
		}

		return [];
	});

	expect(currentViewRoutes).toEqual([]);
});

test("the playback view's episode section carries its media files", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const { episodeId } = await insertSeriesEpisode(client(), null);
	const [file] = await client()
		.select({ id: schema.mediaFiles.id })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.episodeId, episodeId));
	if (file === undefined) throw new Error("Expected the episode's media file");

	const response = await legacyView(file.id, "?include=episode");
	const body = (await response.json()) as { episode?: { id: string; mediaFiles?: Array<{ id: string }> } };

	expect(response.status).toBe(200);
	expect(Value.Check(Api16PlaybackViewResponseSchema, body)).toBe(true);
	expect(body.episode?.id).toBe(episodeId);
	expect(body.episode?.mediaFiles?.map((media) => media.id)).toEqual([file.id]);
	expect(body.episode).not.toHaveProperty("preferredMediaFileId");
});

test("the playback view response carries segment modes and decisions", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-with-intro.mkv");
	await insertMediaMarkers(client(), {
		id: "marker-intro",
		mediaFileId,
		type: "intro",
		startSeconds: 0,
		endSeconds: 30,
		source: "manual",
	});
	systemSettingsStore.setRuntimeValue("markers.segmentMode.intro", "ask");

	const response = await legacyView(mediaFileId, "?include=segments,segmentModes");
	const body = (await response.json()) as { segmentModes: Record<string, string>; segments: Array<Record<string, unknown>> };

	expect(response.status).toBe(200);
	expect(Value.Check(Api16PlaybackViewResponseSchema, body)).toBe(true);
	expect(body.segmentModes.intro).toBe("ask");
	expect(body.segments).toEqual([{ markerId: "marker-intro", type: "intro", mode: "ask", autoSkip: false, offer: true }]);
});

test("the playback view response carries the selected file's chapters", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-with-chapters.mkv");
	await mediaChaptersRepository.replaceChaptersForMediaFile(mediaFileId, [{ title: "Opening", startSeconds: 0, endSeconds: 90, index: 0 }]);

	const response = await legacyView(mediaFileId, "?include=chapters");
	const body = (await response.json()) as { chapters: Array<Record<string, unknown>> };

	expect(response.status).toBe(200);
	expect(Value.Check(Api16PlaybackViewResponseSchema, body)).toBe(true);
	expect(body.chapters).toEqual([
		{
			id: (await mediaChaptersRepository.findByMediaFileId(mediaFileId))[0]?.id,
			title: "Opening",
			startSeconds: 0,
			endSeconds: 90,
			index: 0,
		},
	]);
});

test("the playback view response has no chapters field when the file has none", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-without-chapters.mkv");

	const response = await legacyView(mediaFileId, "?include=chapters");
	const body = (await response.json()) as Record<string, unknown>;

	expect(response.status).toBe(200);
	expect("chapters" in body).toBe(false);
});

test("the playback view carries the effective subtitle delay", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-delay.mkv");
	await subtitleDelayService.setSeries("movie-1", -2_500, "profile-1");

	const response = await legacyView(mediaFileId, "?include=subtitleDelayMs");

	expect(response.status).toBe(200);
	expect(Value.Check(Api16PlaybackViewResponseSchema, await response.json())).toBe(true);
});

test("the playback view without include answers only the file, its title and the effective preferences", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-view-core.mkv");
	await insertMediaMarkers(client(), {
		id: "marker-core",
		mediaFileId,
		type: "intro",
		startSeconds: 0,
		endSeconds: 30,
		source: "manual",
	});

	const response = await legacyView(mediaFileId);
	const body = (await response.json()) as Record<string, unknown>;

	expect(response.status).toBe(200);
	expect(Object.keys(body).toSorted()).toEqual(["effectivePreferences", "mediaFile", "metadata"]);
});

test("the playback view carries saved progress and a subtitle delay when those sections are included", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-view-progress.mkv");
	await updateMediaFileDuration(client(), mediaFileId, 1200);
	await subtitleDelayService.setSeries("movie-1", -2_500, "profile-1");
	await insertMediaMarkers(client(), {
		id: "marker-included",
		mediaFileId,
		type: "intro",
		startSeconds: 0,
		endSeconds: 30,
		source: "manual",
	});

	const response = await legacyView(mediaFileId, "?include=markers,subtitles,progress,subtitleDelayMs");
	const body = (await response.json()) as {
		markers: Array<Record<string, unknown>>;
		subtitles: unknown[];
		progress: unknown;
		subtitleDelayMs: number;
	};

	expect(response.status).toBe(200);
	expect(Value.Check(Api16PlaybackViewResponseSchema, body)).toBe(true);
	expect(Object.keys(body).toSorted()).toEqual([
		"effectivePreferences",
		"markers",
		"mediaFile",
		"metadata",
		"progress",
		"subtitleDelayMs",
		"subtitles",
	]);
	expect(body.markers.map((marker) => [marker.id, marker.type, marker.startSeconds, marker.endSeconds, marker.source])).toEqual([
		["marker-included", "intro", 0, 30, "manual"],
	]);
	expect(body.subtitles).toEqual([]);
	expect(body.progress).toBeNull();
	expect(body.subtitleDelayMs).toBe(-2_500);
});

/** Gives the test's active profile a policy with the given rule keys set to true. */
async function blockActiveProfile(policyId: string, rules: Record<string, boolean>): Promise<void> {
	await insertProfilePolicies(client(), { id: policyId, name: policyId, rules });
	await client().update(schema.profiles).set({ policyId }).where(eq(schema.profiles.id, "profile-1"));
	profilesRepository.invalidateCached("profile-1");
}

test("the playback view actions refuse playback and download for a profile whose policy blocks playback", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await blockActiveProfile("policy-playback-blocked", { "playback.block": true });
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-view-playback-blocked.mkv");

	const response = await legacyView(mediaFileId, "?include=actions");
	const body = (await response.json()) as { actions?: { play?: unknown; download?: unknown } };

	expect(response.status).toBe(200);
	expect(Value.Check(Api16PlaybackViewResponseSchema, body)).toBe(true);
	expect(body.actions?.play).toEqual({ allowed: false, code: "profile.playback_blocked" });
	expect(body.actions?.download).toEqual({ allowed: false, code: "profile.playback_blocked" });
});

test("the playback view actions refuse only downloads for a profile whose policy blocks downloads", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await blockActiveProfile("policy-downloads-blocked", { "downloads.block": true });
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-view-downloads-blocked.mkv");

	const response = await legacyView(mediaFileId, "?include=actions");
	const body = (await response.json()) as { actions?: { play?: unknown; download?: unknown } };

	expect(response.status).toBe(200);
	expect(Value.Check(Api16PlaybackViewResponseSchema, body)).toBe(true);
	expect(body.actions?.play).toEqual({ allowed: true });
	expect(body.actions?.download).toEqual({ allowed: false, code: "profile.downloads_blocked" });
});

test("the playback view refuses an unknown include section", async () => {
	stubs.push(stubSignedInSession("user-1"));
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-view-unknown-include.mkv");

	const response = await legacyView(mediaFileId, "?include=bogus");

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_include" });
});

/** One profile policy on the active profile, with the caches warmed as the route's own policy resolution would. */
async function restrictActiveProfileTo(policyId: string, allowedRatings: string[]): Promise<void> {
	await insertProfilePolicies(client(), {
		id: policyId,
		name: policyId,
		rules: { "content.restrictRatings": true, "content.allowedRatings": allowedRatings, "content.includeUnrated": false },
	});
	await client().update(schema.profiles).set({ policyId }).where(eq(schema.profiles.id, "profile-1"));
	profilesRepository.invalidateCached("profile-1");
	await resolveProfilePolicy("profile-1");
}

test("a restricted profile's playback view refusal runs one joined statement before the content read", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await restrictActiveProfileTo("policy-rating-ceiling", ["G"]);
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-view-rating-refused.mkv", "movie-rating-refused");
	await client().update(schema.metadata).set({ contentRating: "R" }).where(eq(schema.metadata.id, "movie-rating-refused"));

	const { result: response, statements } = await countStatements(sqlite(), () => legacyView(mediaFileId));

	expect(response.status).toBe(404);
	expect(await response.json()).toMatchObject({
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "movie-rating-refused" },
	});
	// Session resolution, then the one joined refusal read: no content statement runs.
	expect(statements).toHaveLength(2);
	const refusalStatements = statements.filter((statement) => statement.includes('"media_files"'));
	expect(refusalStatements).toHaveLength(1);
	expect(refusalStatements[0]).toContain('inner join "libraries"');
	expect(refusalStatements[0]).toContain('left join "metadata"');
});

test("a restricted profile's allowed playback view reads the joined statement before the content", async () => {
	stubs.push(stubSignedInSession("user-1"));
	await restrictActiveProfileTo("policy-rating-allowed", ["G"]);
	const mediaFileId = await insertMovieMediaFile(client(), "/movie-view-rating-allowed.mkv", "movie-rating-allowed");
	await client().update(schema.metadata).set({ contentRating: "G" }).where(eq(schema.metadata.id, "movie-rating-allowed"));

	const { result: response, statements } = await countStatements(sqlite(), () => legacyView(mediaFileId));

	expect(response.status).toBe(200);
	// Session resolution, the joined refusal read, then the playback content and its library read.
	expect(statements).toHaveLength(4);
	const mediaStatements = statements.filter((statement) => statement.includes('"media_files"'));
	expect(mediaStatements).toHaveLength(2);
	expect(mediaStatements[0]).toContain('left join "metadata"');
});

test("the legacy playback view refuses a caller without a session", async () => {
	const response = await app.handle(new Request("http://localhost/v1/playback-sessions/view/missing-file"));

	expect(response.status).toBe(401);
	expect(await response.json()).toMatchObject({ code: "auth.session_invalid" });
});
