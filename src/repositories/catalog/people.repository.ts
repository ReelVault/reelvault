import type {
	CreatePerson,
	CursorQuery as CursorPaginationQuery,
	FieldsConfig,
	FieldsQuery,
	Page,
	PaginationQuery,
	PersonFilters,
	PersonSorting,
	PersonWithRelations,
	SelectFields,
	UpdatePerson,
} from "@reelvault/sdk/common";
import type { ProviderPersonGender, ProviderResultCast, ProviderResultCrew } from "@reelvault/sdk/plugin";
import { asc, desc, eq, getTableColumns, inArray, or, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { excludedColumn } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { applyFields, applyFieldsToPartialRow, includesField } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { filterEquals } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { parseStandardQuery, type QueryMap } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import type { PrimaryIdReadParams } from "@/integrations/drizzle-orm/query/primary-id.reader";
import { forEachChunked, mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { selectManyWithFields } from "@/integrations/drizzle-orm/query/table-access/field-projection.utils";
import { type FindManyPageResult, findPageWithQueryMap } from "@/integrations/drizzle-orm/query/table-access/reads.reader";
import {
	defineRepository,
	defineTableAccess,
	parseFieldsForRead,
} from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import type { ProjectedSelectParams } from "@/integrations/drizzle-orm/query/table-access/table-access.types";
import { buildRelationProjection } from "@/integrations/drizzle-orm/utils/media-file-projection.builder";
import { createLocalStableKey, createProviderPersonId, createProviderStableKey } from "@/integrations/drizzle-orm/utils/stable-key.utils";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import type { ReadByIdParams } from "@/repositories/shared/find-by-id-for-read.utils";
import { toMap } from "@/utils/array/array.utils";
import type { LocalImage } from "@/utils/images/image-storage.utils";
import { isNonEmptyString } from "@/utils/types/type.utils";
import { findOrCreateByNameKey } from "./named-entity-repository.factory";

/** Internal person row: the SDK relations shape with the avatar image carrying its administrator configuration flat. */
export type LocalPersonWithRelations = Omit<PersonWithRelations, "image"> & { image: LocalImage | null };

const people = defineTableAccess("people", {
	primaryKeyColumn: "id",
});
const imageColumns = getTableColumns(schema.images);

const personQueryMap: QueryMap<PersonFilters, PersonSorting> = {
	filters: { name: (value: string) => filterEquals(schema.people.name, value) },
	orderBy: { name: schema.people.name, createdAt: schema.people.createdAt, updatedAt: schema.people.updatedAt },
	defaults: { sortBy: "name", sortOrder: "asc" },
};

function loadPersonByPrimaryId<F extends string>(
	params: ReadByIdParams<F> & { includeImage?: boolean | undefined },
): Promise<SelectFields<LocalPersonWithRelations, F> | undefined> {
	return getPeopleRepository().findByPrimaryId(params);
}

type DbPersonRow = typeof schema.people.$inferSelect;

/** Serializes a full row's timestamps for the SDK DTO. */
/** A stored timestamp fills the SDK DTO as an ISO string; projected rows that dropped the column keep the epoch placeholder the field mask then drops. */
function toIsoTimestamp(value: unknown): string {
	if (value instanceof Date) return value.toISOString();
	if (typeof value === "string") return value;

	return new Date(0).toISOString();
}

function serializeFullPersonDates<T extends { createdAt: Date; updatedAt: Date }>(
	row: T,
): Omit<T, "createdAt" | "updatedAt"> & { createdAt: string; updatedAt: string } {
	return { ...row, createdAt: toIsoTimestamp(row.createdAt), updatedAt: toIsoTimestamp(row.updatedAt) };
}

/** Serializes whichever of the row's timestamps the projection kept; absent keys stay absent. */
function serializePersonDates<T extends Partial<DbPersonRow>>(
	row: T,
): Omit<T, "createdAt" | "updatedAt"> & { createdAt?: string; updatedAt?: string } {
	const { createdAt, updatedAt, ...rest } = row;

	const result: Omit<T, "createdAt" | "updatedAt"> & { createdAt?: string; updatedAt?: string } = { ...rest };

	if (createdAt instanceof Date) result.createdAt = createdAt.toISOString();
	else if (typeof createdAt === "string") result.createdAt = createdAt;
	if (updatedAt instanceof Date) result.updatedAt = updatedAt.toISOString();
	else if (typeof updatedAt === "string") result.updatedAt = updatedAt;

	return result;
}

const overrides = {
	async findPage<F extends string>(
		query?: PaginationQuery & CursorPaginationQuery & FieldsQuery<F> & PersonFilters & PersonSorting,
		options?: { includeImage?: boolean | undefined },
	): Promise<Page<SelectFields<LocalPersonWithRelations, F>>> {
		return await findPageWithQueryMap({
			access: people,
			queryMap: personQueryMap,
			query,
			findMany: (params) => loadPeople({ ...params, includeImage: options?.includeImage }),
		});
	},

	async findByIdForRead<F extends string>(id: string, query?: FieldsQuery<F>, options?: { includeImage?: boolean | undefined }) {
		return await loadPersonByPrimaryId({ primaryId: id, fields: parseFieldsForRead(query), includeImage: options?.includeImage });
	},

	async createAndRead<F extends string>(
		body: CreatePerson,
		query?: FieldsQuery<F>,
	): Promise<SelectFields<LocalPersonWithRelations, F> | undefined> {
		const { fields } = parseStandardQuery(query);
		const person = await getPeopleRepository().findOrCreateByName({ name: body.name, values: body });
		if (!person) return undefined;

		if (!(includesField(fields, "image") && person.imageId)) {
			return applyFields<LocalPersonWithRelations, F>({ ...serializeFullPersonDates(person), image: null }, fields);
		}

		return await getPeopleRepository().findByPrimaryId({ primaryId: person.id, fields });
	},

	async updateAndRead<F extends string>(
		personId: string,
		values: UpdatePerson,
		query?: FieldsQuery<F>,
	): Promise<SelectFields<LocalPersonWithRelations, F> | undefined> {
		const { fields } = parseStandardQuery(query);
		const [person] = await people.updateReturning({ primaryId: personId, values });
		if (!person) return undefined;

		return await attachImage(person, fields);
	},

	async findMany<F extends string>(
		params: ProjectedSelectParams<F> & { includeImage?: boolean | undefined },
	): Promise<Array<SelectFields<LocalPersonWithRelations, F>>> {
		const result = await loadPeople(params);

		return result.rows;
	},

	async findByPrimaryId<F extends string>({
		primaryId,
		fields,
		tx,
		includeImage,
	}: PrimaryIdReadParams<F> & { includeImage?: boolean | undefined }): Promise<SelectFields<LocalPersonWithRelations, F> | undefined> {
		const person = await people.selectFirstById({ primaryId, tx });

		if (!person) return undefined;

		return await attachImage(person, fields, tx, includeImage);
	},

	async findOrCreateByName({ name, values, tx }: { name: string; values: CreatePerson; tx?: DatabaseTransaction }) {
		return await findOrCreateByNameKey(people, {
			nameColumn: people.table.name,
			name,
			values: { ...values, stableKey: createLocalStableKey({ namespace: "person", value: name }) },
			tx,
		});
	},

	/** Raw person row without the relation graph — used by refresh flows. */
	async findByIdRaw(personId: string): Promise<typeof schema.people.$inferSelect | undefined> {
		return await people.selectFirst({ where: eq(people.primaryKeyColumn, personId) });
	},

	/**
	 * The library holding the most titles the person is credited on (cast or crew); a tie goes to the lowest
	 * library id. Undefined when none of the person's titles has a file.
	 */
	async findMostCreditedLibraryId(personId: string): Promise<string | undefined> {
		const castTitles = databaseFactory
			.getClient()
			.select({ metadataId: schema.metadataCast.metadataId })
			.from(schema.metadataCast)
			.where(eq(schema.metadataCast.personId, personId));
		const crewTitles = databaseFactory
			.getClient()
			.select({ metadataId: schema.metadataCrew.metadataId })
			.from(schema.metadataCrew)
			.where(eq(schema.metadataCrew.personId, personId));
		const titleCount = sql<number>`count(distinct ${schema.mediaFiles.metadataId})`.mapWith(Number);
		const [row] = await databaseFactory
			.getClient()
			.select({ libraryId: schema.mediaFiles.libraryId })
			.from(schema.mediaFiles)
			.where(or(inArray(schema.mediaFiles.metadataId, castTitles), inArray(schema.mediaFiles.metadataId, crewTitles)))
			.groupBy(schema.mediaFiles.libraryId)
			.orderBy(desc(titleCount), asc(schema.mediaFiles.libraryId))
			.limit(1);

		return row?.libraryId;
	},

	async processMetadataCredits({
		metadataId,
		providerName,
		cast,
		crew,
		castLocked = false,
		crewLocked = false,
		tx,
	}: {
		metadataId: string;
		providerName: string;
		cast?: ProviderResultCast[] | undefined;
		crew?: ProviderResultCrew[] | undefined;
		/** A locked relation keeps its stored rows: no read, delete or insert for it. */
		castLocked?: boolean | undefined;
		crewLocked?: boolean | undefined;
		tx?: DatabaseTransaction | undefined;
	}) {
		// The person id and stable key depend only on (provider, external id): resolve them once per distinct
		// person here and thread them through the people upsert, the cast/crew rows and the image list below.
		// Cast is walked before crew, so map insertion order matches the old cast+crew concatenation; a
		// duplicate (person, role) / (person, job) later in its list overwrites the row in place (last wins).
		const creditsByExternalId = new Map<string, { credit: ProviderResultCast | ProviderResultCrew; personId: string; stableKey: string }>();
		const castValuesByKey = new Map<string, { metadataId: string; personId: string; role: string; character: string; sortOrder: number }>();
		const crewValuesByKey = new Map<string, { metadataId: string; personId: string; job: string; department: string }>();

		if (!castLocked) {
			for (const credit of cast ?? []) {
				const resolved = resolveCreditPerson(creditsByExternalId, providerName, credit);
				if (!resolved) continue;
				castValuesByKey.set(`${resolved.personId}:${credit.role}`, {
					metadataId,
					personId: resolved.personId,
					role: credit.role,
					character: credit.character,
					sortOrder: credit.order,
				});
			}
		}
		if (!crewLocked) {
			for (const credit of crew ?? []) {
				const resolved = resolveCreditPerson(creditsByExternalId, providerName, credit);
				if (!resolved) continue;
				crewValuesByKey.set(`${resolved.personId}:${credit.job}`, {
					metadataId,
					personId: resolved.personId,
					job: credit.job,
					department: credit.department,
				});
			}
		}

		const peopleValues: PersonUpsertValue[] = [];
		const personImages: Array<{ personId: string; url: string }> = [];
		for (const [externalId, { credit, personId, stableKey }] of creditsByExternalId) {
			peopleValues.push({
				id: personId,
				stableKey,
				name: credit.name.trim(),
				popularity: credit.popularity,
				gender: credit.gender,
				providerName,
				providerExternalId: externalId,
			});
			if (credit.profilePath) personImages.push({ personId, url: credit.profilePath });
		}
		await upsertChangedPeople(peopleValues, tx);

		const castChanged = await syncCastRows(metadataId, [...castValuesByKey.values()], castLocked, tx);
		await syncCrewRows(metadataId, [...crewValuesByKey.values()], crewLocked, tx);

		// `castChanged` lets the caller refresh the derived cast order only
		// when the cast rows themselves changed (crew rows never feed it).
		return { castChanged, personImages };
	},
};

export const peopleRepository = defineRepository(people, overrides);

/** Methods dispatch through the singleton: the lint rule forbids referencing the const before its definition. */
function getPeopleRepository() {
	return peopleRepository;
}

/**
 * Resolves a credit to its per-external-id entry, creating it on first sight; `undefined` for a credit
 * with a blank id or name. A later credit carrying a profile path upgrades the entry in place when the
 * stored credit has none, so the people row and image list take the upgraded credit's fields.
 */
function resolveCreditPerson(
	creditsByExternalId: Map<string, { credit: ProviderResultCast | ProviderResultCrew; personId: string; stableKey: string }>,
	providerName: string,
	credit: ProviderResultCast | ProviderResultCrew,
) {
	if (!(isNonEmptyString(credit.id) && isNonEmptyString(credit.name))) return;
	const externalId = credit.id.trim();
	const current = creditsByExternalId.get(externalId);
	if (!current) {
		const entry = {
			credit,
			personId: createProviderPersonId(providerName, externalId),
			stableKey: createProviderStableKey({ providerName, entityType: "person", externalId }),
		};
		creditsByExternalId.set(externalId, entry);
		return entry;
	}
	if (!current.credit.profilePath && credit.profilePath) {
		current.credit = credit;
	}
	return current;
}

/**
 * Loads the avatar image (when the row references one and `fields` includes
 * it) and merges it into the person row under `image`. `includeImage: false`
 * skips the load entirely; the row then carries `image: null` for callers
 * that prune the relation before answering.
 */
async function attachImage<F extends string>(
	person: DbPersonRow,
	fields: FieldsConfig<F> | undefined,
	tx?: DatabaseTransaction,
	includeImage?: boolean,
): Promise<SelectFields<LocalPersonWithRelations, F>> {
	let images: Map<string, NonNullable<LocalPersonWithRelations["image"]>>;
	if (includeImage !== false && includesField(fields, "image")) {
		images = await loadImages(person.imageId ? [person.imageId] : [], tx, fields);
	} else {
		images = new Map<string, NonNullable<LocalPersonWithRelations["image"]>>();
	}

	return applyFields<LocalPersonWithRelations, F>(
		{ ...serializeFullPersonDates(person), image: person.imageId ? (images.get(person.imageId) ?? null) : null },
		fields,
	);
}

/** One provider person row as built from a credit and handed to the changed-only upsert below. */
interface PersonUpsertValue {
	id: string;
	stableKey: string;
	name: string;
	popularity: number | undefined;
	gender: ProviderPersonGender | null | undefined;
	providerName: string;
	providerExternalId: string;
}

/**
 * Upserts only the person rows that are new or changed. Re-upserting an
 * unchanged row would still fire the people FTS update trigger (`name` is in
 * the SET list) and rewrite its indexes. An omitted popularity/gender
 * upserts as the column default (0 / NULL), so those effective values are
 * what the guard compares. Rows whose name, gender or provider changed take
 * the full SET; popularity-only rows take a SET without `name`/`gender`, so
 * the FTS update trigger does not fire for them.
 */
async function upsertChangedPeople(peopleValues: PersonUpsertValue[], tx: DatabaseTransaction | undefined): Promise<void> {
	if (peopleValues.length === 0) return;

	const client = databaseFactory.getClient({ tx });
	const existingPeople = await mapChunked(peopleValues, (chunk) =>
		client
			.select({
				stableKey: schema.people.stableKey,
				name: schema.people.name,
				popularity: schema.people.popularity,
				gender: schema.people.gender,
				providerName: schema.people.providerName,
				providerExternalId: schema.people.providerExternalId,
			})
			.from(schema.people)
			.where(
				inArray(
					schema.people.stableKey,
					chunk.map((value) => value.stableKey),
				),
			),
	);
	const existingByStableKey = toMap(existingPeople, (person) => person.stableKey);
	// A later duplicate wins, as it did when both rows reached the upsert in order.
	const uniqueValues = [...toMap(peopleValues, (value) => value.stableKey).values()];
	const fullSetPeople: typeof uniqueValues = [];
	const popularityOnlyPeople: typeof uniqueValues = [];
	for (const value of uniqueValues) {
		const existing = existingByStableKey.get(value.stableKey);
		if (!existing) {
			fullSetPeople.push(value);
			continue;
		}
		const nameChanged = existing.name !== value.name;
		const genderChanged = existing.gender !== (value.gender ?? null);
		const providerChanged = existing.providerName !== value.providerName || existing.providerExternalId !== value.providerExternalId;
		if (nameChanged || genderChanged || providerChanged) {
			fullSetPeople.push(value);
		} else if (existing.popularity !== (value.popularity ?? 0)) {
			popularityOnlyPeople.push(value);
		}
	}
	await forEachChunked(fullSetPeople, (values) =>
		people.upsert({
			values,
			target: people.table.stableKey,
			set: {
				name: excludedColumn(people.table.name),
				popularity: excludedColumn(people.table.popularity),
				gender: excludedColumn(people.table.gender),
				providerName: excludedColumn(people.table.providerName),
				providerExternalId: excludedColumn(people.table.providerExternalId),
				updatedAt: new Date(),
			},
			tx,
		}),
	);
	// Popularity-only rows keep `name` and `gender` out of the SET: SQLite fires
	// the people FTS update trigger for a column merely named there, so an
	// unchanged `name` in the SET rewrites its FTS entry for no content change.
	// The partitions run sequentially because they may share the caller's transaction.
	await forEachChunked(popularityOnlyPeople, (values) =>
		people.upsert({
			values,
			target: people.table.stableKey,
			set: {
				popularity: excludedColumn(people.table.popularity),
				updatedAt: new Date(),
			},
			tx,
		}),
	);
}

/** Rewrites the cast rows only when the stored set differs from the incoming one; a locked relation is left alone. Returns whether the rows changed. */
async function syncCastRows(
	metadataId: string,
	castValues: Array<{ metadataId: string; personId: string; role: string; character: string; sortOrder: number }>,
	locked: boolean,
	tx: DatabaseTransaction | undefined,
): Promise<boolean> {
	if (locked) return false;

	const client = databaseFactory.getClient({ tx });
	const existingCast = await client
		.select({
			personId: schema.metadataCast.personId,
			role: schema.metadataCast.role,
			character: schema.metadataCast.character,
			sortOrder: schema.metadataCast.sortOrder,
		})
		.from(schema.metadataCast)
		.where(eq(schema.metadataCast.metadataId, metadataId));
	if (isSameCastRows(existingCast, castValues)) return false;

	if (existingCast.length > 0) {
		await metadataRepository.deleteCast({ where: eq(schema.metadataCast.metadataId, metadataId), tx });
	}
	await forEachChunked(castValues, (values) => metadataRepository.insertCast({ values, tx }));

	return true;
}

/** Rewrites the crew rows only when the stored set differs from the incoming one; a locked relation is left alone. */
async function syncCrewRows(
	metadataId: string,
	crewValues: Array<{ metadataId: string; personId: string; job: string; department: string }>,
	locked: boolean,
	tx: DatabaseTransaction | undefined,
): Promise<void> {
	if (locked) return;

	const client = databaseFactory.getClient({ tx });
	const existingCrew = await client
		.select({
			personId: schema.metadataCrew.personId,
			job: schema.metadataCrew.job,
			department: schema.metadataCrew.department,
		})
		.from(schema.metadataCrew)
		.where(eq(schema.metadataCrew.metadataId, metadataId));
	if (isSameCrewRows(existingCrew, crewValues)) return;

	if (existingCrew.length > 0) {
		await metadataRepository.deleteCrew({ where: eq(schema.metadataCrew.metadataId, metadataId), tx });
	}
	await forEachChunked(crewValues, (values) => metadataRepository.insertCrew({ values, tx }));
}

/**
 * Set equality over cast rows. Stored rows are unique by (personId, role) — the metadata_cast primary
 * key — so the nested map holds every stored row exactly once, and "the incoming row matches the stored
 * row for its key" (with the same character/sortOrder normalization as the inserts) is the same
 * predicate as tuple-set membership, in any order.
 */
function isSameCastRows(
	existing: Array<{ personId: string; role: string; character: string | null; sortOrder: number }>,
	incoming: Array<{ personId: string; role: string; character: string | undefined; sortOrder: number | undefined }>,
): boolean {
	if (existing.length !== incoming.length) return false;

	const existingByPerson = new Map<string, Map<string, (typeof existing)[number]>>();
	for (const row of existing) {
		let byRole = existingByPerson.get(row.personId);
		if (!byRole) {
			byRole = new Map<string, (typeof existing)[number]>();
			existingByPerson.set(row.personId, byRole);
		}
		byRole.set(row.role, row);
	}

	return incoming.every((row) => {
		const existingRow = existingByPerson.get(row.personId)?.get(row.role);
		if (!existingRow) return false;

		return existingRow.character === (row.character ?? null) && existingRow.sortOrder === (row.sortOrder ?? -1);
	});
}

/** Set equality over crew rows; stored rows are unique by (personId, job) — see isSameCastRows. */
function isSameCrewRows(
	existing: Array<{ personId: string; job: string; department: string }>,
	incoming: Array<{ personId: string; job: string; department: string }>,
): boolean {
	if (existing.length !== incoming.length) return false;

	const existingByPerson = new Map<string, Map<string, string>>();
	for (const row of existing) {
		let byJob = existingByPerson.get(row.personId);
		if (!byJob) {
			byJob = new Map<string, string>();
			existingByPerson.set(row.personId, byJob);
		}
		byJob.set(row.job, row.department);
	}

	return incoming.every((row) => existingByPerson.get(row.personId)?.get(row.job) === row.department);
}

/**
 * Shared people page loader for `findMany` and the paged `findPage`. On a
 * cursor page (`pageLimit` set, `limit` carrying the lookahead row) the raw
 * rows are sliced to the page before images load, so the lookahead person's
 * image is never fetched or projected.
 */
async function loadPeople<F extends string>({
	fields,
	where,
	orderBy,
	limit,
	offset,
	tx,
	includeImage,
	pageLimit,
}: ProjectedSelectParams<F> & {
	includeImage?: boolean | undefined;
	pageLimit?: number | undefined;
}): Promise<FindManyPageResult<SelectFields<LocalPersonWithRelations, F>>> {
	const data = await selectManyWithFields(people, { fields, required: ["id", "imageId"], where, orderBy, limit, offset, tx });
	const hasMore = pageLimit !== undefined && data.length > pageLimit;
	const pageData = pageLimit === undefined ? data : data.slice(0, pageLimit);
	const includeImageField = includesField(fields, "image");
	const imageIds = includeImage === false || !includeImageField ? [] : pageData.flatMap((p) => (p.imageId ? [p.imageId] : []));
	let images: Map<string, NonNullable<LocalPersonWithRelations["image"]>>;
	if (imageIds.length > 0) {
		images = await loadImages(imageIds, tx, fields);
	} else {
		images = new Map<string, NonNullable<LocalPersonWithRelations["image"]>>();
	}

	if (fields?.fields.length && !includeImageField) {
		return {
			rows: pageData.map((item) => applyFieldsToPartialRow<LocalPersonWithRelations, F>(serializePersonDates(item), fields)),
			hasMore,
		};
	}

	return {
		rows: pageData.map((item) =>
			applyFields<LocalPersonWithRelations, F>(
				{ ...serializeFullPersonDates(item), image: item.imageId ? (images.get(item.imageId) ?? null) : null },
				fields,
			),
		),
		hasMore,
	};
}

async function loadImages<F extends string>(
	imageIds: string[],
	tx?: DatabaseTransaction,
	fields?: FieldsConfig<F>,
): Promise<Map<string, NonNullable<LocalPersonWithRelations["image"]>>> {
	if (imageIds.length === 0) return new Map<string, NonNullable<LocalPersonWithRelations["image"]>>();

	const client = databaseFactory.getClient({ tx });
	const projection = fields?.relations.image?.length ? buildRelationProjection(fields.relations.image, imageColumns, ["id"]) : undefined;

	let images: Array<typeof schema.images.$inferSelect>;
	if (projection) {
		images = await client.select(projection).from(schema.images).where(inArray(schema.images.id, imageIds));
	} else {
		images = await client.select().from(schema.images).where(inArray(schema.images.id, imageIds));
	}

	return toMap(
		images,
		(image) => image.id,
		(image) => ({
			...image,
			createdAt: image.createdAt instanceof Date ? image.createdAt.toISOString() : image.createdAt,
			updatedAt: image.updatedAt instanceof Date ? image.updatedAt.toISOString() : image.updatedAt,
		}),
	);
}
