import { expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { seedTitle } from "../../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { listArtifacts, listArtifactsByMediaFileIds, listChapters, listChaptersByMediaFileIds, listMarkers } from "./queries.reader";

const db = useTestDatabase();

test("returns the stored markers, chapters and artifacts of an existing media file", async () => {
	await seedTitle(db.client());
	await db.client().insert(schema.mediaMarkers).values({
		id: "marker-1",
		mediaFileId: "mf-1",
		type: "intro",
		startSeconds: 5,
		endSeconds: 20,
		label: "Opening",
		source: "manual",
	});
	await db.client().insert(schema.mediaChapters).values({
		id: "chapter-1",
		mediaFileId: "mf-1",
		title: "Part One",
		startSeconds: 0,
		endSeconds: 30,
		chapterIndex: 1,
	});
	await db.client().insert(schema.mediaArtifacts).values({
		id: "artifact-1",
		mediaFileId: "mf-1",
		stableKey: "sprites-mf-1",
		pluginId: "core",
		kind: "trickplay",
		contentType: "image/jpeg",
		storageKey: "artifacts/sprites-mf-1",
	});

	const [markers, chapters, artifacts] = await Promise.all([listMarkers("mf-1"), listChapters("mf-1"), listArtifacts("mf-1")]);

	expect(markers).toMatchObject([
		{ id: "marker-1", mediaFileId: "mf-1", type: "intro", startSeconds: 5, endSeconds: 20, label: "Opening", source: "manual" },
	]);
	expect(chapters).toEqual([{ id: "chapter-1", title: "Part One", startSeconds: 0, endSeconds: 30, index: 1 }]);
	expect(artifacts).toMatchObject([
		{
			id: "artifact-1",
			mediaFileId: "mf-1",
			pluginId: "core",
			kind: "trickplay",
			contentType: "image/jpeg",
			url: "/v1/media-files/mf-1/artifacts/artifact-1",
		},
	]);
});

test("refuses markers, chapters and artifacts of a missing media file", async () => {
	await seedTitle(db.client());

	await Promise.all([
		expect(listMarkers("mf-missing")).rejects.toMatchObject({ code: "entity.not_found" }),
		expect(listChapters("mf-missing")).rejects.toMatchObject({ code: "entity.not_found" }),
		expect(listArtifacts("mf-missing")).rejects.toMatchObject({ code: "entity.not_found" }),
	]);
});

test("returns empty lists for an existing file without markers or chapters", async () => {
	await seedTitle(db.client());

	expect(await listMarkers("mf-1")).toEqual([]);
	expect(await listChapters("mf-1")).toEqual([]);
	expect(await listArtifacts("mf-1")).toEqual([]);
});

test("returns artifacts and chapters of several files grouped by file in their single-file order", async () => {
	await seedTitle(db.client());
	await db.client().insert(schema.metadata).values({
		id: "meta-2",
		stableKey: "movie-2",
		title: "Second Title",
		titleKey: "second title",
		sortTitleKey: "second title",
		type: "movie",
		releaseDate: "2001-01-01",
	});
	await db.client().insert(schema.movies).values({ id: "movie-2", stableKey: "movie-2", metadataId: "meta-2" });
	await db.client().insert(schema.mediaFiles).values({
		id: "mf-2",
		libraryId: "lib-1",
		metadataId: "meta-2",
		movieId: "movie-2",
		fileName: "second.mkv",
		filePath: "/second.mkv",
		size: 2_000,
	});
	await db
		.client()
		.insert(schema.mediaChapters)
		.values([
			{ id: "chapter-2b", mediaFileId: "mf-1", title: "Part Two", startSeconds: 30, endSeconds: 60, chapterIndex: 1 },
			{ id: "chapter-2a", mediaFileId: "mf-1", title: "Part One", startSeconds: 0, endSeconds: 30, chapterIndex: 0 },
			{ id: "chapter-3a", mediaFileId: "mf-2", title: "Only Part", startSeconds: 5, endSeconds: 45, chapterIndex: 0 },
		]);
	await db
		.client()
		.insert(schema.mediaArtifacts)
		.values([
			{
				id: "artifact-1",
				mediaFileId: "mf-1",
				stableKey: "sprites-mf-1-old",
				pluginId: "core",
				kind: "trickplay",
				contentType: "image/jpeg",
				storageKey: "artifacts/sprites-mf-1-old",
				createdAt: new Date("2026-01-01T00:00:01.000Z"),
				updatedAt: new Date("2026-01-01T00:00:01.000Z"),
			},
			{
				id: "artifact-2",
				mediaFileId: "mf-1",
				stableKey: "sprites-mf-1-new",
				pluginId: "core",
				kind: "trickplay",
				contentType: "image/webp",
				storageKey: "artifacts/sprites-mf-1-new",
				createdAt: new Date("2026-01-01T00:00:02.000Z"),
				updatedAt: new Date("2026-01-01T00:00:02.000Z"),
			},
			{
				id: "artifact-3",
				mediaFileId: "mf-2",
				stableKey: "sprites-mf-2",
				pluginId: "core",
				kind: "waveform",
				contentType: "audio/vtt",
				storageKey: "artifacts/sprites-mf-2",
				createdAt: new Date("2026-01-01T00:00:03.000Z"),
				updatedAt: new Date("2026-01-01T00:00:03.000Z"),
			},
		]);

	const [artifacts, chapters] = await Promise.all([
		listArtifactsByMediaFileIds(["mf-1", "mf-2", "mf-missing"]),
		listChaptersByMediaFileIds(["mf-1", "mf-2", "mf-missing"]),
	]);

	expect(artifacts.get("mf-1")).toEqual([
		{
			id: "artifact-2",
			mediaFileId: "mf-1",
			pluginId: "core",
			kind: "trickplay",
			url: "/v1/media-files/mf-1/artifacts/artifact-2",
			contentType: "image/webp",
			createdAt: "2026-01-01T00:00:02.000Z",
		},
		{
			id: "artifact-1",
			mediaFileId: "mf-1",
			pluginId: "core",
			kind: "trickplay",
			url: "/v1/media-files/mf-1/artifacts/artifact-1",
			contentType: "image/jpeg",
			createdAt: "2026-01-01T00:00:01.000Z",
		},
	]);
	expect(artifacts.get("mf-2")).toEqual([
		{
			id: "artifact-3",
			mediaFileId: "mf-2",
			pluginId: "core",
			kind: "waveform",
			url: "/v1/media-files/mf-2/artifacts/artifact-3",
			contentType: "audio/vtt",
			createdAt: "2026-01-01T00:00:03.000Z",
		},
	]);
	expect(artifacts.has("mf-missing")).toBe(false);
	expect(chapters.get("mf-1")).toEqual([
		{ id: "chapter-2a", title: "Part One", startSeconds: 0, endSeconds: 30, index: 0 },
		{ id: "chapter-2b", title: "Part Two", startSeconds: 30, endSeconds: 60, index: 1 },
	]);
	expect(chapters.get("mf-2")).toEqual([{ id: "chapter-3a", title: "Only Part", startSeconds: 5, endSeconds: 45, index: 0 }]);
	expect(chapters.has("mf-missing")).toBe(false);
});

test("answers empty groups for no files and for files without artifacts or chapters", async () => {
	await seedTitle(db.client());

	expect(await listArtifactsByMediaFileIds([])).toEqual(new Map());
	expect(await listChaptersByMediaFileIds([])).toEqual(new Map());
	expect(await listArtifactsByMediaFileIds(["mf-1"])).toEqual(new Map());
	expect(await listChaptersByMediaFileIds(["mf-1"])).toEqual(new Map());
});
