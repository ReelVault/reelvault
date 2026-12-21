import { afterEach, describe, expect, test } from "bun:test";

import { systemResourcesService } from "@/config/system-resources.service";
import { schema } from "@/integrations/drizzle-orm/database.schema";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { sidecarMetadataWriter } from "./sidecar-metadata-writer.runtime";
import { sidecarSyncService } from "./sidecar-sync.service";

// Libraries, titles, media files and the sync's grouping run against the migrated test database. The
// sync itself is real. Stubbed: `sidecarMetadataWriter.saveMovie`, the sidecar file write on disk (it
// records each call and can be gated or failed), and `systemResourcesService.getIoConcurrency`, the
// host capacity that bounds parallel syncs.
const db = useTestDatabase();
const activeStubs: Array<{ restore(): void }> = [];

afterEach(() => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
});

async function seedLibrary(
	name: string,
	metadataStorageMode: "database" | "sidecar" | "database_and_sidecar",
	path: string,
): Promise<string> {
	const [library] = await db
		.client()
		.insert(schema.libraries)
		.values({ name, type: "movies", metadataStorageMode })
		.returning({ id: schema.libraries.id });
	if (!library) throw new Error("Expected the library insert to return a row");
	await db.client().insert(schema.libraryPaths).values({ libraryId: library.id, stableKey: library.id, path });

	return library.id;
}

async function seedLibraryWithPaths(
	name: string,
	metadataStorageMode: "database" | "sidecar" | "database_and_sidecar",
	sidecarFlavor: "reelvault" | "kodi",
	paths: Array<{ path: string; metadataStorageMode: "database" | "sidecar" | "database_and_sidecar" | null; isActive?: boolean }>,
): Promise<string> {
	const [library] = await db
		.client()
		.insert(schema.libraries)
		.values({ name, type: "movies", metadataStorageMode, sidecarFlavor })
		.returning({ id: schema.libraries.id });
	if (!library) throw new Error("Expected the library insert to return a row");
	for (const [index, libraryPath] of paths.entries()) {
		await db
			.client()
			.insert(schema.libraryPaths)
			.values({
				libraryId: library.id,
				stableKey: `${library.id}-path-${index}`,
				path: libraryPath.path,
				metadataStorageMode: libraryPath.metadataStorageMode,
				isActive: libraryPath.isActive ?? true,
			});
	}

	return library.id;
}

async function seedTitle(metadataId: string): Promise<string> {
	await db
		.client()
		.insert(schema.metadata)
		.values({ id: metadataId, stableKey: metadataId, title: metadataId, type: "movie", releaseDate: "2020-01-01" });
	const [movie] = await db.client().insert(schema.movies).values({ stableKey: metadataId, metadataId }).returning({ id: schema.movies.id });
	if (!movie) throw new Error("Expected the movie insert to return a row");

	return movie.id;
}

async function seedFile(libraryId: string, filePath: string, metadataId: string, movieId: string): Promise<void> {
	await db
		.client()
		.insert(schema.mediaFiles)
		.values({
			libraryId,
			metadataId,
			movieId,
			filePath,
			fileName: filePath.slice(filePath.lastIndexOf("/") + 1),
		});
}

async function seedEpisodeFile(libraryId: string, filePath: string, metadataId: string, episodeId: string): Promise<void> {
	await db
		.client()
		.insert(schema.mediaFiles)
		.values({
			libraryId,
			metadataId,
			episodeId,
			filePath,
			fileName: filePath.slice(filePath.lastIndexOf("/") + 1),
		});
}

/** Waits until `condition` holds, polling a bounded number of times so a sync that never starts fails loudly. */
async function until(condition: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 200 && !condition(); attempt++) await Bun.sleep(5);
	if (!condition()) throw new Error("The expected sidecar write never happened");
}

describe("sidecarSyncService", () => {
	test("re-writes sidecars for every library holding the title's media files", async () => {
		const movieId = await seedTitle("metadata-1");
		const first = await seedLibrary("Movies", "database_and_sidecar", "/media");
		const second = await seedLibrary("Elsewhere", "database_and_sidecar", "/elsewhere");
		await seedFile(first, "/media/movie/movie.mkv", "metadata-1", movieId);
		await seedFile(second, "/elsewhere/movie/movie.mkv", "metadata-1", movieId);
		const savedMovies: string[] = [];
		activeStubs.push(
			stubMethod(sidecarMetadataWriter, "saveMovie", (input: { metadataId: string; movieDirectory: string }) => {
				savedMovies.push(`${input.metadataId}:${input.movieDirectory}`);

				return Promise.resolve({ documentPath: "", writtenFiles: [] });
			}),
		);

		await sidecarSyncService.syncForMetadata("metadata-1");

		expect(savedMovies.toSorted((a, b) => a.localeCompare(b))).toEqual(["metadata-1:/elsewhere/movie", "metadata-1:/media/movie"]);
	});

	test("a library that keeps metadata only in the database gets no sidecar writes", async () => {
		const movieId = await seedTitle("metadata-1");
		const libraryId = await seedLibrary("Movies", "database", "/media");
		await seedFile(libraryId, "/media/movie/movie.mkv", "metadata-1", movieId);
		let saveCalls = 0;
		activeStubs.push(
			stubMethod(sidecarMetadataWriter, "saveMovie", () => {
				saveCalls++;

				return Promise.resolve({ documentPath: "", writtenFiles: [] });
			}),
		);

		await sidecarSyncService.syncForMetadata("metadata-1");

		expect(saveCalls).toBe(0);
	});
});

describe("sidecarSyncService projected reads", () => {
	test("writes the series, season and episode documents for a series title", async () => {
		const libraryId = await seedLibrary("Series", "sidecar", "/media");
		const client = db.client();
		await client
			.insert(schema.metadata)
			.values({ id: "metadata-tv", stableKey: "metadata-tv", title: "Show", type: "tv_show", releaseDate: "2019-01-01" });
		await client
			.insert(schema.seasons)
			.values({ id: "season-tv-1", metadataId: "metadata-tv", stableKey: "season-tv-1", seasonNumber: 1, name: "Season One" });
		await client.insert(schema.episodes).values([
			{ id: "episode-tv-1", seasonId: "season-tv-1", stableKey: "episode-tv-1", episodeNumber: 1, title: "Pilot" },
			{ id: "episode-tv-2", seasonId: "season-tv-1", stableKey: "episode-tv-2", episodeNumber: 2, title: "Second" },
		]);
		await seedEpisodeFile(libraryId, "/media/show/Season 01/s01e01.mkv", "metadata-tv", "episode-tv-1");
		await seedEpisodeFile(libraryId, "/media/show/Season 01/s01e02.mkv", "metadata-tv", "episode-tv-2");
		const saved: string[] = [];
		const writeResult = Promise.resolve({ documentPath: "", writtenFiles: [] });
		activeStubs.push(
			stubMethod(
				sidecarMetadataWriter,
				"saveSeries",
				(input: { metadataId: string; seriesDirectory: string; flavor?: string | undefined }) => {
					saved.push(`series:${input.metadataId}:${input.seriesDirectory}:${input.flavor}`);

					return writeResult;
				},
			),
			stubMethod(
				sidecarMetadataWriter,
				"saveSeason",
				(input: { seasonId: string; seasonDirectory: string; seasonNumber: number; flavor?: string | undefined }) => {
					saved.push(`season:${input.seasonId}:${input.seasonDirectory}:${input.seasonNumber}:${input.flavor}`);

					return writeResult;
				},
			),
			stubMethod(
				sidecarMetadataWriter,
				"saveEpisode",
				(input: { episodeId: string; episodeDirectory: string; videoBaseName: string; flavor?: string | undefined }) => {
					saved.push(`episode:${input.episodeId}:${input.episodeDirectory}:${input.videoBaseName}:${input.flavor}`);

					return writeResult;
				},
			),
		);

		await sidecarSyncService.syncForMetadata("metadata-tv");

		expect(saved.toSorted((a, b) => a.localeCompare(b))).toEqual([
			"episode:episode-tv-1:/media/show/Season 01:s01e01:reelvault",
			"episode:episode-tv-2:/media/show/Season 01:s01e02:reelvault",
			"season:season-tv-1:/media/show/Season 01:1:reelvault",
			"series:metadata-tv:/media/show:reelvault",
		]);
	});

	test("honours per-path storage modes and the library flavor across multiple paths", async () => {
		const movieId = await seedTitle("metadata-multi");
		const libraryId = await seedLibraryWithPaths("Multi", "database", "kodi", [
			{ path: "/media", metadataStorageMode: null },
			{ path: "/elsewhere", metadataStorageMode: "database_and_sidecar" },
			{ path: "/dormant", metadataStorageMode: "sidecar", isActive: false },
		]);
		await seedFile(libraryId, "/media/movie/movie.mkv", "metadata-multi", movieId);
		await seedFile(libraryId, "/elsewhere/movie/movie.mkv", "metadata-multi", movieId);
		await seedFile(libraryId, "/dormant/movie/movie.mkv", "metadata-multi", movieId);
		const savedMovies: string[] = [];
		activeStubs.push(
			stubMethod(
				sidecarMetadataWriter,
				"saveMovie",
				(input: { metadataId: string; movieDirectory: string; flavor?: string | undefined }) => {
					savedMovies.push(`${input.metadataId}:${input.movieDirectory}:${input.flavor}`);

					return Promise.resolve({ documentPath: "", writtenFiles: [] });
				},
			),
		);

		await sidecarSyncService.syncForMetadata("metadata-multi");

		expect(savedMovies.toSorted((a, b) => a.localeCompare(b))).toEqual([
			"metadata-multi:/dormant/movie:kodi",
			"metadata-multi:/elsewhere/movie:kodi",
		]);
	});
});

describe("sidecarSyncService failure reporting", () => {
	test("a failed sidecar write is reported as a warning, and the next sync still runs", async () => {
		const movieId = await seedTitle("metadata-1");
		const libraryId = await seedLibrary("Movies", "database_and_sidecar", "/media");
		await seedFile(libraryId, "/media/movie/movie.mkv", "metadata-1", movieId);
		const warnings: string[] = [];
		let attempts = 0;
		activeStubs.push(
			stubMethod(sidecarSyncService.logger, "warn", (message: string) => {
				warnings.push(message);

				return undefined;
			}),
			stubMethod(sidecarMetadataWriter, "saveMovie", () => {
				attempts++;

				return attempts === 1 ? Promise.reject(new Error("disk full")) : Promise.resolve({ documentPath: "", writtenFiles: [] });
			}),
		);

		sidecarSyncService.scheduleSync("metadata-1");
		await until(() => warnings.length === 1);
		expect(warnings).toEqual(["Sidecar sync failed"]);

		sidecarSyncService.scheduleSync("metadata-1");
		await until(() => attempts === 2);
		expect(attempts).toBe(2);
	});
});

describe("sidecarSyncService scheduling", () => {
	test("repeated requests for one title coalesce into one re-run", async () => {
		const movieId = await seedTitle("metadata-coalesce");
		const libraryId = await seedLibrary("Movies", "database_and_sidecar", "/media");
		await seedFile(libraryId, "/media/coalesce/coalesce.mkv", "metadata-coalesce", movieId);
		const gates: Array<() => void> = [];
		let calls = 0;
		activeStubs.push(
			stubMethod(sidecarMetadataWriter, "saveMovie", () => {
				calls++;

				return new Promise((resolve) => {
					gates.push(() => resolve({ documentPath: "", writtenFiles: [] }));
				});
			}),
		);

		sidecarSyncService.scheduleSync("metadata-coalesce");
		sidecarSyncService.scheduleSync("metadata-coalesce");
		sidecarSyncService.scheduleSync("metadata-coalesce");
		await until(() => calls === 1);
		await Bun.sleep(20);
		expect(calls).toBe(1);

		gates[0]?.();
		// Exactly one re-run for the requests that arrived while the first ran.
		await until(() => calls === 2);
		await Bun.sleep(20);
		expect(calls).toBe(2);

		gates[1]?.();
	});

	test("concurrent title syncs are bounded by the io concurrency", async () => {
		const movieA = await seedTitle("metadata-a");
		const movieB = await seedTitle("metadata-b");
		const libraryId = await seedLibrary("Movies", "database_and_sidecar", "/media");
		await seedFile(libraryId, "/media/a/a.mkv", "metadata-a", movieA);
		await seedFile(libraryId, "/media/b/b.mkv", "metadata-b", movieB);
		const started: string[] = [];
		const gates = new Map<string, () => void>();
		activeStubs.push(
			stubMethod(systemResourcesService, "getIoConcurrency", () => 1),
			stubMethod(sidecarMetadataWriter, "saveMovie", (input: { metadataId: string }) => {
				started.push(input.metadataId);

				return new Promise((resolve) => {
					gates.set(input.metadataId, () => resolve({ documentPath: "", writtenFiles: [] }));
				});
			}),
		);

		sidecarSyncService.scheduleSync("metadata-a");
		sidecarSyncService.scheduleSync("metadata-b");
		await until(() => started.length === 1);
		await Bun.sleep(20);
		expect(started).toEqual(["metadata-a"]);

		gates.get("metadata-a")?.();
		await until(() => started.length === 2);
		expect(started).toEqual(["metadata-a", "metadata-b"]);

		gates.get("metadata-b")?.();
	});
});

// Runs last: drain latches the singleton for the rest of the process, as it does at shutdown.
describe("sidecarSyncService shutdown drain", () => {
	test("drain finishes the queued rewrite and its re-run, then refuses a title scheduled after it started", async () => {
		const drainingMovieId = await seedTitle("metadata-drain");
		const lateMovieId = await seedTitle("metadata-late");
		const libraryId = await seedLibrary("Movies", "database_and_sidecar", "/media");
		await seedFile(libraryId, "/media/drain/drain.mkv", "metadata-drain", drainingMovieId);
		await seedFile(libraryId, "/media/late/late.mkv", "metadata-late", lateMovieId);
		const gates = new Map<string, Array<() => void>>();
		const written: string[] = [];
		const refused: string[] = [];
		activeStubs.push(
			stubMethod(sidecarMetadataWriter, "saveMovie", (input: { metadataId: string }) => {
				written.push(input.metadataId);

				return new Promise((resolve) => {
					const pendingGates = gates.get(input.metadataId) ?? [];
					pendingGates.push(() => resolve({ documentPath: "", writtenFiles: [] }));
					gates.set(input.metadataId, pendingGates);
				});
			}),
			stubMethod(sidecarSyncService.logger, "debug", (_message: string, meta?: { metadataId?: string }) => {
				if (meta?.metadataId) refused.push(meta.metadataId);
			}),
		);

		sidecarSyncService.scheduleSync("metadata-drain");
		await until(() => written.length === 1);
		// A second request while the first run reads asks for exactly one re-run.
		sidecarSyncService.scheduleSync("metadata-drain");

		let drained = false;
		const drain = sidecarSyncService.drain().then(() => {
			drained = true;
		});
		sidecarSyncService.scheduleSync("metadata-late");

		await Bun.sleep(20);
		// The gated write still runs, so the drain cannot have resolved; the late title is refused.
		expect(drained).toBe(false);
		expect(written).toEqual(["metadata-drain"]);
		expect(refused).toEqual(["metadata-late"]);

		gates.get("metadata-drain")?.[0]?.();
		await until(() => written.length === 2);
		// The re-run scheduled by the finished run is part of the drain, not a new title.
		expect(drained).toBe(false);

		gates.get("metadata-drain")?.[1]?.();
		await drain;
		expect(drained).toBe(true);
		expect(written).toEqual(["metadata-drain", "metadata-drain"]);
	});
});
