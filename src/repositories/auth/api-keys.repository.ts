import { and, eq, gt, isNull, or } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { apiKeys } from "@/integrations/drizzle-orm/schemas/auth/api-keys.schema";
import { users } from "@/integrations/drizzle-orm/schemas/auth/auth.schema";

export type ApiKeyRow = typeof apiKeys.$inferSelect;
export type ApiKeyInsert = typeof apiKeys.$inferInsert;
export type ApiKeyChanges = Partial<ApiKeyInsert>;

/**
 * The key's owner, joined in one query on the authentication hot path. Every
 * column of the SDK `User` rides the join (prefixed `user*`), so the cached
 * principal can serve the full owner record without a second read.
 */
export interface ApiKeyOwnerRow {
	id: string;
	scope: string;
	expiresAt: Date | null;
	userId: string;
	userName: string;
	userEmail: string;
	userEmailVerified: boolean;
	userImage: string | null;
	userRole: string;
	userBanned: boolean;
	userBanReason: string | null;
	userBanExpires: Date | null;
	userTwoFactorEnabled: boolean;
	userSessionLifetimeSeconds: number | null;
	userSessionIdleSeconds: number | null;
	userCreatedAt: Date;
	userUpdatedAt: Date;
}

export const apiKeysRepository = {
	async findAllWithCreator(): Promise<Array<{ key: ApiKeyRow; createdByName: string | null }>> {
		return await databaseFactory
			.getClient()
			.select({ key: apiKeys, createdByName: users.name })
			.from(apiKeys)
			.leftJoin(users, eq(users.id, apiKeys.createdBy))
			.orderBy(apiKeys.createdAt);
	},

	async findById(id: string): Promise<ApiKeyRow | undefined> {
		const [row] = await databaseFactory.getClient().select().from(apiKeys).where(eq(apiKeys.id, id)).limit(1);

		return row;
	},

	async findCreatorName(userId: string): Promise<string | null> {
		const [creator] = await databaseFactory.getClient().select({ name: users.name }).from(users).where(eq(users.id, userId)).limit(1);

		return creator?.name ?? null;
	},

	async insert(row: ApiKeyInsert): Promise<void> {
		await databaseFactory.getClient().insert(apiKeys).values(row);
	},

	async update(id: string, changes: ApiKeyChanges): Promise<void> {
		await databaseFactory.getClient().update(apiKeys).set(changes).where(eq(apiKeys.id, id));
	},

	/**
	 * Swaps the stored hash in one statement, so the old secret stops matching as the new one is stored. The swap only
	 * lands while the row still holds `expectedKeyHash` — the hash the caller read — so a rotation or revocation that
	 * landed in between leaves the row untouched. Returns how many rows changed.
	 */
	async replaceSecret(id: string, expectedKeyHash: string, keyHash: string, keyPrefix: string, now: Date): Promise<number> {
		const result = await databaseFactory
			.getClient()
			.update(apiKeys)
			.set({ keyHash, keyPrefix, lastUsedAt: null, updatedAt: now })
			.where(and(eq(apiKeys.id, id), eq(apiKeys.keyHash, expectedKeyHash)));

		return result.changes;
	},

	/** Returns how many rows were deleted. */
	async remove(id: string): Promise<number> {
		const result = await databaseFactory.getClient().delete(apiKeys).where(eq(apiKeys.id, id));

		return result.changes;
	},

	/** Deletes every key the user created and returns the ids that were removed. */
	async removeForCreator(userId: string): Promise<string[]> {
		const rows = await databaseFactory.getClient().delete(apiKeys).where(eq(apiKeys.createdBy, userId)).returning({ id: apiKeys.id });

		return rows.map((row) => row.id);
	},

	async findActiveOwnerByHash(keyHash: string, now: Date): Promise<ApiKeyOwnerRow | undefined> {
		const [row] = await databaseFactory
			.getClient()
			.select({
				id: apiKeys.id,
				scope: apiKeys.scope,
				expiresAt: apiKeys.expiresAt,
				userId: users.id,
				userName: users.name,
				userEmail: users.email,
				userEmailVerified: users.emailVerified,
				userImage: users.image,
				userRole: users.role,
				userBanned: users.banned,
				userBanReason: users.banReason,
				userBanExpires: users.banExpires,
				userTwoFactorEnabled: users.twoFactorEnabled,
				userSessionLifetimeSeconds: users.sessionLifetimeSeconds,
				userSessionIdleSeconds: users.sessionIdleSeconds,
				userCreatedAt: users.createdAt,
				userUpdatedAt: users.updatedAt,
			})
			.from(apiKeys)
			.innerJoin(users, eq(users.id, apiKeys.createdBy))
			.where(and(eq(apiKeys.keyHash, keyHash), or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, now))))
			.limit(1);

		return row;
	},

	async touchLastUsed(id: string, at: Date): Promise<void> {
		await databaseFactory.getClient().update(apiKeys).set({ lastUsedAt: at }).where(eq(apiKeys.id, id));
	},
};
