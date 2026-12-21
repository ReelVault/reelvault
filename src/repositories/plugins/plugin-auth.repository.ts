import { and, eq } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";

const accounts = schema.accounts;

/** Namespaces plugin identities away from Better Auth's own OAuth accounts. */
function accountProviderId(providerId: string): string {
	return `plugin:${providerId}`;
}

/**
 * Stable external-id → local-user mapping for plugin authentication providers.
 * Better Auth's `account` table already carries a unique `(providerId, accountId)`
 * index, so the mapping needs no migration and no new settings surface.
 */
export const pluginAuthRepository = {
	async findUserId(providerId: string, externalId: string): Promise<string | undefined> {
		const rows = await databaseFactory
			.getClient()
			.select({ userId: accounts.userId })
			.from(accounts)
			.where(and(eq(accounts.providerId, accountProviderId(providerId)), eq(accounts.accountId, externalId)))
			.limit(1);

		return rows[0]?.userId;
	},

	/** Records the mapping after a successful login; an existing mapping is never overwritten. */
	async link(providerId: string, externalId: string, userId: string): Promise<void> {
		await databaseFactory
			.getClient()
			.insert(accounts)
			.values({ userId, providerId: accountProviderId(providerId), accountId: externalId })
			.onConflictDoNothing();
	},

	/**
	 * Applies host-validated claims from a provider's external identity to an
	 * existing local account. Only `admin` elevation and display-name updates are
	 * accepted: a plugin can never demote an account or rewrite its email address.
	 */
	async applyClaims(userId: string, claims: { displayName?: string | undefined; promoteToAdmin?: boolean | undefined }): Promise<void> {
		const values = {
			...(claims.displayName ? { name: claims.displayName } : {}),
			...(claims.promoteToAdmin ? { role: "admin" } : {}),
		};
		if (Object.keys(values).length === 0) return;

		await databaseFactory.getClient().update(schema.users).set(values).where(eq(schema.users.id, userId));
	},
};
