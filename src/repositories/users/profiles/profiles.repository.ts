import type { CreateProfile, FieldsConfig, FieldsQuery, ProfileFilters, ProfileSorting, SelectFields } from "@reelvault/sdk/common";
import { and, desc, eq, ne } from "drizzle-orm";
import { serverConstants } from "@/config/server/server.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { applyFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { filterEquals, filterLike } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { parseStandardQuery, type QueryMap } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { type PrimaryIdReadParams, selectByIdWithFields } from "@/integrations/drizzle-orm/query/primary-id.reader";
import { definePagedFind } from "@/integrations/drizzle-orm/query/table-access/reads.reader";
import { defineRepository, defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { defineFindByIdForRead, type ReadByIdParams } from "@/repositories/shared/find-by-id-for-read.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";

const profiles = defineTableAccess("profiles", {
	primaryKeyColumn: "id",
});

/** The stored row: unlike the SDK DTO, `policyId` is always present (null when unrestricted). */
export type ProfileRow = typeof schema.profiles.$inferSelect;

/**
 * Auth middleware resolves the active profile on every authenticated request;
 * a short TTL cache removes that DB round-trip from the hot path. Bounded by
 * profileCacheMaxEntries (LRU eviction). Profile mutations through this
 * repository drop the entry, so staleness is capped at profileCacheTtlMs
 * even for writes that bypass the service layer.
 */
const profileCache = new MemoryCache<ProfileRow | null>({
	ttlMs: serverConstants.auth.profileCacheTtlMs,
	maxSize: serverConstants.auth.profileCacheMaxEntries,
	name: "profile",
});

function readProfileCached(profileId: string): Promise<ProfileRow | undefined> {
	return profileCache
		.getOrSet(profileId, async () => {
			const profile = await profiles.findById({ primaryId: profileId });

			return profile ?? null;
		})
		.then((cached) => cached ?? undefined);
}

const profileQueryMap: QueryMap<ProfileFilters, ProfileSorting> = {
	filters: {
		userId: (value: string) => filterEquals(schema.profiles.userId, value),
		name: (value: string) => filterLike(schema.profiles.name, value),
	},
	orderBy: {
		name: schema.profiles.name,
		createdAt: schema.profiles.createdAt,
		updatedAt: schema.profiles.updatedAt,
	},
	defaults: { sortBy: "name", sortOrder: "asc" },
};

function loadProfileByPrimaryId<F extends string>(params: ReadByIdParams<F>): Promise<SelectFields<ProfileRow, F> | undefined> {
	return getProfilesRepository().findByPrimaryId(params);
}

const overrides = {
	/**
	 * Auth hot-path lookup (profile context for every authenticated request).
	 * Served from a short-TTL in-memory cache; mutations invalidate implicitly.
	 */
	async findByPrimaryIdCached(profileId: string): Promise<ProfileRow | undefined> {
		return await readProfileCached(profileId);
	},

	/** Drops every cached profile: a restore or a fresh test database replaces the rows underneath. */
	invalidateAllCached(): void {
		profileCache.clear();
	},

	/** Drops any cached auth-context copy of the profile (call after direct mutations). */
	invalidateCached(profileId: string): void {
		profileCache.delete(profileId);
	},

	async findByPrimaryId<F extends string>(params: PrimaryIdReadParams<F>): Promise<SelectFields<ProfileRow, F> | undefined> {
		return await selectByIdWithFields(profiles, params);
	},

	async create<F extends string>({
		userId,
		body,
		fields,
		tx,
	}: {
		userId: string;
		body: CreateProfile;
		fields?: FieldsConfig<F> | undefined;
		tx?: DatabaseTransaction | undefined;
	}): Promise<SelectFields<ProfileRow, F> | undefined> {
		const [data] = await databaseFactory
			.getClient({ tx })
			.insert(profiles.table)
			.values({
				userId,
				name: body.name,
				avatarUrl: body.avatarUrl,
				pin: body.pin,
				policyId: body.policyId ?? null,
			})
			.returning();

		if (!data) return undefined;

		return applyFields(data, fields);
	},

	async isNameTaken({ userId, name, excludeId }: { userId: string; name: string; excludeId?: string }): Promise<boolean> {
		return await getProfilesRepository().isExists({
			where: and(
				eq(profiles.table.userId, userId),
				eq(profiles.table.name, name),
				excludeId ? ne(profiles.table.id, excludeId) : undefined,
			),
		});
	},

	async countByUserId(userId: string): Promise<number> {
		return await getProfilesRepository().count({ where: eq(profiles.table.userId, userId) });
	},

	async findByUserId(userId: string): Promise<ProfileRow[]> {
		return await getProfilesRepository().selectMany({ where: eq(profiles.table.userId, userId), orderBy: desc(profiles.table.createdAt) });
	},

	async findByUserAndId(userId: string, profileId: string): Promise<ProfileRow | undefined> {
		return await getProfilesRepository().selectFirst({
			where: and(eq(profiles.table.userId, userId), eq(profiles.table.id, profileId)),
		});
	},

	findPage: definePagedFind({
		access: profiles,
		queryMap: profileQueryMap,
		findMany: (params) => profiles.findMany(params),
	}),

	async createAndRead<F extends string>(
		userId: string,
		body: CreateProfile,
		query?: FieldsQuery<F>,
	): Promise<SelectFields<ProfileRow, F> | undefined> {
		const { fields } = parseStandardQuery(query);

		return await getProfilesRepository().create({ userId, body, fields });
	},

	findByIdForRead: defineFindByIdForRead<ProfileRow>(loadProfileByPrimaryId),

	async updateAndRead<F extends string>(
		profileId: string,
		values: Partial<typeof schema.profiles.$inferInsert>,
		query?: FieldsQuery<F>,
	): Promise<SelectFields<ProfileRow, F> | undefined> {
		const { fields } = parseStandardQuery(query);
		const updated = await profiles.updateAndReturn({ primaryId: profileId, values, fields });
		profileCache.delete(profileId);

		return updated;
	},

	async deleteOwned({ profileId, userId }: { profileId: string; userId: string }): Promise<void> {
		await getProfilesRepository().delete({
			where: and(eq(profiles.table.userId, userId), eq(profiles.table.id, profileId)),
		});
		profileCache.delete(profileId);
	},
};

export const profilesRepository = defineRepository(profiles, overrides);

/** Methods dispatch through the singleton: the lint rule forbids referencing the const before its definition. */
function getProfilesRepository() {
	return profilesRepository;
}
