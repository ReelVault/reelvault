import { beforeEach, describe, expect, test } from "bun:test";

import type { PluginMetadataPatch, PluginUserRatingUpdate, PluginWatchedUpdate } from "@reelvault/sdk/plugin";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { type PluginRequestContext, runWithPluginRequestContext } from "@/plugins/lifecycle/host/plugin-request-context.store";
import { userRatingsService } from "@/services/users/ratings/user-ratings.service";
import { responseBodyEpoch } from "@/utils/cache/response-body.cache";

import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import {
	insertMetadata,
	insertProfiles,
	insertVerifiedUser,
	selectAdminAuditLogs,
	selectMetadata,
	selectWatchedHistory,
} from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { pluginMetadataWriteService } from "./plugin.metadata-write";

const PLUGIN_ID = "org.reelvault.writer";

const REQUEST_CONTEXT: PluginRequestContext = {
	pluginId: PLUGIN_ID,
	user: { id: "user-1", role: "user" },
	profileId: "profile-1",
	isPublic: false,
};

function withRequestContext<T>(run: () => T, overrides: Partial<PluginRequestContext> = {}): T {
	return runWithPluginRequestContext({ ...REQUEST_CONTEXT, ...overrides }, run);
}

function auditEntry(rows: Awaited<ReturnType<typeof selectAdminAuditLogs>>, resourceType: string) {
	return rows.find((row) => row.resourceType === resourceType);
}

function raw(value: object): unknown {
	return value;
}

const db = useTestDatabase();

beforeEach(async () => {
	await insertVerifiedUser(db.client(), "user-1", "Ada");
	await insertProfiles(db.client(), [
		{ id: "profile-1", userId: "user-1", name: "Main" },
		{ id: "profile-2", userId: "user-1", name: "Other" },
	]);
});

describe("plugin metadata writes", () => {
	test("writes the six allow-listed fields, attributes the audit and invalidates read caches", async () => {
		await insertMetadata(db.client(), {
			id: "meta-1",
			stableKey: "meta-1",
			title: "Old title",
			type: "movie",
			releaseDate: "2020-01-01",
			overview: "Old overview",
			status: "Released",
		});
		const epoch = responseBodyEpoch();

		const result = await pluginMetadataWriteService.update(PLUGIN_ID, "meta-1", {
			title: "New title",
			originalTitle: "Original title",
			overview: "New overview",
			tagline: "New tagline",
			releaseDate: "2021-02-03",
			contentRating: "PG-13",
		});

		expect(result).toMatchObject({ id: "meta-1", title: "New title", releaseDate: "2021-02-03", contentRating: "PG-13" });
		const [row] = await selectMetadata(db.client());
		expect(row).toMatchObject({
			id: "meta-1",
			title: "New title",
			originalTitle: "Original title",
			overview: "New overview",
			tagline: "New tagline",
			releaseDate: "2021-02-03",
			contentRating: "PG-13",
		});
		expect(row?.status).toBe("Released");
		expect(responseBodyEpoch()).toBe(epoch + 1);
		await waitFor(async () => (await selectAdminAuditLogs(db.client())).some((entry) => entry.resourceType === "metadata"));
		const audit = auditEntry(await selectAdminAuditLogs(db.client()), "metadata");
		expect(audit).toMatchObject({ action: "update", resourceId: "meta-1", resourceName: `plugin:${PLUGIN_ID}` });
		expect(JSON.parse(audit?.beforeJson ?? "null")).toMatchObject({ title: "Old title" });
		expect(JSON.parse(audit?.afterJson ?? "null")).toMatchObject({ title: "New title", contentRating: "PG-13" });
	});

	test("clears a content rating with null without touching the provider status", async () => {
		await insertMetadata(db.client(), {
			id: "meta-1",
			stableKey: "meta-1",
			title: "Title",
			type: "movie",
			releaseDate: "2020-01-01",
			contentRating: "PG-13",
			status: "Released",
		});

		const cleared = await pluginMetadataWriteService.update(PLUGIN_ID, "meta-1", { contentRating: null });

		expect(cleared?.contentRating).toBeNull();
		const [row] = await selectMetadata(db.client());
		expect(row?.contentRating).toBeNull();
		expect(row?.status).toBe("Released");
	});

	test("refuses an unknown patch key, an empty patch and empty values", async () => {
		await insertMetadata(db.client(), { id: "meta-1", stableKey: "meta-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });

		await expect(
			pluginMetadataWriteService.update(PLUGIN_ID, "meta-1", raw({ lockedFields: [] }) as PluginMetadataPatch),
		).rejects.toMatchObject({
			code: "plugin.metadata.patch_field_invalid",
		});
		await expect(pluginMetadataWriteService.update(PLUGIN_ID, "meta-1", {})).rejects.toMatchObject({
			code: "plugin.metadata.patch_empty",
		});
		await expect(pluginMetadataWriteService.update(PLUGIN_ID, "meta-1", { title: "   " })).rejects.toMatchObject({
			code: "plugin.metadata.value_empty",
		});
		expect(await selectMetadata(db.client())).toMatchObject([{ title: "Title" }]);
	});
});

describe("plugin metadata rating writes", () => {
	test("stores the 0-2 bucket and clears the rating on null", async () => {
		await insertMetadata(db.client(), { id: "meta-1", stableKey: "meta-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });

		await pluginMetadataWriteService.setUserRating(PLUGIN_ID, { metadataId: "meta-1", profileId: "profile-1", rating: 2 });
		expect(await db.client().select().from(schema.userRatings)).toMatchObject([
			{ metadataId: "meta-1", profileId: "profile-1", rating: 2 },
		]);
		await pluginMetadataWriteService.setUserRating(PLUGIN_ID, { metadataId: "meta-1", profileId: "profile-1", rating: null });
		expect(await db.client().select().from(schema.userRatings)).toEqual([]);
		await waitFor(
			async () => (await selectAdminAuditLogs(db.client())).filter((entry) => entry.resourceType === "user_rating").length >= 2,
		);
		const audits = (await selectAdminAuditLogs(db.client())).filter((entry) => entry.resourceType === "user_rating");
		expect(audits.at(-1)).toMatchObject({ resourceName: `plugin:${PLUGIN_ID}`, resourceId: "meta-1" });
		expect(JSON.parse(audits[0]?.afterJson ?? "null")).toEqual({ metadataId: "meta-1", profileId: "profile-1", rating: 2 });
		expect(JSON.parse(audits.at(-1)?.afterJson ?? "null")).toEqual({ metadataId: "meta-1", profileId: "profile-1", rating: null });
	});

	test("a liked bucket written through the rating service is stored as sent", async () => {
		await insertMetadata(db.client(), { id: "meta-1", stableKey: "meta-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });

		await userRatingsService.rate({ metadataId: "meta-1", rating: 1 }, "profile-1");

		expect(await db.client().select().from(schema.userRatings)).toMatchObject([{ rating: 1 }]);
	});

	test("a request context refuses a rating write to another profile", async () => {
		await insertMetadata(db.client(), { id: "meta-1", stableKey: "meta-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });

		await expect(
			withRequestContext(() =>
				pluginMetadataWriteService.setUserRating(PLUGIN_ID, { metadataId: "meta-1", profileId: "profile-2", rating: 2 }),
			),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.not_owned" });
		expect(await db.client().select().from(schema.userRatings)).toEqual([]);
	});

	test("a public request context cannot write a profile rating", async () => {
		await insertMetadata(db.client(), { id: "meta-1", stableKey: "meta-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });

		await expect(
			withRequestContext(
				() => pluginMetadataWriteService.setUserRating(PLUGIN_ID, { metadataId: "meta-1", profileId: "profile-1", rating: 1 }),
				{ user: { id: "", role: "public" }, profileId: undefined, isPublic: true },
			),
		).rejects.toMatchObject({ category: "forbidden", code: "forbidden" });
		expect(await db.client().select().from(schema.userRatings)).toEqual([]);
	});

	test("a request context from another plugin cannot write a rating", async () => {
		await insertMetadata(db.client(), { id: "meta-1", stableKey: "meta-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });

		await expect(
			withRequestContext(
				() => pluginMetadataWriteService.setUserRating(PLUGIN_ID, { metadataId: "meta-1", profileId: "profile-1", rating: 1 }),
				{ pluginId: "org.reelvault.other" },
			),
		).rejects.toMatchObject({ category: "forbidden", code: "forbidden" });
		expect(await db.client().select().from(schema.userRatings)).toEqual([]);
	});

	test("a background call writes the rating of the profile it names", async () => {
		await insertMetadata(db.client(), { id: "meta-1", stableKey: "meta-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });

		await pluginMetadataWriteService.setUserRating(PLUGIN_ID, { metadataId: "meta-1", profileId: "profile-2", rating: 1 });

		expect(await db.client().select().from(schema.userRatings)).toMatchObject([
			{ metadataId: "meta-1", profileId: "profile-2", rating: 1 },
		]);
	});

	test("refuses a rating outside the 0-2 bucket scale", async () => {
		await insertMetadata(db.client(), { id: "meta-1", stableKey: "meta-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });

		for (const rating of [3, -1, 1.5]) {
			const update: PluginUserRatingUpdate = { metadataId: "meta-1", profileId: "profile-1", rating };

			await expect(pluginMetadataWriteService.setUserRating(PLUGIN_ID, update)).rejects.toMatchObject({
				code: "plugin.metadata.rating_invalid",
			});
		}
		expect(await db.client().select().from(schema.userRatings)).toEqual([]);
	});
});

describe("plugin metadata tag and watched writes", () => {
	test("normalizes and deduplicates tags and audits the replacement", async () => {
		await insertMetadata(db.client(), { id: "meta-1", stableKey: "meta-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });

		await pluginMetadataWriteService.setTags(PLUGIN_ID, "meta-1", [" Sci-Fi ", "sci-fi", "Space"]);

		const names = await db.client().select({ name: schema.keywords.name }).from(schema.keywords);
		expect(names.map((row) => row.name)).toEqual(["Sci-Fi", "Space"]);
		await waitFor(async () => (await selectAdminAuditLogs(db.client())).some((entry) => entry.resourceType === "metadata_tags"));
		const audit = auditEntry(await selectAdminAuditLogs(db.client()), "metadata_tags");
		expect(audit).toMatchObject({ resourceName: `plugin:${PLUGIN_ID}` });
		expect(JSON.parse(audit?.afterJson ?? "null")).toEqual(["Sci-Fi", "Space"]);
	});

	test("refuses empty tags and more than the tag cap", async () => {
		await insertMetadata(db.client(), { id: "meta-1", stableKey: "meta-1", title: "Title", type: "movie", releaseDate: "2020-01-01" });

		await expect(pluginMetadataWriteService.setTags(PLUGIN_ID, "meta-1", [" "])).rejects.toMatchObject({
			code: "plugin.metadata.tags_invalid",
		});
		await expect(
			pluginMetadataWriteService.setTags(
				PLUGIN_ID,
				"meta-1",
				Array.from({ length: 51 }, () => "tag"),
			),
		).rejects.toMatchObject({
			code: "plugin.metadata.tags_invalid",
		});
	});

	test("records a watched viewing at the supplied time and removes it on unwatch", async () => {
		await insertMovieMediaFile(db.client(), "/media/Watched (2020)/watched.mkv", "meta-watched");

		await pluginMetadataWriteService.setWatched(PLUGIN_ID, {
			metadataId: "meta-watched",
			profileId: "profile-1",
			watched: true,
			watchedAt: "2025-06-10T09:00:00.000Z",
		});
		expect((await selectWatchedHistory(db.client())).map((row) => row.watchedAt.toISOString())).toEqual(["2025-06-10T09:00:00.000Z"]);
		await pluginMetadataWriteService.setWatched(PLUGIN_ID, {
			metadataId: "meta-watched",
			profileId: "profile-1",
			watched: false,
		});
		expect(await selectWatchedHistory(db.client())).toEqual([]);
		await waitFor(async () => (await selectAdminAuditLogs(db.client())).some((entry) => entry.resourceType === "metadata_watched"));
		const audits = (await selectAdminAuditLogs(db.client())).filter((entry) => entry.resourceType === "metadata_watched");
		expect(audits[0]).toMatchObject({ resourceName: `plugin:${PLUGIN_ID}` });
		expect(JSON.parse(audits.at(-1)?.afterJson ?? "null")).toMatchObject({ watched: false });
	});

	test("a request context refuses a watch write to another profile", async () => {
		await insertMovieMediaFile(db.client(), "/media/Watched (2020)/watched.mkv", "meta-watched");

		await expect(
			withRequestContext(() =>
				pluginMetadataWriteService.setWatched(PLUGIN_ID, { metadataId: "meta-watched", profileId: "profile-2", watched: true }),
			),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.not_owned" });
		expect(await selectWatchedHistory(db.client())).toEqual([]);
	});

	test("refuses a future watch date and a non-boolean watched value", async () => {
		await insertMovieMediaFile(db.client(), "/media/Watched (2020)/watched.mkv", "meta-watched");
		const future = new Date(Date.now() + 86_400_000).toISOString();

		await expect(
			pluginMetadataWriteService.setWatched(PLUGIN_ID, {
				metadataId: "meta-watched",
				profileId: "profile-1",
				watched: true,
				watchedAt: future,
			}),
		).rejects.toMatchObject({ code: "plugin.metadata.watched_at_invalid" });
		await expect(
			pluginMetadataWriteService.setWatched(
				PLUGIN_ID,
				raw({ metadataId: "meta-watched", profileId: "profile-1", watched: "yes" }) as PluginWatchedUpdate,
			),
		).rejects.toMatchObject({ code: "plugin.metadata.watched_invalid" });
	});
});
