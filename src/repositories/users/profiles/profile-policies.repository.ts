import { asc, count, eq, isNotNull } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { DomainError } from "@/utils/errors/domain.errors";

export type ProfilePolicyRow = typeof schema.profilePolicies.$inferSelect;
export type ProfilePolicyValues = Omit<typeof schema.profilePolicies.$inferInsert, "id" | "createdAt" | "updatedAt">;

const table = schema.profilePolicies;

/**
 * The table holds a handful of rows and every authenticated read resolves the
 * active profile's policy, so the whole table is kept as one snapshot. Every
 * write below drops it after its statement has committed.
 */
let snapshot: Promise<ReadonlyMap<string, ProfilePolicyRow>> | undefined;

async function loadSnapshot(): Promise<ReadonlyMap<string, ProfilePolicyRow>> {
	const rows = await databaseFactory.getClient().select().from(table).orderBy(asc(table.name));

	return new Map(rows.map((row) => [row.id, row]));
}

/** A failed load is not kept: the next read retries instead of replaying the error. */
async function readSnapshot(): Promise<ReadonlyMap<string, ProfilePolicyRow>> {
	snapshot ??= loadSnapshot();
	const pending = snapshot;
	try {
		return await pending;
	} catch (error) {
		if (snapshot === pending) snapshot = undefined;
		throw error;
	}
}

function invalidate(): void {
	snapshot = undefined;
}

export const profilePoliciesRepository = {
	async list(): Promise<ProfilePolicyRow[]> {
		return [...(await readSnapshot()).values()];
	},

	async findById(id: string): Promise<ProfilePolicyRow | undefined> {
		return (await readSnapshot()).get(id);
	},

	async isNameTaken(name: string, excludeId?: string): Promise<boolean> {
		const lowered = name.toLocaleLowerCase();

		return (await profilePoliciesRepository.list()).some((row) => row.id !== excludeId && row.name.toLocaleLowerCase() === lowered);
	},

	/** Profiles per policy id; policies no profile uses are absent. */
	async countProfilesByPolicy(): Promise<Map<string, number>> {
		const rows = await databaseFactory
			.getClient()
			.select({ policyId: schema.profiles.policyId, total: count() })
			.from(schema.profiles)
			.where(isNotNull(schema.profiles.policyId))
			.groupBy(schema.profiles.policyId);

		return new Map(rows.flatMap((row) => (row.policyId ? [[row.policyId, row.total] as const] : [])));
	},

	/** Ids of the profiles running under a policy, e.g. to end their sockets when its rules change. */
	async findProfileIdsByPolicy(policyId: string): Promise<string[]> {
		const rows = await databaseFactory
			.getClient()
			.select({ id: schema.profiles.id })
			.from(schema.profiles)
			.where(eq(schema.profiles.policyId, policyId));

		return rows.map((row) => row.id);
	},

	async create(values: ProfilePolicyValues): Promise<ProfilePolicyRow> {
		const [row] = await databaseFactory.getClient().insert(table).values(values).returning();
		invalidate();
		if (!row) throw new DomainError("internal", "Profile policy insert returned no row", { code: "profile_policy.save_failed" });

		return row;
	},

	/** Inserts the rows only while the table is empty, so a seed never duplicates an administrator's policies. */
	async seedIfEmpty(rows: readonly ProfilePolicyValues[]): Promise<number> {
		const inserted = await databaseFactory.transaction(async (tx) => {
			const existing = await tx.$count(table);
			if (existing > 0 || rows.length === 0) return 0;
			await tx.insert(table).values([...rows]);

			return rows.length;
		});
		invalidate();

		return inserted;
	},

	async update(id: string, values: Partial<ProfilePolicyValues>): Promise<ProfilePolicyRow | undefined> {
		const [row] = await databaseFactory
			.getClient()
			.update(table)
			.set({ ...values, updatedAt: new Date() })
			.where(eq(table.id, id))
			.returning();
		invalidate();

		return row;
	},

	/** Returns how many profiles lost the policy; the foreign key sets their `policy_id` to null. */
	async delete(id: string): Promise<{ deleted: boolean; releasedProfiles: number }> {
		const result = await databaseFactory.transaction(async (tx) => {
			const releasedProfiles = await tx.$count(schema.profiles, eq(schema.profiles.policyId, id));
			const deleted = await tx.delete(table).where(eq(table.id, id)).returning({ id: table.id });

			return { deleted: deleted.length > 0, releasedProfiles: deleted.length > 0 ? releasedProfiles : 0 };
		});
		invalidate();

		return result;
	},

	/** Test and restore hook: the next read reloads from the database. */
	invalidate,
};
