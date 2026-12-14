import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { insertUsers } from "../../../../tests/helpers/rows.fixture";
import { createMockPlaybackDecision } from "../../../../tests/helpers/streaming.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { apiKeysService } from "./api-keys.service";

const db = useTestDatabase();
const sessionIds: string[] = [];
const decision = createMockPlaybackDecision({ mode: "direct-stream", videoTranscode: false, audioTranscode: false, reason: "test" });

beforeEach(async () => {
	await insertUsers(db.client(), [
		{ id: "user-1", name: "Owner", email: "owner@example.com", emailVerified: true },
		{ id: "user-2", name: "Other", email: "other@example.com", emailVerified: true },
	]);
});

afterEach(async () => {
	await Promise.all(sessionIds.splice(0).map((sessionId) => streamingManager.discardSession(sessionId)));
});

/** A live playback session as stream creation registers it, under the given credential. */
function registerPlayback(sessionId: string, context: { userId: string; authSessionId?: string; apiKeyId?: string }): void {
	sessionIds.push(sessionId);
	streamingManager.registerSession(sessionId, {
		mediaFileId: "media-1",
		profileId: "profile-1",
		decision,
		inputPath: "/media/a.mkv",
	});
	streamingManager.setSessionContext(sessionId, {
		userId: context.userId,
		authSessionId: context.authSessionId,
		apiKeyId: context.apiKeyId,
		input: {},
		signature: "sig",
		subtitleLanguage: null,
		subtitlesEnabled: false,
		forcedSubtitlesOnly: false,
		subtitleId: null,
		subtitleStreamIndex: null,
		subtitleType: null,
	});
}

describe("apiKeysService.revoke", () => {
	test("revoking a key ends its streams and leaves the owner's cookie streams playing", async () => {
		const created = await apiKeysService.create({ name: "ci", scope: "full", creatorUserId: "user-1" });
		registerPlayback("revoke-key-stream", { userId: "user-1", apiKeyId: created.id });
		registerPlayback("revoke-cookie-stream", { userId: "user-1", authSessionId: "auth-session-1" });

		await apiKeysService.revoke(created.id);

		expect(streamingManager.getSessionAccess("revoke-key-stream")).toBeUndefined();
		expect(streamingManager.getSessionAccess("revoke-cookie-stream")).toEqual({ mediaFileId: "media-1", profileId: "profile-1" });
	});
});

describe("apiKeysService.rotate", () => {
	test("rotating a key ends its streams and leaves the owner's cookie streams playing", async () => {
		const created = await apiKeysService.create({ name: "ci", scope: "full", creatorUserId: "user-1" });
		registerPlayback("rotate-key-stream", { userId: "user-1", apiKeyId: created.id });
		registerPlayback("rotate-cookie-stream", { userId: "user-1", authSessionId: "auth-session-1" });

		await apiKeysService.rotate(created.id);

		expect(streamingManager.getSessionAccess("rotate-key-stream")).toBeUndefined();
		expect(streamingManager.getSessionAccess("rotate-cookie-stream")).toEqual({ mediaFileId: "media-1", profileId: "profile-1" });
	});
});

describe("apiKeysService.revokeAllForUser", () => {
	test("revoking every key of a user ends the streams of each key and leaves another user's key playing", async () => {
		const first = await apiKeysService.create({ name: "ci", scope: "full", creatorUserId: "user-1" });
		const second = await apiKeysService.create({ name: "sync", scope: "full", creatorUserId: "user-1" });
		const other = await apiKeysService.create({ name: "other", scope: "full", creatorUserId: "user-2" });
		registerPlayback("revoke-all-first", { userId: "user-1", apiKeyId: first.id });
		registerPlayback("revoke-all-second", { userId: "user-1", apiKeyId: second.id });
		registerPlayback("revoke-all-other", { userId: "user-2", apiKeyId: other.id });

		expect(await apiKeysService.revokeAllForUser("user-1")).toBe(2);

		expect(streamingManager.getSessionAccess("revoke-all-first")).toBeUndefined();
		expect(streamingManager.getSessionAccess("revoke-all-second")).toBeUndefined();
		expect(streamingManager.getSessionAccess("revoke-all-other")).toEqual({ mediaFileId: "media-1", profileId: "profile-1" });
	});
});
