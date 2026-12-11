import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { checkPropertyAsync, custom } from "../../../../tests/helpers/property.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { backfillLatestMediaCreatedAt, markLatestMediaCreatedAt, refreshLatestMediaCreatedAt } from "./media-presence.writer";

const db = useTestDatabase();

async function insertMetadata(ids: string[]): Promise<void> {
	await db
		.client()
		.insert(schema.metadata)
		.values(
			ids.map((id) => ({
				id,
				stableKey: id,
				title: id,
				type: "movie" as const,
				releaseDate: "2020-01-01",
			})),
		);
}

async function insertMediaFile(id: string, metadataId: string, createdAtSeconds: number): Promise<void> {
	await db.client().insert(schema.libraries).values({ id: "lib-1", name: "Library", type: "movies" }).onConflictDoNothing();
	await db
		.client()
		.insert(schema.movies)
		.values({ id: `movie-${metadataId}`, stableKey: `movie-${metadataId}`, metadataId })
		.onConflictDoNothing();
	await db
		.client()
		.insert(schema.mediaFiles)
		.values({
			id,
			libraryId: "lib-1",
			metadataId,
			movieId: `movie-${metadataId}`,
			fileName: `${id}.mkv`,
			filePath: `/media/${id}.mkv`,
			isEnabled: true,
			createdAt: new Date(createdAtSeconds * 1_000),
		});
}

function storedLatest(metadataId: string): number | null {
	const row = db.sqlite().query("SELECT latest_media_created_at AS value FROM metadata WHERE id = ?").get(metadataId) as
		| { value: number | null }
		| undefined;

	return row?.value ?? null;
}

function totalChanges(): number {
	return (db.sqlite().query("SELECT total_changes() AS n").get() as { n: number }).n;
}

describe("markLatestMediaCreatedAt", () => {
	test("keeps the newest file timestamp when an older file is added later", async () => {
		await insertMetadata(["m-1"]);

		await markLatestMediaCreatedAt("m-1", new Date(1_000 * 1_000));
		await markLatestMediaCreatedAt("m-1", new Date(2_000 * 1_000));
		await markLatestMediaCreatedAt("m-1", new Date(1_500 * 1_000));

		expect(storedLatest("m-1")).toBe(2_000);
	});
});

describe("markLatestMediaCreatedAt writes", () => {
	test("changes no row when a later file is not newer than the stored stamp", async () => {
		await insertMetadata(["m-1"]);
		await markLatestMediaCreatedAt("m-1", new Date(2_000 * 1_000));
		const changesBefore = totalChanges();

		await markLatestMediaCreatedAt("m-1", new Date(1_500 * 1_000));
		await markLatestMediaCreatedAt("m-1", new Date(2_000 * 1_000));

		expect(totalChanges()).toBe(changesBefore);
		expect(storedLatest("m-1")).toBe(2_000);
	});
});

describe("refreshLatestMediaCreatedAt", () => {
	test("drops the stored stamp to the remaining newest file after the newest one is deleted", async () => {
		await insertMetadata(["m-1"]);
		await insertMediaFile("f-old", "m-1", 1_000);
		await insertMediaFile("f-new", "m-1", 2_000);
		await markLatestMediaCreatedAt("m-1", new Date(2_000 * 1_000));

		await db.client().delete(schema.mediaFiles).where(eq(schema.mediaFiles.id, "f-new"));
		await refreshLatestMediaCreatedAt(["m-1"]);

		expect(storedLatest("m-1")).toBe(1_000);
	});

	test("clears the stamp when the last file is gone", async () => {
		await insertMetadata(["m-1"]);
		await insertMediaFile("f-only", "m-1", 1_000);
		await markLatestMediaCreatedAt("m-1", new Date(1_000 * 1_000));

		await db.client().delete(schema.mediaFiles).where(eq(schema.mediaFiles.id, "f-only"));
		await refreshLatestMediaCreatedAt(["m-1"]);

		expect(storedLatest("m-1")).toBeNull();
	});
});

describe("backfillLatestMediaCreatedAt", () => {
	test("fills titles that have files and leaves fileless titles NULL", async () => {
		await insertMetadata(["m-with", "m-without"]);
		await insertMediaFile("f-1", "m-with", 3_000);

		await backfillLatestMediaCreatedAt();

		expect(storedLatest("m-with")).toBe(3_000);
		expect(storedLatest("m-without")).toBeNull();
	});

	test("skips the UPDATE statement when no title has a missing stamp", async () => {
		await insertMetadata(["m-with", "m-without"]);
		await insertMediaFile("f-1", "m-with", 3_000);
		await backfillLatestMediaCreatedAt();

		const sqlite = db.sqlite();
		const originalQuery = sqlite.query.bind(sqlite);
		const queries = stubMethod(sqlite, "query", (sql: string) => originalQuery(sql));
		try {
			await backfillLatestMediaCreatedAt();
		} finally {
			queries.restore();
		}

		expect(queries.calls.filter(([sql]) => String(sql).toLowerCase().startsWith("update"))).toEqual([]);
	});

	test("repairs a title that gains its first file after a clean boot", async () => {
		await insertMetadata(["m-clean", "m-drift"]);
		await insertMediaFile("f-1", "m-clean", 1_000);
		await backfillLatestMediaCreatedAt();
		await insertMediaFile("f-2", "m-drift", 2_000);

		await backfillLatestMediaCreatedAt();

		expect(storedLatest("m-clean")).toBe(1_000);
		expect(storedLatest("m-drift")).toBe(2_000);
	});
});

interface PresenceOperation {
	kind: number;
	metadataIndex: number;
	otherIndex: number;
	fileIndex: number;
	seconds: number;
}

interface PresenceState {
	metadataIds: string[];
	files: Map<string, { metadataId: string; seconds: number }>;
	nextFile: number;
}

async function applyPresenceOperation(operation: PresenceOperation, state: PresenceState): Promise<void> {
	const metadataId = state.metadataIds[operation.metadataIndex] ?? "m-0";
	const fileIds = [...state.files.keys()];
	const fileId = fileIds[operation.fileIndex % Math.max(1, fileIds.length)];
	const file = fileId === undefined ? undefined : state.files.get(fileId);

	switch (operation.kind) {
		case 0: {
			const addedId = `f-${state.nextFile++}`;
			await insertMediaFile(addedId, metadataId, operation.seconds);
			state.files.set(addedId, { metadataId, seconds: operation.seconds });
			await markLatestMediaCreatedAt(metadataId, new Date(operation.seconds * 1_000));
			return;
		}
		case 1:
			if (fileId === undefined || file === undefined) return;
			await db.client().delete(schema.mediaFiles).where(eq(schema.mediaFiles.id, fileId));
			state.files.delete(fileId);
			await refreshLatestMediaCreatedAt([file.metadataId]);
			return;
		case 2: {
			if (fileId === undefined || file === undefined) return;
			const destination = state.metadataIds[operation.otherIndex] ?? "m-0";
			if (destination === file.metadataId) return;
			await db
				.client()
				.update(schema.mediaFiles)
				.set({ metadataId: destination, movieId: `movie-${destination}` })
				.where(eq(schema.mediaFiles.id, fileId));
			state.files.set(fileId, { metadataId: destination, seconds: file.seconds });
			await refreshLatestMediaCreatedAt([file.metadataId]);
			await markLatestMediaCreatedAt(destination, new Date(file.seconds * 1_000));
			return;
		}
		case 3:
			await refreshLatestMediaCreatedAt([metadataId]);
			return;
		default:
			await db.client().update(schema.metadata).set({ latestMediaCreatedAt: null }).where(eq(schema.metadata.id, metadataId));
			await backfillLatestMediaCreatedAt();
	}
}

test("after any sequence of adds, deletes, moves and repairs the stamp is the newest linked file", async () => {
	const metadataIds = ["m-0", "m-1", "m-2"];
	await insertMetadata(metadataIds);
	const state: PresenceState = { metadataIds, files: new Map(), nextFile: 0 };

	const expected = (metadataId: string): number | null => {
		let max: number | null = null;
		for (const file of state.files.values()) {
			if (file.metadataId === metadataId && (max === null || file.seconds > max)) max = file.seconds;
		}

		return max;
	};

	await checkPropertyAsync(
		custom((random) =>
			Array.from(
				{ length: 30 },
				(): PresenceOperation => ({
					kind: Math.floor(random() * 5),
					metadataIndex: Math.floor(random() * metadataIds.length),
					otherIndex: Math.floor(random() * metadataIds.length),
					fileIndex: Math.floor(random() * 1_000_000),
					seconds: Math.floor(random() * 10_000),
				}),
			),
		),
		async (operations) => {
			for (const operation of operations) {
				await applyPresenceOperation(operation, state);
				for (const id of metadataIds) expect(storedLatest(id)).toBe(expected(id));
			}
		},
		{ runs: 10, seed: 0x50524553 },
	);
});
