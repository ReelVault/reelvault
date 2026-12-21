import { describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { CancellationError } from "@/utils/async/cancellation.utils";
import { DomainError } from "@/utils/errors/domain.errors";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { createMockPlaybackDecision } from "../../../../tests/helpers/streaming.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { SeekService } from "./seek.service";

const db = useTestDatabase();

/** The duration comes from a real media row. The live transcode session stays behind the injected seams. */
async function seedMediaFile(duration: number | null): Promise<string> {
	const client = db.client();
	const mediaFileId = await insertMovieMediaFile(client, "/media/seek.mkv", "movie-seek");
	await client.update(schema.mediaFiles).set({ duration }).where(eq(schema.mediaFiles.id, mediaFileId));

	return mediaFileId;
}

/**
 * Virtual poll clock: a timer fires on a real 0 ms timer after advancing
 * virtual time by its requested delay, so decision times below are exact
 * poll-grid literals, never wall-clock readings.
 */
function installFakePollClock() {
	const realSetTimeout = globalThis.setTimeout;
	let virtualNow = 0;
	const stub = stubMethod(globalThis, "setTimeout", (...args: Parameters<typeof realSetTimeout>) => {
		const callback = args[0];
		const delayMs = args[1] ?? 0;
		const timer = realSetTimeout(() => {
			virtualNow += delayMs;
			if (typeof callback === "function") callback();
		}, 0);

		return timer;
	});

	return { now: () => virtualNow, restore: () => stub.restore() };
}

async function createService(
	options: {
		duration?: number | null;
		hasDecision?: boolean;
		activeAfterCalls?: number;
		readyAtMs?: number;
		clock?: { now: () => number };
		goneAfterCalls?: number;
		endingAfterCalls?: number;
		decisionWaitMs?: number;
		onSessionCall?: (sessionCall: number) => void;
	} = {},
) {
	const mediaFileId = await seedMediaFile(options.duration === undefined ? 600 : options.duration);
	const seekCalls: Array<{ sessionId: string; position: number }> = [];
	let sessionCalls = 0;
	let activeAt: number | undefined;
	let gone = false;
	const service = new SeekService(
		{
			requireSession: () => {
				if (gone) throw new DomainError("not_found", "Playback session not found: s1", { code: "stream.session_not_found" });

				return { mediaFileId, profileId: "profile-1" };
			},
			findForStreamingDuration: (fileId) => mediaRepository.findForStreamingDuration(fileId),
			getSession: () => {
				sessionCalls++;
				options.onSessionCall?.(sessionCalls);
				const decision = createMockPlaybackDecision({ mode: "transcode" });
				if (options.endingAfterCalls !== undefined && sessionCalls > options.endingAfterCalls) {
					gone = true;

					return { state: "ending", decision };
				}
				if (options.goneAfterCalls !== undefined && sessionCalls > options.goneAfterCalls) {
					gone = true;

					return undefined;
				}
				if (options.readyAtMs !== undefined) {
					const now = options.clock?.now() ?? 0;
					if (now >= options.readyAtMs) {
						activeAt ??= now;

						return { state: "active", decision };
					}

					return { state: "creating", decision };
				}
				if (options.hasDecision === false || sessionCalls <= (options.activeAfterCalls ?? 0)) return { state: "creating", decision };

				if (options.clock) activeAt ??= options.clock.now();

				return { state: "active", decision };
			},
			seekTo: (sessionId: string, position: number) => {
				seekCalls.push({ sessionId, position });

				return Promise.resolve({ startTime: position, reusedBuffer: false });
			},
		},
		options.decisionWaitMs ?? (options.hasDecision === false ? 0 : undefined),
	);

	return { service, seekCalls, getSessionCalls: () => sessionCalls, getActiveAt: () => activeAt };
}

describe("seek service", () => {
	test("executes a seek at the requested position", async () => {
		const { service, seekCalls } = await createService();

		const result = await service.seek("s1", 120);

		expect(result).toEqual({ position: 120, startTime: 120, reusedBuffer: false });
		expect(seekCalls).toEqual([{ sessionId: "s1", position: 120 }]);
	});

	test("collapses missing and non-finite positions to 0", async () => {
		const { service, seekCalls } = await createService();

		expect((await service.seek("s1", null)).position).toBe(0);
		expect((await service.seek("s1", Number.NaN)).position).toBe(0);
		expect((await service.seek("s1", Number.POSITIVE_INFINITY)).position).toBe(0);
		expect(seekCalls.every((call) => call.position === 0)).toBe(true);
	});

	test("clamps the reported position before the EOF guard and forwards the raw position", async () => {
		const { service, seekCalls } = await createService({ duration: 600 });

		const result = await service.seek("s1", 599.5);

		// EOF guard = 1s: the maximum reported position is 599; SessionSeeker
		// applies the clamp to the raw position it receives.
		expect(result.position).toBe(599);
		expect(seekCalls[0]?.position).toBe(599.5);
	});

	test("keeps the raw position when the duration is unknown", async () => {
		const { service } = await createService({ duration: null });

		expect((await service.seek("s1", 42)).position).toBe(42);
	});

	test("reports negative positions as zero and forwards the raw position", async () => {
		const { service, seekCalls } = await createService();

		expect((await service.seek("s1", -10)).position).toBe(0);
		// SessionSeeker owns flooring negative offsets.
		expect(seekCalls[0]?.position).toBe(-10);
	});

	test("waits for a decision that is stored just after the session was created", async () => {
		const { service, seekCalls } = await createService({ activeAfterCalls: 2 });

		await expect(service.seek("s1", 10)).resolves.toMatchObject({ position: 10 });
		expect(seekCalls).toHaveLength(1);
	});

	test("fails when the session has no decision yet", async () => {
		const { service } = await createService({ hasDecision: false });

		await expect(service.seek("s1", 10)).rejects.toMatchObject({ code: "stream.not_ready" });
	});

	test("stops polling for a decision when the client disconnects", async () => {
		const controller = new AbortController();
		const { service, seekCalls, getSessionCalls } = await createService({
			hasDecision: false,
			decisionWaitMs: 2_000,
			onSessionCall: (sessionCall) => {
				if (sessionCall === 3) controller.abort();
			},
		});

		await expect(service.seek("s1", 10, controller.signal)).rejects.toBeInstanceOf(CancellationError);

		// The third read is the one that aborts; no further session reads follow it.
		expect(getSessionCalls()).toBe(3);
		expect(seekCalls).toEqual([]);
	});
});

describe("seek service decision wait", () => {
	test.each([
		[0, 0, 1],
		[1, 25, 2],
		[10, 25, 2],
		[25, 25, 2],
		[26, 50, 3],
		[99, 100, 5],
		[101, 125, 6],
	] as const)(
		"decides a seek whose process is ready at %i ms at %i ms after %i session reads",
		async (readyAtMs, decisionAtMs, sessionReads) => {
			const clockRef = { now: () => 0 };
			const { service, seekCalls, getSessionCalls, getActiveAt } = await createService({ readyAtMs, clock: clockRef });
			const clock = installFakePollClock();
			clockRef.now = clock.now;

			try {
				await expect(service.seek("s1", 10)).resolves.toEqual({ position: 10, startTime: 10, reusedBuffer: false });
				expect(getActiveAt()).toBe(decisionAtMs);
				expect(getSessionCalls()).toBe(sessionReads);
				expect(seekCalls).toEqual([{ sessionId: "s1", position: 10 }]);
			} finally {
				clock.restore();
			}
		},
	);

	test("times out at the full wait when the session never becomes active", async () => {
		const clockRef = { now: () => 0 };
		const { service, seekCalls, getSessionCalls } = await createService({ readyAtMs: Number.POSITIVE_INFINITY, clock: clockRef });
		const clock = installFakePollClock();
		clockRef.now = clock.now;

		try {
			await expect(service.seek("s1", 10)).rejects.toMatchObject({ category: "timeout", code: "stream.not_ready" });
			expect(clock.now()).toBe(2_000);
			// Initial read plus one read per 25 ms poll across the 2 s wait.
			expect(getSessionCalls()).toBe(81);
			expect(seekCalls).toEqual([]);
		} finally {
			clock.restore();
		}
	});

	test("answers not-found when the session is released while waiting for its decision", async () => {
		const { service, seekCalls, getSessionCalls } = await createService({ hasDecision: false, goneAfterCalls: 2, decisionWaitMs: 2_000 });

		await expect(service.seek("s1", 10)).rejects.toMatchObject({ category: "not_found", code: "stream.session_not_found" });

		expect(getSessionCalls()).toBe(3);
		expect(seekCalls).toEqual([]);
	});

	test("answers not-found when the session starts ending while waiting for its decision", async () => {
		const { service, seekCalls, getSessionCalls } = await createService({ hasDecision: false, endingAfterCalls: 2, decisionWaitMs: 2_000 });

		await expect(service.seek("s1", 10)).rejects.toMatchObject({ category: "not_found", code: "stream.session_not_found" });

		expect(getSessionCalls()).toBe(3);
		expect(seekCalls).toEqual([]);
	});
});
