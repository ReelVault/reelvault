import { randomBytes } from "node:crypto";

import type { ApiKey, ApiKeyCreated, ApiKeyScope, CreateApiKeyRequest, UpdateApiKeyRequest, User } from "@reelvault/sdk/common";

import { realtimeService } from "@/modules/realtime/realtime.service";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { type ApiKeyChanges, type ApiKeyRow, apiKeysRepository } from "@/repositories/auth/api-keys.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { detachCatching } from "@/utils/async/promise.utils";
import { normalizeAccountRole } from "@/utils/auth/role.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { createHash } from "@/utils/crypto/crypto.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { isNullish } from "@/utils/types/type.utils";

const KEY_TAG = "rv_";
const KEY_RANDOM_BYTES = 24;
/** `last_used_at` is a diagnostics signal, not an audit trail — one write per minute is plenty. */
const LAST_USED_UPDATE_THROTTLE_MS = 60_000;
const lastUsedWriteGates = new Set<string>();
/** authenticate() runs on EVERY x-api-key request — a short-lived cache keeps the
 * hot path at zero queries while key CRUD clears it (keys are few, clear is free). */
const authenticateCache = new MemoryCache<AuthenticatedApiKey>({ ttlMs: 5_000, maxSize: 200, name: "api-keys.auth" });

/** The SDK contract with the optional expiry widened for callers that pass it as undefined. */
type CreateApiKeyInput = Omit<CreateApiKeyRequest, "expiresAtDays"> & {
	expiresAtDays?: number | undefined;
	creatorUserId: string;
};

export interface AuthenticatedApiKey {
	id: string;
	scope: ApiKeyScope;
	expiresAt: Date | null;
	/** The full owner record, joined with the key so the resolver needs no second read. */
	user: User;
}

function hashKey(rawKey: string): string {
	return createHash("sha256").update(rawKey).digest("hex");
}

/** Trims a key name and refuses an empty one. */
function normalizeKeyName(name: string): string {
	const trimmed = name.trim();
	if (!trimmed) throw new DomainError("validation", "API key name is required", { code: "api_key.name_required" });

	return trimmed;
}

/** Refuses an expiry outside 1 to 3650 days. */
function assertExpiryDays(days: number): void {
	if (days < 1 || days > 3650) {
		throw new DomainError("validation", "Expiry must be between 1 and 3650 days", { code: "api_key.expiry_invalid" });
	}
}

/** The one-time response for a new secret: the raw key is included, and only here. */
function toApiKeyCreated(fields: {
	id: string;
	name: string;
	keyPrefix: string;
	scope: ApiKeyScope;
	expiresAt: Date | null;
	createdAt: Date;
	key: string;
}): ApiKeyCreated {
	return {
		id: fields.id,
		name: fields.name,
		keyPrefix: fields.keyPrefix,
		scope: fields.scope,
		expiresAt: fields.expiresAt ? fields.expiresAt.toISOString() : null,
		lastUsedAt: null,
		createdAt: fields.createdAt.toISOString(),
		key: fields.key,
	};
}

/** Anything unexpected degrades to read-only — the safe direction. */
function toScope(value: string): ApiKeyScope {
	return value === "full" ? "full" : "read_only";
}

class ApiKeysService {
	readonly serviceName = "ApiKeysService";
	readonly logger = createLogger("ApiKeysService");

	async list(): Promise<ApiKey[]> {
		const rows = await apiKeysRepository.findAllWithCreator();

		return rows.map((row) => this.serialize(row.key, row.createdByName));
	}

	/** Renames a key or changes its expiry (`expiresAtDays` null removes it). The secret does not change. */
	async update(id: string, input: UpdateApiKeyRequest, context?: AdminAuditContext): Promise<ApiKey> {
		const before = await this.requireRow(id);
		const changes: ApiKeyChanges = { updatedAt: new Date() };

		if (input.name !== undefined) changes.name = normalizeKeyName(input.name);

		if (input.expiresAtDays !== undefined) {
			if (input.expiresAtDays !== null) assertExpiryDays(input.expiresAtDays);

			changes.expiresAt = input.expiresAtDays === null ? null : new Date(Date.now() + input.expiresAtDays * 86_400_000);
		}

		await apiKeysRepository.update(id, changes);
		authenticateCache.clear();

		const after = await this.requireRow(id);
		recordAuditSafe(
			{
				action: "update",
				resourceType: "api_key",
				resourceId: id,
				before: { name: before.name, expiresAt: before.expiresAt?.toISOString() ?? null },
				after: { name: after.name, expiresAt: after.expiresAt?.toISOString() ?? null },
				context,
			},
			this.logger,
		);

		return this.serialize(after, await apiKeysRepository.findCreatorName(after.createdBy));
	}

	/**
	 * Replaces a key's secret. One UPDATE swaps the stored hash, so the old secret stops matching in the
	 * same statement that stores the new one. The swap compares against the hash just read, so of two
	 * racing rotations exactly one stores its secret. The new secret is returned once; its last-used time resets.
	 * An expired key is refused: rotation keeps its expiry, so the new secret could never authenticate.
	 */
	async rotate(id: string, context?: AdminAuditContext): Promise<ApiKeyCreated> {
		const row = await this.requireRow(id);
		if (!isNullish(row.expiresAt) && row.expiresAt <= new Date()) {
			throw new DomainError("conflict", "API key is expired", { code: "api_key.expired" });
		}

		const rawKey = this.newRawKey();
		const keyPrefix = rawKey.slice(0, 12);

		const replaced = await apiKeysRepository.replaceSecret(id, row.keyHash, hashKey(rawKey), keyPrefix, new Date());
		// The compare-and-swap missed: the row changed between the read above and this swap.
		// A revocation leaves nothing to rotate — refuse instead of returning a secret stored
		// nowhere. A competing rotation already stored its own secret, so this caller lost the
		// race: refuse with a conflict instead of returning a secret the winner replaced.
		if (replaced === 0) {
			const current = await apiKeysRepository.findById(id);
			if (!current) throw new DomainError("not_found", "API key not found", { code: "api_key.not_found" });

			throw new DomainError("conflict", "API key was rotated by a concurrent request", { code: "api_key.rotation_conflict" });
		}

		// The CAS guards only the secret columns; a parallel rename or expiry change landed in the
		// database without touching them. A revocation landing here leaves nothing to rotate, so it
		// is refused like the CAS-miss revocation above, before any side effect runs. The answer
		// itself is built from the row read after the streams are released below, like `update`.
		await this.requireRow(id);

		authenticateCache.clear();
		realtimeService.disconnectApiKey(id);
		// The old secret stops working at once: a cast receiver holding a link minted under it keeps
		// pulling segments until the link expires, so rotating the key ends its streams together with
		// its sockets, like a revocation. The key id does not change, so streams started under the
		// old secret are exactly the ones released here.
		// awaits: sequential — the stored prefix is verified below, after the streams are released
		await streamingManager.releaseSessionsForApiKey(id, "api-key-revoked");

		// The CAS above guards only the swap itself: a second rotation landing while this one was
		// releasing its streams already replaced the stored secret. Answering now would hand back
		// a dead secret under a success, so verify the stored prefix is still this rotation's —
		// like the lost CAS, a superseded rotation is a conflict, with no success audit.
		const current = await this.requireRow(id);
		if (current.keyPrefix !== keyPrefix) {
			throw new DomainError("conflict", "API key was rotated by a concurrent request", { code: "api_key.rotation_conflict" });
		}

		this.logger.info("API key rotated", { keyId: id });
		recordAuditSafe(
			{ action: "update", resourceType: "api_key", resourceId: id, summary: "rotated", after: { keyPrefix }, context },
			this.logger,
		);

		return toApiKeyCreated({
			id,
			name: current.name,
			keyPrefix,
			scope: toScope(current.scope),
			expiresAt: current.expiresAt,
			createdAt: current.createdAt,
			key: rawKey,
		});
	}

	private async requireRow(id: string): Promise<ApiKeyRow> {
		const row = await apiKeysRepository.findById(id);
		if (!row) throw new DomainError("not_found", "API key not found", { code: "api_key.not_found" });

		return row;
	}

	private newRawKey(): string {
		return `${KEY_TAG}${randomBytes(KEY_RANDOM_BYTES).toString("base64url")}`;
	}

	async create(input: CreateApiKeyInput, context?: AdminAuditContext): Promise<ApiKeyCreated> {
		const name = normalizeKeyName(input.name);
		if (input.expiresAtDays !== undefined) assertExpiryDays(input.expiresAtDays);

		const rawKey = this.newRawKey();
		const keyPrefix = rawKey.slice(0, 12);
		const now = new Date();
		const expiresAt = input.expiresAtDays === undefined ? null : new Date(now.getTime() + input.expiresAtDays * 86_400_000);
		const id = randomBytes(12).toString("base64url");

		await apiKeysRepository.insert({
			id,
			name,
			keyHash: hashKey(rawKey),
			keyPrefix,
			scope: input.scope,
			createdBy: input.creatorUserId,
			expiresAt,
			createdAt: now,
			updatedAt: now,
		});

		authenticateCache.clear();
		this.logger.info("API key created", { keyId: id, scope: input.scope, expiresInDays: input.expiresAtDays ?? null });
		recordAuditSafe(
			{
				action: "create",
				resourceType: "api_key",
				resourceId: id,
				after: { name, scope: input.scope, keyPrefix },
				context,
			},
			this.logger,
		);

		// The raw key is returned exactly once — only its hash is persisted.
		return toApiKeyCreated({ id, name, keyPrefix, scope: input.scope, expiresAt, createdAt: now, key: rawKey });
	}

	async revoke(id: string, context?: AdminAuditContext): Promise<void> {
		const removed = await apiKeysRepository.remove(id);
		if (removed === 0) throw new DomainError("not_found", "API key not found", { code: "api_key.not_found" });

		authenticateCache.clear();
		realtimeService.disconnectApiKey(id);
		// A cast receiver holding a link minted under this key keeps pulling segments until the link
		// expires, so revoking the key ends its streams together with its sockets.
		await streamingManager.releaseSessionsForApiKey(id, "api-key-revoked");
		this.logger.info("API key revoked", { keyId: id });
		recordAuditSafe({ action: "delete", resourceType: "api_key", resourceId: id, context }, this.logger);
	}

	/**
	 * Revokes every key a user created, for a password reset: a key acts as its owner, so a credential reset
	 * that left the owner's keys alive would leave the leaked access in place. Returns how many keys ended.
	 */
	async revokeAllForUser(userId: string): Promise<number> {
		const removedIds = await apiKeysRepository.removeForCreator(userId);
		authenticateCache.clear();
		for (const id of removedIds) {
			realtimeService.disconnectApiKey(id);
			await streamingManager.releaseSessionsForApiKey(id, "api-key-revoked");
		}
		if (removedIds.length > 0) this.logger.info("API keys revoked after a password reset", { userId, count: removedIds.length });

		return removedIds.length;
	}

	/**
	 * Drops every cached principal. Account security writes (ban, role, session
	 * policy, deletion) call this through session revocation, so a cached
	 * principal never outlives the change that should end it.
	 */
	invalidateAuthenticateCache(): void {
		authenticateCache.clear();
	}

	/** Resolves the owner of a presented key, or undefined when unknown or expired. */
	async authenticate(rawKey: string): Promise<AuthenticatedApiKey | undefined> {
		// One hash serves both the cache key and the stored-hash lookup.
		const keyHash = hashKey(rawKey);
		const cached = authenticateCache.get(keyHash);
		// The cache outlives a key's expiry by up to its TTL, so a cached principal counts only until that moment.
		// Compared as epochs: a hit never allocates a Date, only a miss does.
		if (cached) {
			if (isNullish(cached.expiresAt) || cached.expiresAt.getTime() > Date.now()) return cached;

			// The key expired: drop the dead principal instead of leaving it to be re-read until the TTL.
			authenticateCache.delete(keyHash);
		}

		const now = new Date();
		const row = await apiKeysRepository.findActiveOwnerByHash(keyHash, now);
		if (!row) return undefined;

		this.touchLastUsed(row.id);

		const authenticated: AuthenticatedApiKey = {
			id: row.id,
			scope: toScope(row.scope),
			expiresAt: row.expiresAt,
			user: {
				id: row.userId,
				createdAt: row.userCreatedAt.toISOString(),
				updatedAt: row.userUpdatedAt.toISOString(),
				name: row.userName,
				email: row.userEmail,
				emailVerified: row.userEmailVerified,
				image: row.userImage,
				role: normalizeAccountRole(row.userRole),
				banned: row.userBanned,
				banReason: row.userBanReason,
				banExpires: row.userBanExpires?.toISOString() ?? null,
				twoFactorEnabled: row.userTwoFactorEnabled,
				sessionLifetimeSeconds: row.userSessionLifetimeSeconds,
				sessionIdleSeconds: row.userSessionIdleSeconds,
			},
		};
		authenticateCache.set(keyHash, authenticated);

		return authenticated;
	}

	private touchLastUsed(keyId: string): void {
		if (lastUsedWriteGates.has(keyId)) return;

		lastUsedWriteGates.add(keyId);
		detachCatching(
			(async () => {
				try {
					await apiKeysRepository.touchLastUsed(keyId, new Date());
				} finally {
					// unref: a pending throttle gate must never keep the process alive during shutdown.
					setTimeout(() => lastUsedWriteGates.delete(keyId), LAST_USED_UPDATE_THROTTLE_MS).unref();
				}
			})(),
			(error) => this.logger.warn("Failed to refresh API key last-used timestamp", { keyId, error }),
		);
	}

	private serialize(row: ApiKeyRow, createdByName: string | null): ApiKey {
		return {
			id: row.id,
			name: row.name,
			keyPrefix: row.keyPrefix,
			scope: toScope(row.scope),
			expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
			lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
			createdAt: row.createdAt.toISOString(),
			createdByName,
		};
	}
}

export const apiKeysService = new ApiKeysService();
