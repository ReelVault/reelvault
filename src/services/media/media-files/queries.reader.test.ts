import { expect, test } from "bun:test";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { seedTitle } from "../../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { listArtifacts, listChapters, listMarkers } from "./queries.reader";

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
