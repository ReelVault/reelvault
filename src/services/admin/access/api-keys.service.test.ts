import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { apiKeysRepository } from "@/repositories/auth/api-keys.repository";
import { adminAuditService } from "@/services/admin/audit/admin-audit.service";
import { cacheRegistrySnapshot } from "@/utils/cache/memory-cache/cache-registry.registry";
import { createHash } from "@/utils/crypto/crypto.utils";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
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
	apiKeysService.invalidateAuthenticateCache();
	await Promise.all(sessionIds.splice(0).map((sessionId) => streamingManager.discardSession(sessionId)));
});

/** Entries the named process-wide cache holds right now, as the admin cache page reads them. */
function cacheEntries(name: string): number | undefined {
	return cacheRegistrySnapshot().find((cache) => cache.name === name)?.entries;
}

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

/** Lets the fire-and-forget audits land, then proves no rotation of the key was audited. */
async function expectNoRotatedAudit(keyId: string): Promise<void> {
	await Bun.sleep(50);
	const audits = await adminAuditService.getAll({});
	expect(audits.data.filter((entry) => entry.resourceId === keyId && entry.summary === "rotated")).toEqual([]);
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

	test("rotating a key revoked between the read and the secret swap refuses with api_key.not_found and returns no secret", async () => {
		const created = await apiKeysService.create({ name: "ci", scope: "full", creatorUserId: "user-1" });
		registerPlayback("rotate-revoked-key-stream", { userId: "user-1", apiKeyId: created.id });
		const realReplaceSecret = apiKeysRepository.replaceSecret;
		// The parallel revocation lands in the window between rotate's read and its swap.
		const stub = stubMethod(apiKeysRepository, "replaceSecret", async (...args: Parameters<typeof realReplaceSecret>) => {
			await apiKeysRepository.remove(args[0]);
			return await realReplaceSecret(...args);
		});

		try {
			await expect(apiKeysService.rotate(created.id)).rejects.toMatchObject({ category: "not_found", code: "api_key.not_found" });
		} finally {
			stub.restore();
		}

		expect(await apiKeysRepository.findById(created.id)).toBeUndefined();
		// The refused rotation ran no success-path effects: it released no streams.
		expect(streamingManager.getSessionAccess("rotate-revoked-key-stream")).toEqual({
			mediaFileId: "media-1",
			profileId: "profile-1",
		});
		// Let the fire-and-forget audit of the create above land, then prove the refused rotation audited no success.
		await expectNoRotatedAudit(created.id);
	});

	test("rotating a key a competing rotation already swapped refuses with api_key.rotation_conflict and leaves the winner's secret in place", async () => {
		const created = await apiKeysService.create({ name: "ci", scope: "full", creatorUserId: "user-1" });
		registerPlayback("rotate-raced-key-stream", { userId: "user-1", apiKeyId: created.id });
		const winnerKey = "rv_winner-rotation-secret";
		const realReplaceSecret = apiKeysRepository.replaceSecret;
		// The competing rotation lands its swap in the window between this rotation's read and its swap.
		const stub = stubMethod(apiKeysRepository, "replaceSecret", async (...args: Parameters<typeof realReplaceSecret>) => {
			await realReplaceSecret(args[0], args[1], createHash("sha256").update(winnerKey).digest("hex"), "rv_winner-ro", new Date());

			return await realReplaceSecret(...args);
		});

		try {
			await expect(apiKeysService.rotate(created.id)).rejects.toMatchObject({ category: "conflict", code: "api_key.rotation_conflict" });
		} finally {
			stub.restore();
		}

		const stored = await apiKeysRepository.findById(created.id);
		expect(stored?.keyPrefix).toBe("rv_winner-ro");
		expect((await apiKeysService.authenticate(winnerKey))?.user.id).toBe("user-1");
		expect(await apiKeysService.authenticate(created.key)).toBeUndefined();
		// The refused rotation ran no success-path effects: it released no streams.
		expect(streamingManager.getSessionAccess("rotate-raced-key-stream")).toEqual({
			mediaFileId: "media-1",
			profileId: "profile-1",
		});
		// Let the fire-and-forget audit of the create above land, then prove the refused rotation audited no success.
		await expectNoRotatedAudit(created.id);
	});

	test("rotating an expired key refuses with api_key.expired and leaves the stored secret and its streams untouched", async () => {
		const created = await apiKeysService.create({ name: "ci", scope: "full", creatorUserId: "user-1" });
		await apiKeysRepository.update(created.id, { expiresAt: new Date(Date.now() - 60_000), updatedAt: new Date() });
		registerPlayback("rotate-expired-key-stream", { userId: "user-1", apiKeyId: created.id });

		await expect(apiKeysService.rotate(created.id)).rejects.toMatchObject({ category: "conflict", code: "api_key.expired" });

		const stored = await apiKeysRepository.findById(created.id);
		expect(stored?.keyPrefix).toBe(created.keyPrefix);
		// The refused rotation ran no success-path effects: it released no streams.
		expect(streamingManager.getSessionAccess("rotate-expired-key-stream")).toEqual({
			mediaFileId: "media-1",
			profileId: "profile-1",
		});
		// Let the fire-and-forget audit of the create above land, then prove the refused rotation audited no success.
		await expectNoRotatedAudit(created.id);
	});

	test("rotation answers with the name and expiry a parallel update landed between its read and its secret swap", async () => {
		const created = await apiKeysService.create({ name: "ci", scope: "full", creatorUserId: "user-1" });
		const realReplaceSecret = apiKeysRepository.replaceSecret;
		// The parallel rename lands in the window between rotate's read and its swap.
		const stub = stubMethod(apiKeysRepository, "replaceSecret", async (...args: Parameters<typeof realReplaceSecret>) => {
			await apiKeysService.update(args[0], { name: "renamed", expiresAtDays: 30 });
			return await realReplaceSecret(...args);
		});

		let rotated: Awaited<ReturnType<typeof apiKeysService.rotate>>;
		try {
			rotated = await apiKeysService.rotate(created.id);
		} finally {
			stub.restore();
		}

		const stored = await apiKeysRepository.findById(created.id);
		expect(rotated.name).toBe("renamed");
		expect(rotated.expiresAt).toBe(stored?.expiresAt?.toISOString() ?? null);
		expect((await apiKeysService.authenticate(rotated.key))?.user.id).toBe("user-1");
	});
});

describe("apiKeysService.rotate: update landing while streams are released", () => {
	test("rotation answers with the name and expiry a parallel update landed while its streams were being released", async () => {
		const created = await apiKeysService.create({ name: "ci", scope: "full", creatorUserId: "user-1" });
		const realReplaceSecret = apiKeysRepository.replaceSecret;
		const realFindById = apiKeysRepository.findById;
		// This rotation's own swap is captured so the parallel update can land after it.
		let ownSwap = false;
		const replaceStub = stubMethod(apiKeysRepository, "replaceSecret", async (...args: Parameters<typeof realReplaceSecret>) => {
			const replaced = await realReplaceSecret(...args);
			if (replaced > 0) ownSwap = true;

			return replaced;
		});
		// The first read after the swap still returns the pre-update row to the rotation; the
		// parallel rename lands right after it, inside the window where streams are released.
		let updateLanded = false;
		const findStub = stubMethod(apiKeysRepository, "findById", async (...args: Parameters<typeof realFindById>) => {
			if (ownSwap && !updateLanded) {
				updateLanded = true;
				const row = await realFindById(...args);
				await apiKeysService.update(args[0], { name: "renamed-while-releasing", expiresAtDays: 30 });

				return row;
			}

			return await realFindById(...args);
		});

		let rotated: Awaited<ReturnType<typeof apiKeysService.rotate>>;
		try {
			rotated = await apiKeysService.rotate(created.id);
		} finally {
			findStub.restore();
			replaceStub.restore();
		}

		const stored = await apiKeysRepository.findById(created.id);
		expect(rotated.name).toBe("renamed-while-releasing");
		expect(rotated.expiresAt).toBe(stored?.expiresAt?.toISOString() ?? null);
		expect((await apiKeysService.authenticate(rotated.key))?.user.id).toBe("user-1");
	});
});

describe("apiKeysService.rotate: interleaved rotation", () => {
	test("a rotation superseded while its answer is still being built refuses with api_key.rotation_conflict and returns no dead secret", async () => {
		const created = await apiKeysService.create({ name: "ci", scope: "full", creatorUserId: "user-1" });
		const winnerKey = "rv_interleaved-winner-secret";
		const realReplaceSecret = apiKeysRepository.replaceSecret;
		const realFindById = apiKeysRepository.findById;
		// This rotation's own swap is captured so the second rotation can supersede it by its hash.
		let ownSwap: { id: string; expectedHash: string } | undefined;
		const replaceStub = stubMethod(apiKeysRepository, "replaceSecret", async (...args: Parameters<typeof realReplaceSecret>) => {
			const replaced = await realReplaceSecret(...args);
			if (replaced > 0 && ownSwap === undefined) ownSwap = { id: args[0], expectedHash: args[2] };

			return replaced;
		});
		// The second rotation lands after this rotation's CAS, in the window before its answer:
		// the first post-swap read of the row finds the winner's secret already stored.
		const findStub = stubMethod(apiKeysRepository, "findById", async (...args: Parameters<typeof realFindById>) => {
			if (ownSwap !== undefined) {
				const winner = { id: ownSwap.id, expectedHash: ownSwap.expectedHash };
				ownSwap = undefined;
				await realReplaceSecret(
					winner.id,
					winner.expectedHash,
					createHash("sha256").update(winnerKey).digest("hex"),
					"rv_interlea",
					new Date(),
				);
			}

			return await realFindById(...args);
		});

		try {
			await expect(apiKeysService.rotate(created.id)).rejects.toMatchObject({ category: "conflict", code: "api_key.rotation_conflict" });
		} finally {
			findStub.restore();
			replaceStub.restore();
		}

		const stored = await apiKeysRepository.findById(created.id);
		expect(stored?.keyPrefix).toBe("rv_interlea");
		expect((await apiKeysService.authenticate(winnerKey))?.user.id).toBe("user-1");
		expect(await apiKeysService.authenticate(created.key)).toBeUndefined();
		await expectNoRotatedAudit(created.id);
	});
});

/**
 * Creates a key expiring at a whole-second instant inside the authenticate
 * cache's TTL (the column stores seconds, so only the key's own expiry can
 * reject the hit), caches its principal, then runs `probe` with the clock at
 * the exact expiry instant.
 */
async function atCachedPrincipalExpiry(probe: (key: string) => Promise<void>): Promise<void> {
	const created = await apiKeysService.create({ name: "ci", scope: "full", creatorUserId: "user-1" });
	const expiresAt = new Date(Math.ceil((Date.now() + 2_000) / 1000) * 1000);
	await apiKeysRepository.update(created.id, { expiresAt, updatedAt: new Date() });
	expect((await apiKeysService.authenticate(created.key))?.id).toBe(created.id);

	setSystemTime(expiresAt);
	try {
		await probe(created.key);
	} finally {
		setSystemTime();
	}
}

describe("apiKeysService.authenticate", () => {
	test("does not serve a cached principal at its exact expiry instant", async () => {
		await atCachedPrincipalExpiry(async (key) => {
			// At the exact instant the key expires the cached principal must not be served.
			expect(await apiKeysService.authenticate(key)).toBeUndefined();
		});
	});

	test("drops a cached principal once its key expires instead of keeping it until the cache TTL", async () => {
		await atCachedPrincipalExpiry(async (key) => {
			expect(cacheEntries("api-keys.auth")).toBe(1);
			expect(await apiKeysService.authenticate(key)).toBeUndefined();
		});

		expect(cacheEntries("api-keys.auth")).toBe(0);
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
