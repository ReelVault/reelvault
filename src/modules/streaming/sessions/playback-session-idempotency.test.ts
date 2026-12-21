import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import { fingerprintPlaybackSession, PlaybackSessionIdempotencyRegistry } from "./playback-session.registry";

afterEach(() => setSystemTime());

describe("PlaybackSessionIdempotencyRegistry", () => {
	test("does not replay a settled entry after its one-minute retry window", async () => {
		setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		const registry = new PlaybackSessionIdempotencyRegistry<string>();
		const body = { mediaFileId: "file-1" };

		await registry.execute("profile-1", "key-ttl", body, async () => "session-1");

		// Another session runs a sweep 50 s later, before the first entry's TTL ends.
		setSystemTime(new Date("2026-01-01T00:00:50.000Z"));
		await registry.execute("profile-1", "key-other", { mediaFileId: "file-2" }, async () => "session-other");

		// 61 s after the first request but only 11 s after the last sweep: the
		// expired entry must not answer a retry with its original promise.
		setSystemTime(new Date("2026-01-01T00:01:01.000Z"));
		await expect(registry.execute("profile-1", "key-ttl", body, async () => "session-2")).resolves.toBe("session-2");
	});

	test("normalizes the media id case and the codec lists before fingerprinting", () => {
		// Session id, quality profile, kbps bitrate and subtitle id join the
		// create-session fields; ids are lowercased and codec lists canonicalized.
		expect(fingerprintPlaybackSession({ mediaFileId: "Media-1", videoCodecs: ["AV1", " h264", "av1"], audioCodecs: ["AAC"] })).toBe(
			"media-1||av1,h264|aac|||||||||||",
		);
	});

	test("switch overrides change the fingerprint of an otherwise identical request", () => {
		const base = { sessionId: "session-1", maxBitrateKbps: 900, subtitleId: "sub-pl" };
		const fingerprint = fingerprintPlaybackSession(base);

		expect(fingerprintPlaybackSession({ ...base, maxBitrateKbps: 1500 })).not.toBe(fingerprint);
		expect(fingerprintPlaybackSession({ ...base, subtitleId: null })).not.toBe(fingerprint);
		expect(fingerprintPlaybackSession({ ...base, qualityProfile: "lan" })).not.toBe(fingerprint);
		expect(fingerprintPlaybackSession(base)).toBe(fingerprint);
	});

	test("rejects a retry that asks for different HDR transfers", async () => {
		const registry = new PlaybackSessionIdempotencyRegistry();
		const first = registry.execute("profile-1", "key-hdr", { mediaFileId: "file-1", hdrTransfers: ["smpte2084"] }, async () => "session-1");

		expect(() =>
			registry.execute("profile-1", "key-hdr", { mediaFileId: "file-1", hdrTransfers: ["arib-std-b67"] }, async () => "session-2"),
		).toThrow(expect.objectContaining({ category: "conflict", code: "stream.idempotency_conflict" }));
		await expect(first).resolves.toBe("session-1");
	});

	test("rejects a retry that flips the force-SDR hint", async () => {
		const registry = new PlaybackSessionIdempotencyRegistry();
		const first = registry.execute("profile-1", "key-sdr", { mediaFileId: "file-1", forceSdr: true }, async () => "session-1");

		expect(() => registry.execute("profile-1", "key-sdr", { mediaFileId: "file-1", forceSdr: false }, async () => "session-2")).toThrow(
			expect.objectContaining({ category: "conflict", code: "stream.idempotency_conflict" }),
		);
		await expect(first).resolves.toBe("session-1");
	});

	test("keeps a pending creation at capacity so a retry shares it instead of starting a second session", async () => {
		const registry = new PlaybackSessionIdempotencyRegistry<string>(2);
		let starts = 0;
		let finish!: (value: string) => void;
		const create = () => {
			starts++;

			return new Promise<string>((resolve) => {
				finish = resolve;
			});
		};
		const body = { mediaFileId: "file-1" };

		const first = registry.execute("profile-1", "key-pending", body, create);
		await registry.execute("profile-1", "key-settled", { mediaFileId: "file-2" }, async () => "session-2");
		await registry.execute("profile-1", "key-third", { mediaFileId: "file-3" }, async () => "session-3");

		const retry = registry.execute("profile-1", "key-pending", body, create);
		expect(starts).toBe(1);
		finish("session-1");
		await expect(first).resolves.toBe("session-1");
		await expect(retry).resolves.toBe("session-1");
	});

	test("shares the one in-flight creation for a profile and key", async () => {
		const registry = new PlaybackSessionIdempotencyRegistry();
		let starts = 0;
		let finish!: (value: string) => void;
		const create = () => {
			starts++;

			return new Promise<string>((resolve) => {
				finish = resolve;
			});
		};
		const body = { mediaFileId: "file-1", videoCodecs: ["h264"] };

		const first = registry.execute("profile-1", "key-1", body, create);
		const second = registry.execute("profile-1", "key-1", body, create);
		expect(starts).toBe(1);
		finish("session-1");
		await expect(first).resolves.toBe("session-1");
		await expect(second).resolves.toBe("session-1");
	});

	test("rejects reusing a key with different semantic input", async () => {
		const registry = new PlaybackSessionIdempotencyRegistry();
		const first = registry.execute("profile-1", "key-1", { mediaFileId: "file-1" }, async () => "session-1");
		expect(() => registry.execute("profile-1", "key-1", { mediaFileId: "file-2" }, async () => "session-2")).toThrow(
			expect.objectContaining({
				category: "conflict",
				code: "stream.idempotency_conflict",
			}),
		);
		await expect(first).resolves.toBe("session-1");
	});
});
