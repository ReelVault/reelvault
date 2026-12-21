import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { eq } from "drizzle-orm";

import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { deleteDownloadOutput, deleteDownloadOutputIfUnreferenced, downloadFilePath, resolveDownloadFile } from "./download-files.utils";
import { downloadDirectoryForPath } from "./download-storage.utils";

const db = useTestDatabase();
const QUALITY = "720p-mobile" as const;
const SOURCE_PATH = "/media/heat.mkv";
const FINAL_NAME = "Heat.720p-mobile.mp4";

function artifactDirectory(): string {
	return downloadDirectoryForPath(SOURCE_PATH, QUALITY);
}

function byPathRoot(): string {
	return join(serverConfig.paths.downloads, "by-path");
}

/** Plants one output file as the only entry of its artifact directory. */
function plantOutput(fileName: string, bytes: string): string {
	const path = join(artifactDirectory(), fileName);
	mkdirSync(artifactDirectory(), { recursive: true });
	writeFileSync(path, bytes);

	return path;
}

/** Plants a directory, holding one file, where the output file should be. */
function plantDirectoryOutput(fileName: string): string {
	const path = join(artifactDirectory(), fileName);
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, "inner.txt"), "inner");

	return path;
}

async function insertDownload(id: string, status: "pending" | "completed"): Promise<void> {
	await db.client().insert(schema.downloads).values({
		id,
		profileId: "profile-1",
		mediaFileId: "file-1",
		quality: QUALITY,
		status,
		fileName: FINAL_NAME,
	});
}

beforeEach(async () => {
	removeTreeSync(serverConfig.paths.downloads);
	const client = db.client();
	await client.insert(schema.users).values({ id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await client.insert(schema.profiles).values({ id: "profile-1", userId: "user-1", name: "Ann" });
	await client.insert(schema.libraries).values({ id: "lib-1", name: "Movies", type: "movies" });
	await client
		.insert(schema.metadata)
		.values({ id: "meta-1", stableKey: "movie-heat", title: "Heat", type: "movie", releaseDate: "1995-12-15" });
	await client.insert(schema.movies).values({ id: "movie-1", stableKey: "movie-heat", metadataId: "meta-1" });
	await client.insert(schema.mediaFiles).values({
		id: "file-1",
		libraryId: "lib-1",
		metadataId: "meta-1",
		movieId: "movie-1",
		fileName: "Heat.mkv",
		filePath: SOURCE_PATH,
		size: 1_000,
		duration: 3_600,
		isDefault: true,
	});
});

afterEach(() => {
	removeTreeSync(serverConfig.paths.downloads);
});

describe("deleteDownloadOutput", () => {
	test("removes a present output and prunes its empty parent directories up to the by-path root", async () => {
		const path = plantOutput(FINAL_NAME, "video");

		await deleteDownloadOutput(path);

		expect(existsSync(path)).toBe(false);
		expect(existsSync(artifactDirectory())).toBe(false);
		expect(existsSync(dirname(artifactDirectory()))).toBe(false);
		expect(existsSync(dirname(dirname(artifactDirectory())))).toBe(false);
		expect(existsSync(byPathRoot())).toBe(true);
	});

	test("keeps a parent directory that still holds a sibling file", async () => {
		const path = plantOutput(FINAL_NAME, "video");
		writeFileSync(join(artifactDirectory(), "sibling.txt"), "keep");

		await deleteDownloadOutput(path);

		expect(existsSync(path)).toBe(false);
		expect(readFileSync(join(artifactDirectory(), "sibling.txt"), "utf8")).toBe("keep");
	});

	test("leaves every directory in place when the output is absent", async () => {
		mkdirSync(artifactDirectory(), { recursive: true });
		const path = join(artifactDirectory(), FINAL_NAME);

		await deleteDownloadOutput(path);

		expect(existsSync(path)).toBe(false);
		expect(existsSync(artifactDirectory())).toBe(true);
		expect(existsSync(dirname(artifactDirectory()))).toBe(true);
	});

	test("creates nothing when the output's directory tree is absent", async () => {
		const path = join(artifactDirectory(), FINAL_NAME);

		await deleteDownloadOutput(path);

		expect(existsSync(path)).toBe(false);
		expect(existsSync(artifactDirectory())).toBe(false);
		expect(existsSync(byPathRoot())).toBe(false);
	});

	test("leaves a directory at the output path and its contents in place", async () => {
		const path = plantDirectoryOutput(FINAL_NAME);

		await expect(deleteDownloadOutput(path)).rejects.toMatchObject({ code: "ERR_FS_EISDIR" });

		expect(readFileSync(join(path, "inner.txt"), "utf8")).toBe("inner");
		expect(existsSync(artifactDirectory())).toBe(true);
	});

	test("tolerates a racing cleanup removing the same output", async () => {
		const path = plantOutput(FINAL_NAME, "video");

		await Promise.all([deleteDownloadOutput(path), deleteDownloadOutput(path)]);

		expect(existsSync(path)).toBe(false);
		expect(existsSync(artifactDirectory())).toBe(false);
		expect(existsSync(byPathRoot())).toBe(true);
	});

	test("refuses to unlink a path outside the downloads directory", async () => {
		const outside = join(serverConfig.paths.downloads, "..", `outside-${process.pid}.txt`);
		writeFileSync(outside, "keep");

		try {
			await expect(deleteDownloadOutput(outside)).rejects.toMatchObject({ code: "validation.invalid_request" });
			expect(readFileSync(outside, "utf8")).toBe("keep");
		} finally {
			rmSync(outside, { force: true });
		}
	});

	test("refuses a stored download name that escapes the downloads directory", async () => {
		await insertDownload("dl-escape", "completed");
		await db.client().update(schema.downloads).set({ fileName: "../../outside.mp4" }).where(eq(schema.downloads.id, "dl-escape"));
		const [row] = await db.client().select().from(schema.downloads).where(eq(schema.downloads.id, "dl-escape"));

		expect(await resolveDownloadFile(row)).toBeNull();
		expect(() => downloadFilePath("../escape", FINAL_NAME)).toThrow(expect.objectContaining({ code: "validation.invalid_request" }));
	});
});

describe("deleteDownloadOutputIfUnreferenced", () => {
	test("removes a final output no completed download serves", async () => {
		await insertDownload("dl-self", "pending");
		const path = plantOutput(FINAL_NAME, "video");

		await deleteDownloadOutputIfUnreferenced({ downloadId: "dl-self", mediaFileId: "file-1", quality: QUALITY, outputPath: path });

		expect(existsSync(path)).toBe(false);
		expect(existsSync(artifactDirectory())).toBe(false);
		expect(existsSync(byPathRoot())).toBe(true);
	});

	test("keeps a final output a completed download still serves", async () => {
		await insertDownload("dl-self", "pending");
		await insertDownload("dl-other", "completed");
		const path = plantOutput(FINAL_NAME, "video");

		await deleteDownloadOutputIfUnreferenced({ downloadId: "dl-self", mediaFileId: "file-1", quality: QUALITY, outputPath: path });

		expect(readFileSync(path, "utf8")).toBe("video");
	});

	test("leaves the tree untouched when the final output is absent", async () => {
		await insertDownload("dl-self", "pending");
		mkdirSync(artifactDirectory(), { recursive: true });
		const path = join(artifactDirectory(), FINAL_NAME);

		await deleteDownloadOutputIfUnreferenced({ downloadId: "dl-self", mediaFileId: "file-1", quality: QUALITY, outputPath: path });

		expect(existsSync(path)).toBe(false);
		expect(existsSync(artifactDirectory())).toBe(true);
	});

	test("leaves a directory at the final path when a completed download serves it", async () => {
		await insertDownload("dl-self", "pending");
		await insertDownload("dl-other", "completed");
		const path = plantDirectoryOutput(FINAL_NAME);

		await deleteDownloadOutputIfUnreferenced({ downloadId: "dl-self", mediaFileId: "file-1", quality: QUALITY, outputPath: path });

		expect(readFileSync(join(path, "inner.txt"), "utf8")).toBe("inner");
	});

	test("refuses an unreferenced directory at the final path", async () => {
		await insertDownload("dl-self", "pending");
		const path = plantDirectoryOutput(FINAL_NAME);

		await expect(
			deleteDownloadOutputIfUnreferenced({ downloadId: "dl-self", mediaFileId: "file-1", quality: QUALITY, outputPath: path }),
		).rejects.toMatchObject({ code: "ERR_FS_EISDIR" });

		expect(readFileSync(join(path, "inner.txt"), "utf8")).toBe("inner");
		expect(existsSync(artifactDirectory())).toBe(true);
	});
});
