import { afterEach, expect, setSystemTime, test } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";

import { PlaybackSessionIdempotencyRegistry } from "./playback-session.registry";

afterEach(() => {
	setSystemTime();
	systemSettingsStore.clearRuntimeValues();
});

test("a settled playback request is reused until the configured TTL elapses", async () => {
	setSystemTime(new Date(1_000_000));
	systemSettingsStore.setRuntimeValue("stream.completedRequestTtlMs", 5_000);
	const registry = new PlaybackSessionIdempotencyRegistry<string>();
	let creations = 0;
	const create = () => {
		creations++;

		return Promise.resolve("created");
	};

	expect(await registry.execute("profile-1", "key-1", {}, create)).toBe("created");
	setSystemTime(new Date(1_000_000 + 2_000));
	expect(await registry.execute("profile-1", "key-1", {}, create)).toBe("created");
	expect(creations).toBe(1);

	setSystemTime(new Date(1_000_000 + 2_000 + 5_001));
	expect(await registry.execute("profile-1", "key-1", {}, create)).toBe("created");
	expect(creations).toBe(2);
});

test("a failed playback creation is not replayed: a retry under the same key runs the creation again", async () => {
	const registry = new PlaybackSessionIdempotencyRegistry<string>();
	const failure = new Error("ffmpeg refused to start");
	let attempt = 0;
	const create = () => {
		attempt++;

		return attempt === 1 ? Promise.reject(failure) : Promise.resolve("created on retry");
	};

	await expect(registry.execute("profile-1", "key-1", {}, create)).rejects.toBe(failure);
	expect(await registry.execute("profile-1", "key-1", {}, create)).toBe("created on retry");
});
