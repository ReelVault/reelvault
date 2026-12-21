import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { rejectPluginHook } from "@reelvault/sdk/plugin";
import { file } from "bun";

import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { mediaArtifactsRepository } from "@/repositories/artifacts/media-artifacts.repository";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { pluginHookBus } from "@/system/extensions/plugin.hooks";
import { PromiseTimeoutError } from "@/utils/async/promise.utils";
import { getStorageHealthPort, registerStorageHealthPort } from "@/utils/storage/storage-health.ports";

import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { mediaArtifactsService } from "./media-artifacts.service";

// Artifacts are written to the migrated test database and to the test artifacts root.
// The only stub is the event bus, so the published events can be read back in order.
const db = useTestDatabase({ queryStats: true });
const stubs: MethodStub[] = [];

beforeEach(async () => {
	// The service is a module singleton: byte totals cached by an earlier test would
	// otherwise leak into this one.
	await mediaArtifactsService.invalidateByteTotals();
});

const hookUnsubscribers: Array<() => void> = [];
const eventUnsubscribers: Array<() => void> = [];

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	// The hook bus is process-wide; a hook left behind would rewrite later artifacts.
	for (const unsubscribe of hookUnsubscribers.splice(0)) unsubscribe();
	// The event bus is process-wide too; a handler left behind would react to later writes.
	for (const unsubscribe of eventUnsubscribers.splice(0)) unsubscribe();
});

function bytes(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

/** A promise the test settles by hand, to hold a write at a known point. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
	let settle!: () => void;
	const promise = new Promise<void>((resolve) => {
		settle = resolve;
	});

	return { promise, resolve: settle };
}

/** Negative-path payloads are intentionally malformed; JSON.parse hands them to write() without fighting the PlaybackArtifactWrite type. */
function malformed(json: string): Parameters<typeof mediaArtifactsService.write>[1] {
	return JSON.parse(json);
}

function seedMediaFile(): Promise<string> {
	return insertMovieMediaFile(db.client(), "/movies/movie.mkv");
}

async function storedArtifacts() {
	return await db.client().select().from(schema.mediaArtifacts);
}

async function onlyArtifact() {
	const [row] = await storedArtifacts();
	if (!row) throw new Error("Expected one stored artifact");

	return row;
}

function storedPath(storageKey: string): string {
	return join(serverConfig.paths.artifacts, storageKey);
}

/** Stores one artifact row and blob directly, bypassing the service (and its byte-total cache). */
async function seedArtifactDirectly(ownerId: string, mediaFileId: string, artifactId: string, content: string): Promise<string> {
	const storageKey = `${mediaFileId}/${artifactId}`;
	await mkdir(dirname(storedPath(storageKey)), { recursive: true });
	await writeFile(storedPath(storageKey), content);
	await db
		.client()
		.insert(schema.mediaArtifacts)
		.values({
			id: artifactId,
			stableKey: `seeded-${artifactId}`,
			mediaFileId,
			pluginId: ownerId,
			kind: "chapters",
			contentType: "text/vtt",
			storageKey,
		});

	return storageKey;
}

/** Writes one stored blob for adoptStored, without a row. */
async function seedStoredBlob(storageKey: string, content: string): Promise<void> {
	await mkdir(dirname(storedPath(storageKey)), { recursive: true });
	await writeFile(storedPath(storageKey), content);
}

describe("mediaArtifactsService.write validation", () => {
	test("rejects a non-object artifact payload", async () => {
		await expect(mediaArtifactsService.write("core", malformed('"nope"'))).rejects.toMatchObject({
			code: "artifact.invalid_request",
		});
	});

	test("rejects a missing mediaFileId", async () => {
		await expect(
			mediaArtifactsService.write("core", {
				mediaFileId: "",
				kind: "chapters",
				contentType: "text/vtt",
				content: bytes("WEBVTT"),
			}),
		).rejects.toMatchObject({ code: "artifact.invalid_request" });
	});

	test("rejects an unsupported kind", async () => {
		await expect(
			mediaArtifactsService.write("core", malformed('{"mediaFileId":"mf-1","kind":"evil","contentType":"text/vtt","content":"V0VCVlRU"}')),
		).rejects.toMatchObject({ code: "artifact.invalid_request" });
	});

	test("rejects a disallowed content type", async () => {
		await expect(
			mediaArtifactsService.write("core", {
				mediaFileId: "mf-1",
				kind: "chapters",
				contentType: "text/html",
				content: bytes("WEBVTT"),
			}),
		).rejects.toMatchObject({ code: "artifact.invalid_content_type" });
	});

	test("rejects content above the per-artifact size limit", async () => {
		const oversized = new Uint8Array(serverConfig.plugins.artifacts.maxSizeBytes + 1);

		await expect(
			mediaArtifactsService.write("core", {
				mediaFileId: "mf-1",
				kind: "chapters",
				contentType: "text/vtt",
				content: oversized,
			}),
		).rejects.toMatchObject({ code: "artifact.too_large" });
	});

	test("rejects a write for a media file that does not exist and stores nothing", async () => {
		await expect(
			mediaArtifactsService.write("core", {
				mediaFileId: "mf-missing",
				kind: "chapters",
				contentType: "text/vtt",
				content: bytes("WEBVTT"),
			}),
		).rejects.toMatchObject({ code: "artifact.not_found" });
		expect(await storedArtifacts()).toEqual([]);
	});
});

describe("mediaArtifactsService.write quota gate", () => {
	test("a gate rejection stops the write before a second row is stored", async () => {
		const mediaFileId = await seedMediaFile();
		await mediaArtifactsService.write("core", {
			mediaFileId,
			kind: "chapters",
			contentType: "text/vtt",
			content: bytes("x".repeat(100)),
		});
		const gateError = new Error("gate rejected");

		await expect(
			mediaArtifactsService.write(
				"core",
				{ mediaFileId, kind: "chapters", contentType: "text/vtt", content: bytes("12345") },
				{
					assertWithinQuota: () => {
						throw gateError;
					},
				},
			),
		).rejects.toBe(gateError);

		expect(await storedArtifacts()).toHaveLength(1);
	});
});

describe("mediaArtifactsService.write happy path", () => {
	test("stores the file and row, returns the public artifact and publishes artifact.created", async () => {
		const mediaFileId = await seedMediaFile();
		const published: Array<{ event: string; payload: unknown }> = [];
		stubs.push(
			stubMethod(pluginEventBus, "publish", (event: string, payload: unknown) => {
				published.push({ event, payload });
			}),
		);

		const result = await mediaArtifactsService.write("org.reelvault.test", {
			mediaFileId,
			kind: "trickplay",
			contentType: "text/vtt",
			content: bytes("WEBVTT\n"),
		});

		const row = await onlyArtifact();
		expect(row).toMatchObject({ id: result.id, mediaFileId, pluginId: "org.reelvault.test", kind: "trickplay" });
		expect(await file(storedPath(row.storageKey)).text()).toBe("WEBVTT\n");
		expect(result).toEqual({
			id: row.id,
			mediaFileId,
			pluginId: "org.reelvault.test",
			kind: "trickplay",
			url: `/v1/media-files/${mediaFileId}/artifacts/${row.id}`,
			contentType: "text/vtt",
			createdAt: row.createdAt.toISOString(),
		});
		expect(published).toEqual([{ event: "artifact.created", payload: { mediaFileId, artifactId: result.id, artifactType: "trickplay" } }]);
	});
});

describe("mediaArtifactsService artifact.created event handlers", () => {
	test("a handler writes another artifact for the same owner after the event", async () => {
		const mediaFileId = await seedMediaFile();
		const ownerId = "org.reelvault.event-write";
		const handled = deferred();
		let reacted = false;
		let secondArtifactId = "";
		let handlerError: unknown;
		eventUnsubscribers.push(
			pluginEventBus.on(ownerId, "artifact.created", async () => {
				if (reacted) return;
				reacted = true;

				try {
					// The detached continuation runs after the first write returned and
					// released the owner's lock; the write below must not be refused
					// as reentrant.
					await new Promise<void>((resolve) => {
						setTimeout(resolve, 25);
					});
					secondArtifactId = (
						await mediaArtifactsService.write(ownerId, {
							mediaFileId,
							kind: "chapters",
							contentType: "text/vtt",
							content: bytes("second"),
						})
					).id;
				} catch (error) {
					handlerError = error;
				} finally {
					handled.resolve();
				}
			}),
		);

		const first = await mediaArtifactsService.write(ownerId, {
			mediaFileId,
			kind: "chapters",
			contentType: "text/vtt",
			content: bytes("first"),
		});
		await handled.promise;

		expect(handlerError).toBeUndefined();
		const rows = await storedArtifacts();
		expect(rows.map((row) => row.id).toSorted()).toEqual([first.id, secondArtifactId].toSorted());
		const secondRow = rows.find((row) => row.id === secondArtifactId);
		if (!secondRow) throw new Error("Expected the handler's artifact row");
		expect(await file(storedPath(secondRow.storageKey)).text()).toBe("second");
	});

	test("a handler invalidates every owner's byte totals after the event", async () => {
		const mediaFileId = await seedMediaFile();
		const ownerId = "org.reelvault.event-invalidate";
		const handled = deferred();
		let reacted = false;
		let invalidated = false;
		let handlerError: unknown;
		eventUnsubscribers.push(
			pluginEventBus.on(ownerId, "artifact.created", async () => {
				if (reacted) return;
				reacted = true;

				try {
					await new Promise<void>((resolve) => {
						setTimeout(resolve, 25);
					});
					await mediaArtifactsService.invalidateByteTotals();
					invalidated = true;
				} catch (error) {
					handlerError = error;
				} finally {
					handled.resolve();
				}
			}),
		);

		await mediaArtifactsService.write(ownerId, {
			mediaFileId,
			kind: "chapters",
			contentType: "text/vtt",
			content: bytes("0123456789"),
		});
		await handled.promise;
		const row = await onlyArtifact();
		await rm(storedPath(row.storageKey), { force: true });

		expect(handlerError).toBeUndefined();
		expect(invalidated).toBe(true);
		// The invalidation dropped the cached total, so the read recomputes from
		// the missing file and reports 0 instead of the cached 10.
		expect(await mediaArtifactsService.getStoredBytes(ownerId)).toBe(0);
	});
});

describe("mediaArtifactsService.write beforeArtifactCreate hook", () => {
	test("stores the kind and content type a plugin hook normalized", async () => {
		const mediaFileId = await seedMediaFile();
		hookUnsubscribers.push(
			pluginHookBus.register("org.example.normalizer", "beforeArtifactCreate", ({ candidate }) => ({
				...candidate,
				kind: "preview",
				contentType: "image/webp",
			})),
		);

		await mediaArtifactsService.write("core", { mediaFileId, kind: "trickplay", contentType: "image/png", content: bytes("image") });

		expect(await onlyArtifact()).toMatchObject({ mediaFileId, kind: "preview", contentType: "image/webp" });
	});

	test("refuses a hook that turns the content type into one the store does not serve", async () => {
		const mediaFileId = await seedMediaFile();
		hookUnsubscribers.push(
			pluginHookBus.register("org.example.html", "beforeArtifactCreate", ({ candidate }) => ({ ...candidate, contentType: "text/html" })),
		);

		await expect(
			mediaArtifactsService.write("core", { mediaFileId, kind: "trickplay", contentType: "text/vtt", content: bytes("WEBVTT\n") }),
		).rejects.toMatchObject({ category: "validation", code: "artifact.invalid_content_type" });
		expect(await storedArtifacts()).toEqual([]);
	});

	test("stores the artifact unchanged when a hook keeps the candidate", async () => {
		const mediaFileId = await seedMediaFile();
		hookUnsubscribers.push(pluginHookBus.register("org.example.keeper", "beforeArtifactCreate", () => undefined));

		await mediaArtifactsService.write("core", { mediaFileId, kind: "trickplay", contentType: "image/webp", content: bytes("webp-bytes") });

		const row = await onlyArtifact();
		expect(row.mediaFileId).toBe(mediaFileId);
		expect(row.pluginId).toBe("core");
		expect(row.kind).toBe("trickplay");
		expect(row.contentType).toBe("image/webp");
		expect(await file(storedPath(row.storageKey)).text()).toBe("webp-bytes");
	});

	test("stores the artifact unchanged when a hook returns the candidate as-is", async () => {
		const mediaFileId = await seedMediaFile();
		hookUnsubscribers.push(pluginHookBus.register("org.example.echo", "beforeArtifactCreate", ({ candidate }) => candidate));

		await mediaArtifactsService.write("core", { mediaFileId, kind: "chapters", contentType: "text/vtt", content: bytes("WEBVTT\n") });

		const row = await onlyArtifact();
		expect(row.mediaFileId).toBe(mediaFileId);
		expect(row.pluginId).toBe("core");
		expect(row.kind).toBe("chapters");
		expect(row.contentType).toBe("text/vtt");
		expect(await file(storedPath(row.storageKey)).text()).toBe("WEBVTT\n");
	});

	test("stores nothing when a hook rejects the artifact", async () => {
		const mediaFileId = await seedMediaFile();
		hookUnsubscribers.push(
			pluginHookBus.register("org.example.rejecter", "beforeArtifactCreate", () => rejectPluginHook("artifacts are closed")),
		);

		await expect(
			mediaArtifactsService.write("core", { mediaFileId, kind: "chapters", contentType: "text/vtt", content: bytes("WEBVTT\n") }),
		).rejects.toMatchObject({ category: "forbidden", code: "plugin.hook_rejected" });
		expect(await storedArtifacts()).toEqual([]);
	});
});

describe("mediaArtifactsService.write checks before hooks", () => {
	// The hook-not-run assertions are the invariant itself: a rejected write must
	// not trigger plugin hook side effects, so the title names the call.
	test("does not run beforeArtifactCreate hooks for a write the quota gate rejects", async () => {
		const mediaFileId = await seedMediaFile();
		let hookCalls = 0;
		hookUnsubscribers.push(
			pluginHookBus.register("org.example.counting", "beforeArtifactCreate", () => {
				hookCalls++;

				return undefined;
			}),
		);
		const gateError = new Error("quota exhausted");

		await expect(
			mediaArtifactsService.write(
				"core",
				{ mediaFileId, kind: "chapters", contentType: "text/vtt", content: bytes("WEBVTT\n") },
				{
					assertWithinQuota: () => {
						throw gateError;
					},
				},
			),
		).rejects.toBe(gateError);
		expect(hookCalls).toBe(0);
		expect(await storedArtifacts()).toEqual([]);
	});

	test("does not run beforeArtifactCreate hooks for a write whose media file does not exist", async () => {
		let hookCalls = 0;
		hookUnsubscribers.push(
			pluginHookBus.register("org.example.counting", "beforeArtifactCreate", () => {
				hookCalls++;

				return undefined;
			}),
		);

		await expect(
			mediaArtifactsService.write("core", {
				mediaFileId: "mf-missing",
				kind: "chapters",
				contentType: "text/vtt",
				content: bytes("WEBVTT\n"),
			}),
		).rejects.toMatchObject({ category: "not_found", code: "artifact.not_found" });
		expect(hookCalls).toBe(0);
		expect(await storedArtifacts()).toEqual([]);
	});
});

describe("mediaArtifactsService.write beforeArtifactCreate hook reentrancy", () => {
	test("a hook that deletes its own owner's artifacts fails fast and the write still stores its artifact", async () => {
		const mediaFileId = await seedMediaFile();
		const ownerId = "org.reelvault.hook-delete";
		const existing = await mediaArtifactsService.write(ownerId, {
			mediaFileId,
			kind: "chapters",
			contentType: "text/vtt",
			content: bytes("0123456789"),
		});
		let hookError: unknown;
		hookUnsubscribers.push(
			pluginHookBus.register(ownerId, "beforeArtifactCreate", async () => {
				try {
					await mediaArtifactsService.deleteByMediaFileIdAndKind(mediaFileId, "chapters", ownerId);
				} catch (error) {
					hookError = error;
				}

				return undefined;
			}),
		);

		const written = await mediaArtifactsService.write(ownerId, {
			mediaFileId,
			kind: "chapters",
			contentType: "text/vtt",
			content: bytes("12345"),
		});

		expect(hookError).toMatchObject({ category: "conflict", code: "artifact.reentrant_call" });
		expect((await storedArtifacts()).map((row) => row.id).toSorted()).toEqual([existing.id, written.id].toSorted());
	});

	test("a hook that writes its own owner's artifacts fails fast and only the outer artifact is stored", async () => {
		const mediaFileId = await seedMediaFile();
		const ownerId = "org.reelvault.hook-write";
		let hookError: unknown;
		hookUnsubscribers.push(
			pluginHookBus.register(ownerId, "beforeArtifactCreate", async () => {
				try {
					await mediaArtifactsService.write(ownerId, {
						mediaFileId,
						kind: "chapters",
						contentType: "text/vtt",
						content: bytes("inner"),
					});
				} catch (error) {
					hookError = error;
				}

				return undefined;
			}),
		);

		const written = await mediaArtifactsService.write(ownerId, {
			mediaFileId,
			kind: "chapters",
			contentType: "text/vtt",
			content: bytes("outer"),
		});

		expect(hookError).toMatchObject({ category: "conflict", code: "artifact.reentrant_call" });
		expect((await storedArtifacts()).map((row) => row.id)).toEqual([written.id]);
	});

	test("refuses a hook that moves the artifact to another media file and stores nothing", async () => {
		const mediaFileId = await seedMediaFile();
		hookUnsubscribers.push(
			pluginHookBus.register("org.example.mover", "beforeArtifactCreate", ({ candidate }) => ({ ...candidate, mediaFileId: "other-file" })),
		);

		await expect(
			mediaArtifactsService.write("core", { mediaFileId, kind: "trickplay", contentType: "image/webp", content: bytes("webp") }),
		).rejects.toMatchObject({ category: "validation", code: "plugin.artifact_candidate_invalid" });
		expect(await storedArtifacts()).toEqual([]);
	});
});

describe("mediaArtifactsService byte totals", () => {
	test("a delete makes the next quota check count only the bytes that are still stored", async () => {
		const mediaFileId = await seedMediaFile();
		const ownerId = "org.reelvault.quota-cache";
		const seenTotals: number[] = [];
		const write = () =>
			mediaArtifactsService.write(
				ownerId,
				{ mediaFileId, kind: "trickplay", contentType: "image/webp", content: bytes("0123456789") },
				{
					assertWithinQuota: (_owner, bytesAfterWrite) => {
						seenTotals.push(bytesAfterWrite);
					},
				},
			);

		await write();
		await write();
		// Each write evaluates the gate twice with the same total: the advisory
		// pre-check before the hooks and the authoritative check under the lock.
		expect(seenTotals).toEqual([10, 10, 20, 20]);

		await mediaArtifactsService.deleteByMediaFileIdAndKind(mediaFileId, "trickplay", ownerId);
		await write();

		// Two 10-byte artifacts were removed, so only the new one counts. A stale cached total would report 30.
		expect(seenTotals).toEqual([10, 10, 20, 20, 10, 10]);
	});

	test("a deletion running while a write is in flight leaves only the bytes still stored in the owner's total", async () => {
		const mediaFileId = await seedMediaFile();
		const ownerId = "org.reelvault.quota-race";
		const existing = await mediaArtifactsService.write(ownerId, {
			mediaFileId,
			kind: "chapters",
			contentType: "text/vtt",
			content: bytes("0123456789"),
		});
		const gateEntered = deferred();
		const gate = deferred();
		const writePromise = mediaArtifactsService.write(
			ownerId,
			{ mediaFileId, kind: "chapters", contentType: "text/vtt", content: bytes("12345") },
			{
				assertWithinQuota: async () => {
					gateEntered.resolve();
					await gate.promise;
				},
			},
		);
		await gateEntered.promise;

		const deletePromise = mediaArtifactsService.deleteByIds(mediaFileId, [existing.id]);
		// Give an unlocked deletion time to run its course; a locked one simply waits, so the pause is inert there.
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 25);
		});
		gate.resolve();
		const written = await writePromise;

		expect(await deletePromise).toBe(1);
		expect((await storedArtifacts()).map((row) => row.id)).toEqual([written.id]);
		expect(await mediaArtifactsService.getStoredBytes(ownerId)).toBe(5);
	});
});

describe("mediaArtifactsService external invalidation race", () => {
	test("an external invalidation landing while a write is in flight leaves only the bytes still stored in the owner's total", async () => {
		const mediaFileId = await seedMediaFile();
		const ownerId = "org.reelvault.external-invalidate-race";
		const existing = await mediaArtifactsService.write(ownerId, {
			mediaFileId,
			kind: "chapters",
			contentType: "text/vtt",
			content: bytes("0123456789"),
		});
		const existingRow = await onlyArtifact();
		const gateEntered = deferred();
		const gate = deferred();
		const writePromise = mediaArtifactsService.write(
			ownerId,
			{ mediaFileId, kind: "chapters", contentType: "text/vtt", content: bytes("12345") },
			{
				assertWithinQuota: async () => {
					gateEntered.resolve();
					await gate.promise;
				},
			},
		);
		await gateEntered.promise;

		// An outside cleanup removes the existing artifact's file and row directly,
		// then invalidates under the owner's lock, queued behind the gated write.
		await mediaArtifactsService.removeStorageFile(existingRow.storageKey);
		await mediaArtifactsRepository.delete({ ids: [existing.id] });
		const invalidation = mediaArtifactsService.invalidateByteTotals([ownerId]);
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 25);
		});
		gate.resolve();
		const written = await writePromise;
		await invalidation;

		expect((await storedArtifacts()).map((row) => row.id)).toEqual([written.id]);
		expect(await mediaArtifactsService.getStoredBytes(ownerId)).toBe(5);
	});
});

describe("mediaArtifactsService byte totals cache hits", () => {
	test("serves the cached byte total after the stored file is removed outside the service", async () => {
		const mediaFileId = await seedMediaFile();
		const ownerId = "org.reelvault.peek-hit";
		await mediaArtifactsService.write(ownerId, {
			mediaFileId,
			kind: "chapters",
			contentType: "text/vtt",
			content: bytes("0123456789"),
		});
		const row = await onlyArtifact();
		await rm(storedPath(row.storageKey), { force: true });

		// A recomputation would stat the missing file and report 0; the cached total is 10.
		expect(await mediaArtifactsService.getStoredBytes(ownerId)).toBe(10);
	});

	test("serves a cached zero byte total after an artifact is stored outside the service", async () => {
		const mediaFileId = await seedMediaFile();
		const ownerId = "org.reelvault.peek-zero";
		expect(await mediaArtifactsService.getStoredBytes(ownerId)).toBe(0);

		await seedArtifactDirectly(ownerId, mediaFileId, "peek-zero-artifact", "0123456789");

		// The cached 0 is a hit: a recomputation would find the seeded 10 bytes.
		expect(await mediaArtifactsService.getStoredBytes(ownerId)).toBe(0);
	});

	test("concurrent cold checks return the computed byte total and serve it from cache afterwards", async () => {
		const mediaFileId = await seedMediaFile();
		const ownerId = "org.reelvault.peek-miss";
		const storageKey = await seedArtifactDirectly(ownerId, mediaFileId, "peek-miss-artifact", "0123456789");

		expect(
			await Promise.all([
				mediaArtifactsService.getStoredBytes(ownerId),
				mediaArtifactsService.getStoredBytes(ownerId),
				mediaArtifactsService.getStoredBytes(ownerId),
			]),
		).toEqual([10, 10, 10]);

		await rm(storedPath(storageKey), { force: true });
		expect(await mediaArtifactsService.getStoredBytes(ownerId)).toBe(10);
	});
});

describe("mediaArtifactsService.adoptStored byte totals", () => {
	test("re-adopting the same stored artifact leaves the owner's byte total at the stored bytes", async () => {
		const mediaFileId = await seedMediaFile();
		const ownerId = "org.reelvault.adopt-retry";
		const storageKey = `${mediaFileId}/adopt-retry-1`;
		await seedStoredBlob(storageKey, "0123456789");
		const spec = { id: "adopt-retry-1", mediaFileId, kind: "chapters" as const, contentType: "text/vtt", storageKey };

		const first = await mediaArtifactsService.adoptStored(ownerId, [spec]);
		const second = await mediaArtifactsService.adoptStored(ownerId, [spec]);

		expect(first.map((artifact) => artifact.id)).toEqual(["adopt-retry-1"]);
		expect(second).toEqual([]);
		expect(await mediaArtifactsService.getStoredBytes(ownerId)).toBe(10);

		const seenTotals: number[] = [];
		await mediaArtifactsService.write(
			ownerId,
			{ mediaFileId, kind: "chapters", contentType: "text/vtt", content: bytes("0123456789") },
			{
				assertWithinQuota: (_owner, bytesAfterWrite) => {
					seenTotals.push(bytesAfterWrite);
				},
			},
		);

		// The re-adopted 10 bytes are still counted once, so the write reports 20, not 30
		// (twice: the advisory pre-check and the authoritative check under the lock).
		expect(seenTotals).toEqual([20, 20]);
		expect(await mediaArtifactsService.getStoredBytes(ownerId)).toBe(20);
	});

	test("a partly re-adopted batch counts only the artifacts that were newly stored", async () => {
		const mediaFileId = await seedMediaFile();
		const ownerId = "org.reelvault.adopt-partial";
		const firstSpec = {
			id: "adopt-partial-1",
			mediaFileId,
			kind: "chapters" as const,
			contentType: "text/vtt",
			storageKey: `${mediaFileId}/adopt-partial-1`,
		};
		const secondSpec = {
			id: "adopt-partial-2",
			mediaFileId,
			kind: "chapters" as const,
			contentType: "text/vtt",
			storageKey: `${mediaFileId}/adopt-partial-2`,
		};
		await seedStoredBlob(firstSpec.storageKey, "0123456789");
		await seedStoredBlob(secondSpec.storageKey, "0123456789");

		await mediaArtifactsService.adoptStored(ownerId, [firstSpec]);
		const second = await mediaArtifactsService.adoptStored(ownerId, [firstSpec, secondSpec]);

		expect(second.map((artifact) => artifact.id)).toEqual(["adopt-partial-2"]);
		expect((await storedArtifacts()).length).toBe(2);
		expect(await mediaArtifactsService.getStoredBytes(ownerId)).toBe(20);
	});
});

describe("mediaArtifactsService.adoptStored allowed roots", () => {
	test("refuses a blob that resolves outside the caller's roots and stores no row", async () => {
		const mediaFileId = await seedMediaFile();
		const outsideDirectory = await mkdtemp(join(tmpdir(), "rv-artifact-outside-"));
		try {
			await writeFile(join(outsideDirectory, "sprite.webp"), "outside");
			const storageKey = `trickplay/sidecar/${Buffer.from(outsideDirectory).toString("base64url")}/sprite.webp`;

			await expect(
				mediaArtifactsService.adoptStored(
					"core",
					[{ id: "sprite-1", mediaFileId, kind: "trickplay", contentType: "image/webp", storageKey }],
					{ allowedRoots: [serverConfig.paths.artifacts] },
				),
			).rejects.toMatchObject({ category: "internal", code: "artifact.invalid_storage_key" });
			expect(await storedArtifacts()).toEqual([]);
		} finally {
			await rm(outsideDirectory, { recursive: true, force: true });
		}
	});
});

describe("mediaArtifactsService.list", () => {
	test("maps stored rows to public artifact urls", async () => {
		const mediaFileId = await seedMediaFile();
		const written = await mediaArtifactsService.write("org.reelvault.test", {
			mediaFileId,
			kind: "chapters",
			contentType: "application/json",
			content: bytes("{}"),
		});

		const row = await onlyArtifact();
		expect(await mediaArtifactsService.list(mediaFileId)).toEqual([
			{
				id: written.id,
				mediaFileId,
				pluginId: "org.reelvault.test",
				kind: "chapters",
				contentType: "application/json",
				url: `/v1/media-files/${mediaFileId}/artifacts/${written.id}`,
				createdAt: row.createdAt.toISOString(),
			},
		]);
	});
});

describe("mediaArtifactsService.removeStorageFiles", () => {
	test("deletes the file behind each storage key and leaves the rows alone", async () => {
		const mediaFileId = await seedMediaFile();
		await mediaArtifactsService.write("core", { mediaFileId, kind: "chapters", contentType: "text/vtt", content: bytes("a") });
		await mediaArtifactsService.write("core", { mediaFileId, kind: "chapters", contentType: "text/vtt", content: bytes("b") });
		const rows = await storedArtifacts();

		await mediaArtifactsService.removeStorageFiles(rows.map((row) => row.storageKey));

		for (const row of rows) expect(await file(storedPath(row.storageKey)).exists()).toBe(false);
		expect(await storedArtifacts()).toHaveLength(2);
	});
});

describe("mediaArtifactsService.removeStorageFile", () => {
	test("reports a stored file as removed once it is deleted", async () => {
		const mediaFileId = await seedMediaFile();
		await mediaArtifactsService.write("core", { mediaFileId, kind: "chapters", contentType: "text/vtt", content: bytes("a") });
		const row = await onlyArtifact();

		expect(await mediaArtifactsService.removeStorageFile(row.storageKey)).toBeTrue();
		expect(await file(storedPath(row.storageKey)).exists()).toBeFalse();
	});

	test("reports an already-missing stored file as removed", async () => {
		const mediaFileId = await seedMediaFile();
		const storageKey = await seedArtifactDirectly("core", mediaFileId, "gone-artifact", "0123456789");
		await rm(storedPath(storageKey), { force: true });

		expect(await mediaArtifactsService.removeStorageFile(storageKey)).toBeTrue();
	});

	test("reports a stored file whose unlink refuses as kept", async () => {
		const mediaFileId = await seedMediaFile();
		const storageKey = `${mediaFileId}/blocked-artifact`;
		await mkdir(storedPath(storageKey), { recursive: true });

		expect(await mediaArtifactsService.removeStorageFile(storageKey)).toBeFalse();
		expect((await stat(storedPath(storageKey))).isDirectory()).toBeTrue();
	});
});

describe("mediaArtifactsService bulk cleanup", () => {
	test("deleteByMediaFileIdAndKind removes only the owner's artifacts of that kind, rows and files", async () => {
		const mediaFileId = await seedMediaFile();
		const owner = "org.reelvault.test";
		await mediaArtifactsService.write(owner, { mediaFileId, kind: "chapters", contentType: "text/vtt", content: bytes("a") });
		await mediaArtifactsService.write(owner, { mediaFileId, kind: "chapters", contentType: "text/vtt", content: bytes("b") });
		await mediaArtifactsService.write(owner, { mediaFileId, kind: "trickplay", contentType: "image/webp", content: bytes("c") });
		await mediaArtifactsService.write("core", { mediaFileId, kind: "chapters", contentType: "text/vtt", content: bytes("d") });
		const chaptersOfOwner = (await storedArtifacts()).filter((row) => row.pluginId === owner && row.kind === "chapters");

		expect(await mediaArtifactsService.deleteByMediaFileIdAndKind(mediaFileId, "chapters", owner)).toBe(2);

		const remaining = await storedArtifacts();
		expect(remaining.map((row) => `${row.pluginId}:${row.kind}`).toSorted()).toEqual(["core:chapters", "org.reelvault.test:trickplay"]);
		for (const row of chaptersOfOwner) expect(await file(storedPath(row.storageKey)).exists()).toBe(false);
	});

	test("removeForOwner removes every artifact of that owner, rows and files, and keeps other owners' artifacts", async () => {
		const mediaFileId = await seedMediaFile();
		await mediaArtifactsService.write("core", { mediaFileId, kind: "chapters", contentType: "text/vtt", content: bytes("a") });
		await mediaArtifactsService.write("core", { mediaFileId, kind: "trickplay", contentType: "image/webp", content: bytes("b") });
		await mediaArtifactsService.write("org.reelvault.test", {
			mediaFileId,
			kind: "chapters",
			contentType: "text/vtt",
			content: bytes("c"),
		});
		const coreRows = (await storedArtifacts()).filter((row) => row.pluginId === "core");

		expect(await mediaArtifactsService.removeForOwner("core")).toBe(2);

		const remaining = await storedArtifacts();
		expect(remaining.map((row) => row.pluginId)).toEqual(["org.reelvault.test"]);
		for (const row of coreRows) expect(await file(storedPath(row.storageKey)).exists()).toBe(false);
	});
});

describe("mediaArtifactsService failed deletion caches", () => {
	test("a deletion that fails after its rows are gone drops the cached byte total and kind counts", async () => {
		const mediaFileId = await seedMediaFile();
		const ownerId = "org.reelvault.delete-failure-cache";
		await mediaArtifactsService.write(ownerId, { mediaFileId, kind: "chapters", contentType: "text/vtt", content: bytes("0123456789") });
		await mediaArtifactsService.write(ownerId, { mediaFileId, kind: "chapters", contentType: "text/vtt", content: bytes("0123456789") });
		expect(await mediaArtifactsService.countByOwnerAndKind()).toEqual([{ pluginId: ownerId, kind: "chapters", count: 2 }]);

		const removeError = new Error("storage removal failed");
		stubs.push(stubMethod(mediaArtifactsService, "removeStorageFiles", () => Promise.reject(removeError)));

		await expect(mediaArtifactsService.deleteByMediaFileIdAndKind(mediaFileId, "chapters", ownerId)).rejects.toBe(removeError);

		expect(await storedArtifacts()).toEqual([]);
		expect(await mediaArtifactsService.getStoredBytes(ownerId)).toBe(0);
		expect(await mediaArtifactsService.countByOwnerAndKind()).toEqual([]);
	});
});

describe("mediaArtifactsService.findFile bounded probe", () => {
	test("returns the stored file for a present artifact", async () => {
		const mediaFileId = await seedMediaFile();
		const written = await mediaArtifactsService.write("core", {
			mediaFileId,
			kind: "chapters",
			contentType: "text/vtt",
			content: bytes("WEBVTT\n"),
		});

		const found = await mediaArtifactsService.findFile(mediaFileId, written.id);
		if (!found) throw new Error("Expected the stored artifact file");

		expect(found.artifact.id).toBe(written.id);
		expect(found.artifact.url).toBe(`/v1/media-files/${mediaFileId}/artifacts/${written.id}`);
		expect(await found.file.text()).toBe("WEBVTT\n");
	});

	test("answers null when the artifact file is absent from storage", async () => {
		const mediaFileId = await seedMediaFile();
		const written = await mediaArtifactsService.write("core", {
			mediaFileId,
			kind: "chapters",
			contentType: "text/vtt",
			content: bytes("WEBVTT\n"),
		});
		const row = await onlyArtifact();
		await rm(storedPath(row.storageKey), { force: true });

		expect(await mediaArtifactsService.findFile(mediaFileId, written.id)).toBeNull();
		expect(await mediaArtifactsService.findFile(mediaFileId, "artifact-missing")).toBeNull();
	});

	test("raises storage.unavailable for a present artifact under a degraded root", async () => {
		const mediaFileId = await seedMediaFile();
		const written = await mediaArtifactsService.write("core", {
			mediaFileId,
			kind: "chapters",
			contentType: "text/vtt",
			content: bytes("WEBVTT\n"),
		});
		const previousPort = getStorageHealthPort();
		registerStorageHealthPort({
			getRootForPath: () => serverConfig.paths.artifacts,
			isRootDegraded: () => true,
			recordFailure: () => undefined,
			recordSuccess: () => undefined,
		});

		try {
			await expect(mediaArtifactsService.findFile(mediaFileId, written.id)).rejects.toMatchObject({
				category: "internal",
				code: "storage.unavailable",
			});
		} finally {
			registerStorageHealthPort(previousPort);
		}
	});

	test("serves a present artifact without a separate existence probe", async () => {
		const mediaFileId = await seedMediaFile();
		const written = await mediaArtifactsService.write("core", {
			mediaFileId,
			kind: "chapters",
			contentType: "text/vtt",
			content: bytes("WEBVTT\n"),
		});
		const row = await onlyArtifact();
		const filePrototype: ReturnType<typeof Bun.file> = Object.getPrototypeOf(Bun.file(storedPath(row.storageKey)));
		const existsSpy = spyOn(filePrototype, "exists");

		try {
			const found = await mediaArtifactsService.findFile(mediaFileId, written.id);
			expect(found?.artifact.id).toBe(written.id);
			expect(await found?.file.text()).toBe("WEBVTT\n");
			// The bounded stat answers the not-found case too; an existence probe would stat the file a second time.
			expect(existsSpy).not.toHaveBeenCalled();
		} finally {
			existsSpy.mockRestore();
		}
	});

	test("answers null when the stat probe times out", async () => {
		const mediaFileId = await seedMediaFile();
		const written = await mediaArtifactsService.write("core", {
			mediaFileId,
			kind: "chapters",
			contentType: "text/vtt",
			content: bytes("WEBVTT\n"),
		});
		const row = await onlyArtifact();
		const filePrototype: ReturnType<typeof Bun.file> = Object.getPrototypeOf(Bun.file(storedPath(row.storageKey)));
		const statSpy = spyOn(filePrototype, "stat");
		statSpy.mockImplementation(() => Promise.reject(new PromiseTimeoutError("stat timed out")));

		try {
			expect(await mediaArtifactsService.findFile(mediaFileId, written.id)).toBeNull();
		} finally {
			statSpy.mockRestore();
		}
	});
});

describe("mediaArtifactsService.findFile non-file path", () => {
	test("answers null when the artifact path is a directory", async () => {
		const mediaFileId = await seedMediaFile();
		const artifactId = "directory-artifact";
		const storageKey = `${mediaFileId}/${artifactId}`;
		await mkdir(storedPath(storageKey), { recursive: true });
		await db
			.client()
			.insert(schema.mediaArtifacts)
			.values({
				id: artifactId,
				stableKey: `seeded-${artifactId}`,
				mediaFileId,
				pluginId: "core",
				kind: "chapters",
				contentType: "text/vtt",
				storageKey,
			});

		expect(await mediaArtifactsService.findFile(mediaFileId, artifactId)).toBeNull();
	});
});

describe("mediaArtifactsService.findFile confinement", () => {
	test("answers null when a stored blob links outside the artifacts root", async () => {
		const mediaFileId = await seedMediaFile();
		const artifactId = "linked-artifact";
		const storageKey = `${mediaFileId}/${artifactId}`;
		const secret = join(tmpdir(), `reelvault-artifact-secret-${process.pid}.txt`);
		await writeFile(secret, "secret");
		await mkdir(dirname(storedPath(storageKey)), { recursive: true });
		try {
			await symlink(secret, storedPath(storageKey));
		} catch {
			await rm(secret, { force: true });
			return;
		}
		await db
			.client()
			.insert(schema.mediaArtifacts)
			.values({
				id: artifactId,
				stableKey: `seeded-${artifactId}`,
				mediaFileId,
				pluginId: "core",
				kind: "chapters",
				contentType: "text/vtt",
				storageKey,
			});

		try {
			expect(await mediaArtifactsService.findFile(mediaFileId, artifactId)).toBeNull();
		} finally {
			await rm(secret, { force: true });
		}
	});

	test("serves a symlinked artifact through its resolved path", async () => {
		const mediaFileId = await seedMediaFile();
		const artifactId = "inside-link-artifact";
		const storageKey = `${mediaFileId}/${artifactId}`;
		const targetPath = join(dirname(storedPath(storageKey)), "target.webp");
		await mkdir(dirname(storedPath(storageKey)), { recursive: true });
		await writeFile(targetPath, "WEBVTT\n");
		try {
			await symlink(targetPath, storedPath(storageKey));
		} catch {
			await rm(targetPath, { force: true });
			return;
		}
		await db
			.client()
			.insert(schema.mediaArtifacts)
			.values({
				id: artifactId,
				stableKey: `seeded-${artifactId}`,
				mediaFileId,
				pluginId: "core",
				kind: "chapters",
				contentType: "text/vtt",
				storageKey,
			});

		try {
			const found = await mediaArtifactsService.findFile(mediaFileId, artifactId);
			if (!found) throw new Error("Expected the symlinked artifact to be served");
			expect(found.artifact.id).toBe(artifactId);
			expect(await found.file.text()).toBe("WEBVTT\n");
		} finally {
			await rm(targetPath, { force: true });
		}
	});

	test("answers null when a sidecar storage key names a directory outside the libraries", async () => {
		const mediaFileId = await seedMediaFile();
		const directory = await mkdtemp(join(tmpdir(), "reelvault-sidecar-outside-"));
		const artifactId = "outside-sidecar";
		const storageKey = `trickplay/sidecar/${Buffer.from(directory).toString("base64url")}/${artifactId}`;
		await writeFile(join(directory, artifactId), "WEBVTT\n");
		await db
			.client()
			.insert(schema.mediaArtifacts)
			.values({
				id: artifactId,
				stableKey: `seeded-${artifactId}`,
				mediaFileId,
				pluginId: "core",
				kind: "trickplay",
				contentType: "text/vtt",
				storageKey,
			});

		try {
			expect(await mediaArtifactsService.findFile(mediaFileId, artifactId)).toBeNull();
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
});

describe("mediaArtifactsService.findFile row cache", () => {
	async function writeChapters(mediaFileId: string) {
		return await mediaArtifactsService.write("core", {
			mediaFileId,
			kind: "chapters",
			contentType: "text/vtt",
			content: bytes("WEBVTT\n"),
		});
	}

	test("a repeated artifact GET executes no second row read", async () => {
		const mediaFileId = await seedMediaFile();
		const written = await writeChapters(mediaFileId);

		db.resetStatements();
		await mediaArtifactsService.findFile(mediaFileId, written.id);
		const firstReads = db.statements();
		db.resetStatements();
		await mediaArtifactsService.findFile(mediaFileId, written.id);
		const secondReads = db.statements();

		expect(firstReads).toBe(1);
		expect(secondReads).toBe(0);
	});

	test("a deleted artifact is not served from its cached row", async () => {
		const mediaFileId = await seedMediaFile();
		const written = await writeChapters(mediaFileId);
		expect((await mediaArtifactsService.findFile(mediaFileId, written.id))?.artifact.id).toBe(written.id);
		// The rows are deleted but the blob cleanup fails, so only a stale row cache could still serve it.
		stubs.push(stubMethod(mediaArtifactsService, "removeStorageFiles", async () => undefined));

		await mediaArtifactsService.deleteByMediaFileIdAndKind(mediaFileId, "chapters", "core");

		expect(await mediaArtifactsService.findFile(mediaFileId, written.id)).toBeNull();
	});

	test("a row removed by an external cleanup is not served after its invalidation", async () => {
		const mediaFileId = await seedMediaFile();
		const written = await writeChapters(mediaFileId);
		expect((await mediaArtifactsService.findFile(mediaFileId, written.id))?.artifact.id).toBe(written.id);
		// The scanner removes rows itself, then drops the service's caches.
		await mediaArtifactsRepository.delete({ ids: [written.id] });
		await mediaArtifactsService.invalidateByteTotals();

		expect(await mediaArtifactsService.findFile(mediaFileId, written.id)).toBeNull();
	});

	test("a regenerated artifact under the same id serves the new row", async () => {
		const mediaFileId = await seedMediaFile();
		const storage = { artifactId: "sprite-stable", storageKey: `${mediaFileId}/sprite-stable` };
		const first = await mediaArtifactsService.write(
			"core",
			{ mediaFileId, kind: "trickplay", contentType: "image/webp", content: bytes("first") },
			{ storage },
		);
		expect((await mediaArtifactsService.findFile(mediaFileId, first.id))?.artifact.contentType).toBe("image/webp");

		await mediaArtifactsService.deleteByMediaFileIdAndKind(mediaFileId, "trickplay", "core");
		const second = await mediaArtifactsService.write(
			"core",
			{ mediaFileId, kind: "trickplay", contentType: "text/vtt", content: bytes("WEBVTT\n") },
			{ storage },
		);

		expect((await mediaArtifactsService.findFile(mediaFileId, second.id))?.artifact.contentType).toBe("text/vtt");
	});

	test("an artifact written under an id that was read as missing is served", async () => {
		const mediaFileId = await seedMediaFile();
		const storage = { artifactId: "late-sprite", storageKey: `${mediaFileId}/late-sprite` };
		// A client asked for the id before the generation wrote it: the miss is cached too.
		expect(await mediaArtifactsService.findFile(mediaFileId, storage.artifactId)).toBeNull();

		await mediaArtifactsService.write(
			"core",
			{ mediaFileId, kind: "trickplay", contentType: "text/vtt", content: bytes("WEBVTT\n") },
			{ storage },
		);

		expect((await mediaArtifactsService.findFile(mediaFileId, storage.artifactId))?.artifact.id).toBe("late-sprite");
	});

	test("a removed library path stops serving its sidecar artifact", async () => {
		const mediaFileId = await seedMediaFile();
		const [library] = await db.client().select({ id: schema.libraries.id }).from(schema.libraries).limit(1);
		if (!library) throw new Error("Expected the seeded library");
		const libraryRoot = await mkdtemp(join(tmpdir(), "reelvault-sidecar-paths-"));
		const sidecarDir = join(libraryRoot, ".reelvault-trickplay");
		await mkdir(sidecarDir, { recursive: true });
		const artifactId = "sidecar-paths";
		await writeFile(join(sidecarDir, artifactId), "WEBVTT\n");
		await db.client().insert(schema.libraryPaths).values({ libraryId: library.id, path: libraryRoot, stableKey: "sidecar-paths" });
		await db
			.client()
			.insert(schema.mediaArtifacts)
			.values({
				id: artifactId,
				stableKey: `seeded-${artifactId}`,
				mediaFileId,
				pluginId: "core",
				kind: "trickplay",
				contentType: "text/vtt",
				storageKey: `trickplay/sidecar/${Buffer.from(sidecarDir).toString("base64url")}/${artifactId}`,
			});

		try {
			expect((await mediaArtifactsService.findFile(mediaFileId, artifactId))?.artifact.id).toBe(artifactId);

			await librariesRepository.update({ primaryId: library.id, values: { paths: [] } });

			expect(await mediaArtifactsService.findFile(mediaFileId, artifactId)).toBeNull();
		} finally {
			await rm(libraryRoot, { recursive: true, force: true });
		}
	});
});
