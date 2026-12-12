import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { backfillDefaultVideoHeight, refreshDefaultVideoHeight } from "./default-video-height.writer";

const db = useTestDatabase();

interface StreamSeed {
	index: number;
	height: number;
	isDefault?: boolean;
}

/** One library shared by every seeded file of a test, plus the file's metadata, movie and streams. */
async function seedFile(fileId: string, streams: StreamSeed[]): Promise<void> {
	const client = db.client();
	await client.insert(schema.libraries).values({ id: "lib-height", name: "Height fixtures", type: "movies" }).onConflictDoNothing();
	await client.insert(schema.metadata).values({
		id: `meta-${fileId}`,
		stableKey: `meta-${fileId}`,
		title: `Height Fixtures ${fileId}`,
		type: "movie",
		releaseDate: "2000-01-01",
	});
	await client.insert(schema.movies).values({ id: `movie-${fileId}`, stableKey: `movie-${fileId}`, metadataId: `meta-${fileId}` });
	await client.insert(schema.mediaFiles).values({
		id: fileId,
		libraryId: "lib-height",
		metadataId: `meta-${fileId}`,
		movieId: `movie-${fileId}`,
		fileName: `${fileId}.mkv`,
		filePath: `/media/${fileId}.mkv`,
	});
	if (streams.length > 0) {
		await client.insert(schema.mediaFileVideoStreams).values(
			streams.map((stream) => ({
				mediaFileId: fileId,
				index: stream.index,
				codecName: "h264",
				width: 1280,
				height: stream.height,
				isDefault: stream.isDefault ?? false,
			})),
		);
	}
}

function storedHeight(fileId: string): number | null {
	const row = db.sqlite().query("SELECT default_video_height AS value FROM media_files WHERE id = ?").get(fileId) as
		| { value: number }
		| undefined;

	return row?.value ?? null;
}

async function forceStoredHeight(fileId: string, value: number): Promise<void> {
	await db.client().update(schema.mediaFiles).set({ defaultVideoHeight: value }).where(eq(schema.mediaFiles.id, fileId));
}

describe("refreshDefaultVideoHeight", () => {
	test("stores the default stream height when the default is not the lowest stream", async () => {
		await seedFile("file-a", [
			{ index: 0, height: 720 },
			{ index: 1, height: 1080, isDefault: true },
		]);

		await refreshDefaultVideoHeight(["file-a"]);

		expect(storedHeight("file-a")).toBe(1080);
	});

	test("falls back to the lowest stream index when no stream is flagged default", async () => {
		await seedFile("file-a", [
			{ index: 2, height: 480 },
			{ index: 1, height: 720 },
		]);

		await refreshDefaultVideoHeight(["file-a"]);

		expect(storedHeight("file-a")).toBe(720);
	});

	test("stores zero for a file with no video stream", async () => {
		await seedFile("file-a", []);
		await forceStoredHeight("file-a", 2160);

		await refreshDefaultVideoHeight(["file-a"]);

		expect(storedHeight("file-a")).toBe(0);
	});

	test("changes no row when the stored height already matches the streams", async () => {
		await seedFile("file-a", [{ index: 0, height: 1080, isDefault: true }]);
		await refreshDefaultVideoHeight(["file-a"]);
		const changesBefore = (db.sqlite().query("SELECT total_changes() AS n").get() as { n: number }).n;

		await refreshDefaultVideoHeight(["file-a"]);

		expect((db.sqlite().query("SELECT total_changes() AS n").get() as { n: number }).n).toBe(changesBefore);
		expect(storedHeight("file-a")).toBe(1080);
	});
});

describe("backfillDefaultVideoHeight", () => {
	test("repairs stale heights, fills missing ones and clears a height with no video stream", async () => {
		await seedFile("file-stale", [{ index: 0, height: 2160, isDefault: true }]);
		await seedFile("file-missing", [{ index: 0, height: 720 }]);
		await seedFile("file-empty", []);
		await forceStoredHeight("file-stale", 480);
		await forceStoredHeight("file-empty", 1080);

		await backfillDefaultVideoHeight();

		expect(storedHeight("file-stale")).toBe(2160);
		expect(storedHeight("file-missing")).toBe(720);
		expect(storedHeight("file-empty")).toBe(0);
	});

	test("issues no UPDATE statement on a second boot", async () => {
		await seedFile("file-a", [{ index: 0, height: 1080, isDefault: true }]);
		await backfillDefaultVideoHeight();

		const sqlite = db.sqlite();
		const originalQuery = sqlite.query.bind(sqlite);
		const queries = stubMethod(sqlite, "query", (sql: string) => originalQuery(sql));
		try {
			await backfillDefaultVideoHeight();
		} finally {
			queries.restore();
		}

		expect(queries.calls.filter(([sql]) => String(sql).toLowerCase().startsWith("update"))).toEqual([]);
	});
});
