import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import type { TestClient } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { findForTechnicalRefresh, findForTechnicalRefreshLean } from "./playback.reader";

const db = useTestDatabase();

let statements: string[] = [];

beforeEach(() => {
	statements = [];
	const sqlite = db.sqlite();
	const query = sqlite.query.bind(sqlite);
	spyOn(sqlite, "query").mockImplementation((sql: string) => {
		statements.push(sql);

		return query(sql);
	});
});

async function seedTechnicalFile(client: TestClient, filePath: string, metadataId: string): Promise<string> {
	const id = await insertMovieMediaFile(client, filePath, metadataId);
	await client.update(schema.mediaFiles).set({ size: 4242, sourceMtimeMs: 777 }).where(eq(schema.mediaFiles.id, id));

	return id;
}

async function libraryIdOf(client: TestClient, id: string): Promise<string> {
	const [row] = await client.select({ libraryId: schema.mediaFiles.libraryId }).from(schema.mediaFiles).where(eq(schema.mediaFiles.id, id));
	if (!row) throw new Error("Expected the seeded media file row");

	return row.libraryId;
}

describe("lean technical refresh read", () => {
	test("reads the lean fields in one statement without the audio streams table", async () => {
		const client = db.client();
		const id = await seedTechnicalFile(client, "/media/lean.mkv", "lean-meta-1");
		const libraryId = await libraryIdOf(client, id);
		await client.insert(schema.mediaFileAudioStreams).values([
			{
				mediaFileId: id,
				index: 1,
				codecName: "aac",
				codecLongName: "AAC",
				channels: 2,
				channelLayout: "stereo",
				sampleRate: 48000,
				bitRate: 128000,
				language: "en",
				title: "Main",
				isDefault: true,
			},
			{ mediaFileId: id, index: 3, codecName: "ac3", channels: 6, language: null, isCommentary: true },
		]);
		statements = [];

		const row = await findForTechnicalRefreshLean(id);

		expect(row).toEqual({ id, libraryId, filePath: "/media/lean.mkv", size: 4242, sourceMtimeMs: 777 });
		expect(statements).toHaveLength(1);
		expect(statements[0]).toContain('"libraries"');
		expect(statements[0]).not.toContain("media_file_audio_streams");
		expect(statements[0]).not.toContain("format_name");
	});
});

describe("full technical refresh read", () => {
	test("reads the full row with its stored audio streams", async () => {
		const client = db.client();
		const id = await seedTechnicalFile(client, "/media/full.mkv", "full-meta-1");
		const libraryId = await libraryIdOf(client, id);
		await client.insert(schema.mediaFileAudioStreams).values([
			{
				mediaFileId: id,
				index: 1,
				codecName: "aac",
				codecLongName: "AAC",
				channels: 2,
				channelLayout: "stereo",
				sampleRate: 48000,
				bitRate: 128000,
				language: "en",
				title: "Main",
				isDefault: true,
			},
			{ mediaFileId: id, index: 3, codecName: "ac3", channels: 6, language: null, isCommentary: true },
		]);

		const row = await findForTechnicalRefresh(id);

		expect(row).toEqual({
			id,
			libraryId,
			filePath: "/media/full.mkv",
			size: 4242,
			sourceMtimeMs: 777,
			audioStreams: [
				{
					mediaFileId: id,
					index: 1,
					codecName: "aac",
					codecLongName: "AAC",
					channels: 2,
					channelLayout: "stereo",
					sampleRate: 48000,
					bitRate: 128000,
					language: "en",
					title: "Main",
					isDefault: true,
					isForced: false,
					isCommentary: false,
					isVisualImpaired: false,
				},
				{
					mediaFileId: id,
					index: 3,
					codecName: "ac3",
					codecLongName: null,
					channels: 6,
					channelLayout: null,
					sampleRate: null,
					bitRate: null,
					language: null,
					title: null,
					isDefault: false,
					isForced: false,
					isCommentary: true,
					isVisualImpaired: false,
				},
			],
		});
	});

	test("reads an empty audio stream list for a file with no audio rows", async () => {
		const client = db.client();
		const id = await seedTechnicalFile(client, "/media/no-audio.mkv", "no-audio-meta-1");
		const libraryId = await libraryIdOf(client, id);

		expect(await findForTechnicalRefreshLean(id)).toEqual({
			id,
			libraryId,
			filePath: "/media/no-audio.mkv",
			size: 4242,
			sourceMtimeMs: 777,
		});
		expect(await findForTechnicalRefresh(id)).toEqual({
			id,
			libraryId,
			filePath: "/media/no-audio.mkv",
			size: 4242,
			sourceMtimeMs: 777,
			audioStreams: [],
		});
	});

	test("returns undefined from both reads for a media file id that does not exist", async () => {
		expect(await findForTechnicalRefreshLean("mf-missing")).toBeUndefined();
		expect(await findForTechnicalRefresh("mf-missing")).toBeUndefined();
	});

	test("reads a file whose library is gone as absent from both reads", async () => {
		const client = db.client();
		const id = await seedTechnicalFile(client, "/media/orphan.mkv", "orphan-meta-1");
		db.sqlite().run("PRAGMA foreign_keys = OFF");
		try {
			await client.update(schema.mediaFiles).set({ libraryId: "library-gone" }).where(eq(schema.mediaFiles.id, id));
		} finally {
			db.sqlite().run("PRAGMA foreign_keys = ON");
		}

		expect(await findForTechnicalRefreshLean(id)).toBeUndefined();
		expect(await findForTechnicalRefresh(id)).toBeUndefined();
	});
});
