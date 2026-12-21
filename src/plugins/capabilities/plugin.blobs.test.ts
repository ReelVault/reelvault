import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdir, readdir, utimes } from "node:fs/promises";
import { join } from "node:path";

import { file, write } from "bun";
import { eq } from "drizzle-orm";

import { serverConfig } from "@/config/server/server.config";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { withPluginStorageQuota } from "@/services/plugins/plugin-storage-quota.service";
import { isNullish } from "@/utils/types/type.utils";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { pluginBlobsService } from "./plugin.blobs";
import { pluginStorageService } from "./plugin.storage";

// Blobs are written to the migrated test database and to the test blob root, so the
// tests read back rows and files. Nothing is stubbed.
const db = useTestDatabase();

const PLUGIN = "org.reelvault.test";

afterEach(() => {
	setSystemTime();
});

function bytes(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

async function storedBlobs() {
	return await db.client().select().from(schema.pluginBlobs);
}

/** The single stored row. A test that expects one entry fails here when there is none or several. */
async function onlyStoredBlob() {
	const rows = await storedBlobs();
	const [row] = rows;
	if (rows.length !== 1 || isNullish(row)) throw new Error(`Expected one stored blob, found ${rows.length}`);

	return row;
}

function blobPath(storageKey: string): string {
	return join(serverConfig.paths.pluginBlobs, storageKey);
}

/** Pushes a stored blob into the past so the next read treats it as expired. */
async function expireBlob(key: string): Promise<void> {
	await db
		.client()
		.update(schema.pluginBlobs)
		.set({ expiresAt: new Date(Date.now() - 1_000) })
		.where(eq(schema.pluginBlobs.key, key));
}

/** Stores a blob row with its file, as an earlier put would leave it. */
async function seedStoredBlob(key: string, storageKey: string, size: number, text: string): Promise<void> {
	await mkdir(serverConfig.paths.pluginBlobs, { recursive: true });
	await write(blobPath(storageKey), text);
	await db
		.client()
		.insert(schema.pluginBlobs)
		.values({
			pluginId: PLUGIN,
			key,
			storageKey,
			contentType: "text/plain",
			size,
			expiresAt: new Date(Date.now() + 60_000),
		});
}

/** Fills part of the plugin's quota with a row that has no file, as an earlier write would leave it. */
async function seedQuotaUse(size: number): Promise<void> {
	await db
		.client()
		.insert(schema.pluginBlobs)
		.values({
			pluginId: PLUGIN,
			key: "existing.bin",
			storageKey: "existing-blob",
			contentType: "application/octet-stream",
			size,
			expiresAt: new Date(Date.now() + 60_000),
		});
}

function deferredGate(): { promise: Promise<void>; release: () => void } {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});

	return { promise, release };
}

function trackSettlement<T>(promise: Promise<T>) {
	let settled = false;
	let value: T | undefined;
	const done = promise.then(
		(resolved) => {
			settled = true;
			value = resolved;
		},
		() => {
			settled = true;
		},
	);

	return {
		get settled() {
			return settled;
		},
		get value() {
			return value;
		},
		done,
	};
}

/** Polls until the tracked promise settles; the attempt bound is the test's own, so a regression fails instead of hanging on the gate. */
async function waitForSettlement(tracked: { settled: boolean }): Promise<boolean> {
	for (let attempt = 0; attempt < 5_000 && !tracked.settled; attempt++) await Bun.sleep(1);

	return tracked.settled;
}

describe("pluginBlobsService.put", () => {
	test("stores the bytes and the row, and dates the metadata at the write and at its expiry", async () => {
		setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

		const metadata = await pluginBlobsService.put(PLUGIN, "settings.json", bytes('{"a":1}'), {
			contentType: "application/json",
			expiresInMs: 60_000,
		});

		expect(metadata).toEqual({
			key: "settings.json",
			contentType: "application/json",
			size: 7,
			createdAt: "2026-01-01T00:00:00.000Z",
			expiresAt: "2026-01-01T00:01:00.000Z",
		});
		const row = await onlyStoredBlob();
		expect(row).toMatchObject({ pluginId: PLUGIN, key: "settings.json", contentType: "application/json", size: 7 });
		expect(await file(blobPath(row.storageKey)).text()).toBe('{"a":1}');
	});

	test("rejects a write that would exceed the plugin quota and stores nothing", async () => {
		await seedQuotaUse(serverConfig.plugins.blobs.maxStorageBytes);

		await expect(
			pluginBlobsService.put(PLUGIN, "settings.json", bytes("x"), { contentType: "text/plain", expiresInMs: 60_000 }),
		).rejects.toMatchObject({ category: "validation", code: "plugin.blobs_quota_exceeded" });
		expect((await storedBlobs()).map((row) => row.key)).toEqual(["existing.bin"]);
	});

	test("leaves no blob file behind when a write is rejected for quota", async () => {
		await seedQuotaUse(serverConfig.plugins.blobs.maxStorageBytes);
		await mkdir(serverConfig.paths.pluginBlobs, { recursive: true });
		const filesBefore = await readdir(serverConfig.paths.pluginBlobs);

		await expect(
			pluginBlobsService.put(PLUGIN, "settings.json", bytes("x"), { contentType: "text/plain", expiresInMs: 60_000 }),
		).rejects.toMatchObject({ category: "validation", code: "plugin.blobs_quota_exceeded" });

		expect(await readdir(serverConfig.paths.pluginBlobs)).toEqual(filesBefore);
	});

	test("accepts a write that fills the plugin quota exactly", async () => {
		await seedQuotaUse(serverConfig.plugins.blobs.maxStorageBytes - 1);

		const metadata = await pluginBlobsService.put(PLUGIN, "settings.json", bytes("x"), { contentType: "text/plain", expiresInMs: 60_000 });

		expect(metadata.size).toBe(1);
		expect((await storedBlobs()).map((row) => row.key).toSorted()).toEqual(["existing.bin", "settings.json"]);
	});

	test("rejects a blob that would exceed the manifest combined storage quota", async () => {
		await pluginStorageService.set(PLUGIN, "state", "1234567890");

		await expect(
			pluginBlobsService.put(PLUGIN, "settings.bin", bytes("abcd"), { contentType: "text/plain", expiresInMs: 60_000 }, 15),
		).rejects.toMatchObject({ category: "validation", code: "plugin.storage_quota_exceeded" });
		expect(await storedBlobs()).toEqual([]);
	});

	test("accepts a blob that fills the manifest combined storage quota exactly", async () => {
		await pluginStorageService.set(PLUGIN, "state", "1234567890");

		const metadata = await pluginBlobsService.put(
			PLUGIN,
			"settings.bin",
			bytes("abc"),
			{ contentType: "text/plain", expiresInMs: 60_000 },
			15,
		);

		expect(metadata.size).toBe(3);
	});

	test("replaces an entry under the same key and removes the file it replaced", async () => {
		await pluginBlobsService.put(PLUGIN, "settings.json", bytes("first"), { contentType: "text/plain", expiresInMs: 60_000 });
		const before = await onlyStoredBlob();

		await pluginBlobsService.put(PLUGIN, "settings.json", bytes("fresh"), { contentType: "text/plain", expiresInMs: 60_000 });

		const after = await onlyStoredBlob();
		expect(after).toMatchObject({ key: "settings.json", size: 5 });
		expect(await file(blobPath(before.storageKey)).exists()).toBe(false);
		expect(await file(blobPath(after.storageKey)).text()).toBe("fresh");
	});

	test("replaces an expired entry under the same key and removes the expired file", async () => {
		await pluginBlobsService.put(PLUGIN, "settings.json", bytes("old"), { contentType: "text/plain", expiresInMs: 60_000 });
		const expired = await onlyStoredBlob();
		await expireBlob("settings.json");

		const metadata = await pluginBlobsService.put(PLUGIN, "settings.json", bytes("fresh"), {
			contentType: "text/plain",
			expiresInMs: 60_000,
		});

		expect(metadata.size).toBe(5);
		const after = await onlyStoredBlob();
		expect(after.storageKey).not.toBe(expired.storageKey);
		expect(await file(blobPath(expired.storageKey)).exists()).toBe(false);
	});
});

describe("pluginBlobsService.put — replacement quota", () => {
	test("accepts a replacement that fills the quota exactly only by subtracting the replaced entry", async () => {
		await seedStoredBlob("existing.bin", "quota-other", serverConfig.plugins.blobs.maxStorageBytes - 10, "other");
		await seedStoredBlob("settings.json", "quota-target", 5, "12345");

		const metadata = await pluginBlobsService.put(PLUGIN, "settings.json", bytes("1234567890"), {
			contentType: "text/plain",
			expiresInMs: 60_000,
		});

		expect(metadata.size).toBe(10);
		const rows = await storedBlobs();
		expect(rows.map((row) => row.key).toSorted()).toEqual(["existing.bin", "settings.json"]);
		const target = rows.find((row) => row.key === "settings.json");
		if (isNullish(target)) throw new Error("Expected the replaced settings.json row");
		expect(await file(blobPath(target.storageKey)).text()).toBe("1234567890");
		expect(await file(blobPath("quota-target")).exists()).toBe(false);
	});

	test("rejects a put over an expired entry when its new size alone exceeds the quota", async () => {
		await seedStoredBlob("existing.bin", "expired-quota-other", serverConfig.plugins.blobs.maxStorageBytes - 10, "other");
		await seedStoredBlob("settings.json", "expired-quota-target", 5, "12345");
		await expireBlob("settings.json");

		await expect(
			pluginBlobsService.put(PLUGIN, "settings.json", bytes("12345678901"), { contentType: "text/plain", expiresInMs: 60_000 }),
		).rejects.toMatchObject({ category: "validation", code: "plugin.blobs_quota_exceeded" });

		expect((await storedBlobs()).map((row) => row.key)).toEqual(["existing.bin"]);
		expect(await file(blobPath("expired-quota-other")).text()).toBe("other");
		expect(await file(blobPath("expired-quota-target")).exists()).toBe(false);
	});
});

describe("pluginBlobsService.put — concurrent puts", () => {
	test("keeps the last concurrent put of a key when puts race", async () => {
		const metadata = await Promise.all([
			pluginBlobsService.put(PLUGIN, "race.bin", bytes("one"), { contentType: "text/plain", expiresInMs: 60_000 }),
			pluginBlobsService.put(PLUGIN, "race.bin", bytes("two2"), { contentType: "text/plain", expiresInMs: 60_000 }),
			pluginBlobsService.put(PLUGIN, "race.bin", bytes("three3"), { contentType: "text/plain", expiresInMs: 60_000 }),
		]);

		expect(metadata.map((entry) => entry.size)).toEqual([3, 4, 6]);
		const row = await onlyStoredBlob();
		expect(row.key).toBe("race.bin");
		expect(row.size).toBe(6);
		expect(await file(blobPath(row.storageKey)).text()).toBe("three3");
	});
});

describe("pluginBlobsService.put — combined quota cache", () => {
	test("accepts a blob that fits the combined quota only after the previous blob was deleted", async () => {
		await pluginBlobsService.put(PLUGIN, "settings.bin", bytes("12345678"), { contentType: "text/plain", expiresInMs: 60_000 }, 10);

		await pluginBlobsService.delete(PLUGIN, "settings.bin");
		const metadata = await pluginBlobsService.put(
			PLUGIN,
			"fresh.bin",
			bytes("1234567890"),
			{ contentType: "text/plain", expiresInMs: 60_000 },
			10,
		);

		expect(metadata.size).toBe(10);
	});

	test("accepts a same-size replacement at the exact combined quota", async () => {
		await pluginStorageService.set(PLUGIN, "state", "1234567890");
		await pluginBlobsService.put(PLUGIN, "settings.bin", bytes("abc"), { contentType: "text/plain", expiresInMs: 60_000 }, 15);

		const metadata = await pluginBlobsService.put(
			PLUGIN,
			"settings.bin",
			bytes("xyz"),
			{ contentType: "text/plain", expiresInMs: 60_000 },
			15,
		);

		expect(metadata.size).toBe(3);
		const row = await onlyStoredBlob();
		expect(await file(blobPath(row.storageKey)).text()).toBe("xyz");
	});

	test("stops counting a blob against the combined quota once its expiry passes, without any delete", async () => {
		const startedAt = new Date("2026-01-01T00:00:00.000Z");
		setSystemTime(startedAt);
		await pluginBlobsService.put(PLUGIN, "settings.bin", bytes("12345678"), { contentType: "text/plain", expiresInMs: 60_000 }, 10);

		setSystemTime(new Date(startedAt.getTime() + 61_000));
		await pluginStorageService.set(PLUGIN, "state", "12345678", 10);

		expect(await pluginStorageService.get(PLUGIN, "state")).toBe("12345678");
		expect((await storedBlobs()).map((row) => row.key)).toEqual(["settings.bin"]);
	});
});

describe("pluginBlobsService.get", () => {
	test("returns the stored content and metadata for a live entry", async () => {
		await pluginBlobsService.put(PLUGIN, "settings.json", bytes("live"), { contentType: "text/plain", expiresInMs: 60_000 });

		const blob = await pluginBlobsService.get(PLUGIN, "settings.json");

		expect(blob).toMatchObject({ key: "settings.json", contentType: "text/plain", size: 4 });
		expect(await blob?.content.text()).toBe("live");
	});

	test("returns undefined and deletes an expired entry with its file", async () => {
		await pluginBlobsService.put(PLUGIN, "settings.json", bytes("stale"), { contentType: "text/plain", expiresInMs: 60_000 });
		const row = await onlyStoredBlob();
		await expireBlob("settings.json");

		await expect(pluginBlobsService.get(PLUGIN, "settings.json")).resolves.toBeUndefined();

		expect(await storedBlobs()).toEqual([]);
		expect(await file(blobPath(row.storageKey)).exists()).toBe(false);
	});

	test("returns undefined and drops the row when its file is missing on disk", async () => {
		await pluginBlobsService.put(PLUGIN, "settings.json", bytes("gone"), { contentType: "text/plain", expiresInMs: 60_000 });
		const row = await onlyStoredBlob();
		await file(blobPath(row.storageKey)).delete();

		await expect(pluginBlobsService.get(PLUGIN, "settings.json")).resolves.toBeUndefined();

		expect(await storedBlobs()).toEqual([]);
	});

	test("returns undefined for an unknown key", async () => {
		await expect(pluginBlobsService.get(PLUGIN, "missing.json")).resolves.toBeUndefined();
	});

	test("returns the previous entry while a replacement put is blocked in its transaction", async () => {
		await pluginBlobsService.put(PLUGIN, "settings.json", bytes("old-value"), { contentType: "text/plain", expiresInMs: 60_000 });
		// An open transaction holds the database write lock, so the replacement
		// put below blocks in its transaction while holding the plugin queue.
		const gate = deferredGate();
		const transaction = databaseFactory.transaction(
			async () => {
				await gate.promise;
			},
			{ immediate: true },
		);
		const putPromise = pluginBlobsService.put(PLUGIN, "settings.json", bytes("new-value-longer"), {
			contentType: "text/plain",
			expiresInMs: 60_000,
		});
		const putTrack = trackSettlement(putPromise);
		const getPromise = pluginBlobsService.get(PLUGIN, "settings.json");
		const getTrack = trackSettlement(getPromise);

		let settledBeforeRelease = false;
		let putSettledBeforeRelease = false;
		let duringText: string | undefined;
		try {
			settledBeforeRelease = await waitForSettlement(getTrack);
			putSettledBeforeRelease = putTrack.settled;
			const during = getTrack.value;
			duringText = during ? await during.content.text() : undefined;
		} finally {
			gate.release();
		}
		await transaction;
		await getTrack.done;
		const during = getTrack.value;

		expect(settledBeforeRelease).toBe(true);
		expect(putSettledBeforeRelease).toBe(false);
		expect(during).toMatchObject({ key: "settings.json", contentType: "text/plain", size: 9 });
		expect(duringText).toBe("old-value");
		await expect(putPromise).resolves.toMatchObject({ key: "settings.json", size: 16 });
		await putTrack.done;

		const after = await pluginBlobsService.get(PLUGIN, "settings.json");
		expect(after).toMatchObject({ key: "settings.json", contentType: "text/plain", size: 16 });
		expect(await after?.content.text()).toBe("new-value-longer");
	});

	test("deletes an expired entry only after a blocked put releases the queue", async () => {
		await pluginBlobsService.put(PLUGIN, "expired-gated.txt", bytes("stale"), { contentType: "text/plain", expiresInMs: 60_000 });
		const row = await onlyStoredBlob();
		await expireBlob("expired-gated.txt");
		// Holding the storage quota lock stops the put below inside the plugin
		// queue, while leaving the database free for a cleanup that ignored the queue.
		const gate = deferredGate();
		const holder = withPluginStorageQuota(PLUGIN, async () => {
			await gate.promise;
		});
		const putPromise = pluginBlobsService.put(PLUGIN, "other.txt", bytes("other"), { contentType: "text/plain", expiresInMs: 60_000 });
		const getPromise = pluginBlobsService.get(PLUGIN, "expired-gated.txt");
		const getTrack = trackSettlement(getPromise);

		let settledBeforeRelease = false;
		let keysBeforeRelease: string[] = [];
		try {
			// Give the get its chance to reach cleanup; a locked cleanup cannot settle or delete before the release, however long this takes.
			await Bun.sleep(25);
			settledBeforeRelease = getTrack.settled;
			keysBeforeRelease = (await storedBlobs()).map((entry) => entry.key);
		} finally {
			gate.release();
		}
		await holder;
		await putPromise;

		await expect(getPromise).resolves.toBeUndefined();
		await getTrack.done;
		expect(settledBeforeRelease).toBe(false);
		expect(keysBeforeRelease).toEqual(["expired-gated.txt"]);
		expect((await storedBlobs()).map((entry) => entry.key)).toEqual(["other.txt"]);
		expect(await file(blobPath(row.storageKey)).exists()).toBe(false);
	});
});

describe("pluginBlobsService.delete", () => {
	test("removes the row and the stored file when the entry exists", async () => {
		await pluginBlobsService.put(PLUGIN, "settings.json", bytes("bye"), { contentType: "text/plain", expiresInMs: 60_000 });
		const row = await onlyStoredBlob();

		await pluginBlobsService.delete(PLUGIN, "settings.json");

		expect(await storedBlobs()).toEqual([]);
		expect(await file(blobPath(row.storageKey)).exists()).toBe(false);
	});

	test("is a no-op for an unknown key", async () => {
		await pluginBlobsService.put(PLUGIN, "other.json", bytes("kept"), { contentType: "text/plain", expiresInMs: 60_000 });

		await expect(pluginBlobsService.delete(PLUGIN, "missing.json")).resolves.toBeUndefined();

		expect((await storedBlobs()).map((row) => row.key)).toEqual(["other.json"]);
	});
});

describe("pluginBlobsService.put — validation boundaries", () => {
	test("accepts a blob with the maximum content type length and retention", async () => {
		const contentType = "a".repeat(serverConfig.plugins.blobs.maxContentTypeLength);

		await expect(
			pluginBlobsService.put(PLUGIN, "boundary.bin", bytes("x"), {
				contentType,
				expiresInMs: serverConfig.plugins.blobs.retentionMs,
			}),
		).resolves.toMatchObject({ key: "boundary.bin", contentType });
	});

	test("accepts the minimum retention of one millisecond", async () => {
		await expect(
			pluginBlobsService.put(PLUGIN, "min.bin", bytes("x"), { contentType: "text/plain", expiresInMs: 1 }),
		).resolves.toMatchObject({ key: "min.bin" });
	});
});

describe("pluginBlobsService storageKey confinement", () => {
	test("refuses to read a stored blob whose storageKey escapes the blob directory", async () => {
		await db
			.client()
			.insert(schema.pluginBlobs)
			.values({
				pluginId: PLUGIN,
				key: "escaped.bin",
				storageKey: "../outside-blob",
				contentType: "text/plain",
				size: 1,
				expiresAt: new Date(Date.now() + 60_000),
			});

		await expect(pluginBlobsService.get(PLUGIN, "escaped.bin")).rejects.toMatchObject({
			category: "validation",
			code: "plugin.storage.invalid_key",
		});
	});
});

describe("pluginBlobsService.purgeExpired", () => {
	test("deletes an expired entry and its file", async () => {
		await pluginBlobsService.put(PLUGIN, "stale.json", bytes("stale"), { contentType: "text/plain", expiresInMs: 60_000 });
		const row = await onlyStoredBlob();
		await expireBlob("stale.json");

		await pluginBlobsService.purgeExpired();

		expect(await storedBlobs()).toEqual([]);
		expect(await file(blobPath(row.storageKey)).exists()).toBe(false);
	});

	test("keeps paginating after a full page of expired entries", async () => {
		const originalPageSize = serverConfig.database.queryChunkSize;
		serverConfig.database.queryChunkSize = 2;
		try {
			await db
				.client()
				.insert(schema.pluginBlobs)
				.values(
					Array.from({ length: 3 }, (_, index) => ({
						pluginId: PLUGIN,
						key: `stale-${index}.bin`,
						storageKey: `stale-${index}`,
						contentType: "text/plain",
						size: 1,
						expiresAt: new Date(Date.now() - 1_000),
					})),
				);

			await pluginBlobsService.purgeExpired();

			expect(await storedBlobs()).toEqual([]);
		} finally {
			serverConfig.database.queryChunkSize = originalPageSize;
		}
	});

	test("removes an old blob file with no row and keeps fresh files and files with rows", async () => {
		await seedStoredBlob("kept.bin", "kept-storage-key", 5, "12345");
		await mkdir(serverConfig.paths.pluginBlobs, { recursive: true });
		await write(blobPath("orphaned-old"), "orphan");
		await write(blobPath("orphaned-fresh"), "fresh");
		const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
		await utimes(blobPath("orphaned-old"), twoDaysAgo, twoDaysAgo);
		await utimes(blobPath("kept-storage-key"), twoDaysAgo, twoDaysAgo);

		await pluginBlobsService.purgeExpired();

		expect(await file(blobPath("orphaned-old")).exists()).toBe(false);
		expect(await file(blobPath("orphaned-fresh")).exists()).toBe(true);
		expect(await file(blobPath("kept-storage-key")).exists()).toBe(true);
		expect((await storedBlobs()).map((row) => row.key)).toEqual(["kept.bin"]);
	});
});
