import { and, asc, count, eq, gt, inArray, isNotNull, isNull, lte } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { DomainError } from "@/utils/errors/domain.errors";

const invites = schema.registrationInvites;

/** Rows removed per DELETE in a prune sweep, so one statement never grows without limit. */
const PRUNE_BATCH_SIZE = 500;

export interface RegistrationInviteValues {
	tokenHash: string;
	expiresAt: Date;
	createdByUserId?: string | undefined;
}

export interface RegistrationInviteReservation {
	id: string;
	expiresAt: Date;
}

/**
 * Registration invite storage. The raw token never reaches this module: callers
 * hash it first, and `consume` is one conditional UPDATE, so exactly one caller
 * can claim a token even from another process.
 */
export function createRegistrationInvitesRepository() {
	return {
		async create(values: RegistrationInviteValues): Promise<RegistrationInviteReservation> {
			const [inserted] = await databaseFactory
				.getClient()
				.insert(invites)
				.values({
					tokenHash: values.tokenHash,
					expiresAt: values.expiresAt,
					createdByUserId: values.createdByUserId ?? null,
				})
				.returning({ id: invites.id, expiresAt: invites.expiresAt });
			if (!inserted) {
				throw new DomainError("internal", "Registration invite insert returned no row", {
					code: "auth.registration_invite_insert_failed",
				});
			}

			return inserted;
		},

		/** Reserves an unexpired, unconsumed token; `undefined` means missing, expired or already used. */
		async consume(tokenHash: string, now: Date): Promise<RegistrationInviteReservation | undefined> {
			const [consumed] = await databaseFactory
				.getClient()
				.update(invites)
				.set({ consumedAt: now })
				.where(and(eq(invites.tokenHash, tokenHash), isNull(invites.consumedAt), gt(invites.expiresAt, now)))
				.returning({ id: invites.id, expiresAt: invites.expiresAt });

			return consumed;
		},

		/** Returns a reservation whose sign-up failed, so the token can be retried. */
		async release(id: string): Promise<void> {
			await databaseFactory.getClient().update(invites).set({ consumedAt: null, consumedByUserId: null }).where(eq(invites.id, id));
		},

		/** Records which account the invite created; the sign-up already succeeded, so this is an audit update. */
		async markConsumedBy(id: string, userId: string): Promise<void> {
			await databaseFactory
				.getClient()
				.update(invites)
				.set({ consumedByUserId: userId })
				.where(and(eq(invites.id, id), isNotNull(invites.consumedAt)));
		},

		/** Unconsumed invites that have not expired, oldest first. */
		async findActive(now: Date) {
			return await databaseFactory
				.getClient()
				.select({ id: invites.id, createdByUserId: invites.createdByUserId, createdAt: invites.createdAt, expiresAt: invites.expiresAt })
				.from(invites)
				.where(and(isNull(invites.consumedAt), gt(invites.expiresAt, now)))
				.orderBy(asc(invites.createdAt));
		},

		/** Withdraws an unconsumed invite; `false` means it does not exist or was already used. */
		async deleteUnconsumed(id: string): Promise<boolean> {
			const removed = await databaseFactory
				.getClient()
				.delete(invites)
				.where(and(eq(invites.id, id), isNull(invites.consumedAt)))
				.returning({ id: invites.id });

			return removed.length > 0;
		},

		/** Unconsumed invites that have not expired: the count the issuance cap applies to. */
		async countActive(now: Date): Promise<number> {
			const [row] = await databaseFactory
				.getClient()
				.select({ value: count() })
				.from(invites)
				.where(and(isNull(invites.consumedAt), gt(invites.expiresAt, now)));

			return row?.value ?? 0;
		},

		/**
		 * Removes at most `limit` expired invites, one bounded id batch at a time.
		 * An unbounded DELETE would scan and write the whole range on SQLite's
		 * single writer.
		 */
		async deleteExpired(now: Date, limit: number): Promise<number> {
			let deleted = 0;
			while (deleted < limit) {
				const batch = await databaseFactory
					.getClient()
					.select({ id: invites.id })
					.from(invites)
					.where(lte(invites.expiresAt, now))
					.orderBy(asc(invites.expiresAt), asc(invites.id))
					.limit(Math.min(PRUNE_BATCH_SIZE, limit - deleted));
				if (batch.length === 0) break;

				const result = await databaseFactory
					.getClient()
					.delete(invites)
					.where(
						inArray(
							invites.id,
							batch.map((row) => row.id),
						),
					);
				deleted += result.changes;
				if (result.changes === 0) break;
			}

			return deleted;
		},
	};
}

export const registrationInvitesRepository = createRegistrationInvitesRepository();
