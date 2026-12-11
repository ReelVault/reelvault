import type { Database } from "bun:sqlite";
import { getTableColumns, getTableName } from "drizzle-orm";
import { MIGRATIONS_TABLE_NAME } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { readBackupDatabase } from "@/repositories/admin/database-maintenance.repository";

/** One page stays small enough that a large watched-history table is never held in memory at once. */
export const ADOPTION_SOURCE_PAGE_SIZE = 500;

/** Only ids taken from the explicit manifest are ever used to scope a read. */
export interface AdoptionSourceOwner {
	readonly sourceUserId: string;
	readonly sourceProfileIds: readonly string[];
}

export interface AdoptionSourceMediaFile {
	readonly id: string;
	readonly filePath: string;
	readonly size: number | null;
	readonly sourceMtimeMs: number | null;
	readonly metadataId: string;
}

export interface AdoptionSourceOwnerEvidence {
	readonly sourceUserId: string;
	readonly hasUser: boolean;
	readonly hasAccount: boolean;
	readonly profiles: ReadonlyArray<{ id: string; userId: string }>;
}

export interface AdoptionSourceStreamPref {
	readonly profileId: string;
	readonly metadataId: string;
	readonly audioLanguage: string | null;
	readonly subtitleLanguage: string | null;
}

export interface AdoptionSourcePreferenceOverride {
	readonly profileId: string;
	readonly key: string;
	readonly value: string;
}

export interface AdoptionSourceCatalog {
	readonly migrationTags: string[];
	readonly owners: readonly AdoptionSourceOwnerEvidence[];
	/** Source metadata id → stable key, resolved byte-for-byte from the backup. */
	readonly metadata: ReadonlyMap<string, string>;
	/** Source media file id → the identity used for target matching. */
	readonly mediaFiles: ReadonlyMap<string, AdoptionSourceMediaFile>;
	readonly streamPrefs: readonly AdoptionSourceStreamPref[];
	readonly preferenceOverrides: readonly AdoptionSourcePreferenceOverride[];
}

export type AdoptionSourcePagedKind = "rating" | "watchlist" | "history" | "progress";

export type AdoptionSourceRow =
	| {
			readonly kind: "rating";
			readonly sourceId: string;
			readonly sourceProfileId: string;
			readonly metadataId: string;
			readonly rating: number;
			readonly ratingValue: number | null;
	  }
	| { readonly kind: "watchlist"; readonly sourceId: string; readonly sourceProfileId: string; readonly metadataId: string }
	| {
			readonly kind: "history";
			readonly sourceId: string;
			readonly sourceProfileId: string;
			readonly mediaFileId: string;
			readonly durationWatched: number | null;
			readonly isFullWatch: boolean;
			readonly isManual: boolean;
			readonly watchedAt: number;
	  }
	| {
			readonly kind: "progress";
			readonly sourceId: string;
			readonly sourceProfileId: string;
			readonly mediaFileId: string;
			readonly position: number;
			readonly duration: number;
			readonly completed: boolean;
			readonly audioStreamIndex: number | null;
			readonly subtitleId: string | null;
			readonly dismissedAt: number | null;
	  };

export interface AdoptionSourcePage {
	readonly rows: readonly AdoptionSourceRow[];
	readonly nextCursor: string | null;
}

// Raw SQL runs against a standalone backup file, not the live Drizzle connection. Every identifier below is
// derived from the schema so a rename in one place cannot leave a stale string behind.
const usersTable = getTableName(schema.users);
const accountsTable = getTableName(schema.accounts);
const profilesTable = getTableName(schema.profiles);
const metadataTable = getTableName(schema.metadata);
const mediaFilesTable = getTableName(schema.mediaFiles);
const userRatingsTable = getTableName(schema.userRatings);
const watchlistTable = getTableName(schema.watchlist);
const watchedHistoryTable = getTableName(schema.watchedHistory);
const playbackProgressTable = getTableName(schema.playbackProgress);
const streamPrefsTable = getTableName(schema.profileStreamPrefs);
const preferenceOverridesTable = getTableName(schema.profilePreferenceOverrides);

const userIdColumn = getTableColumns(schema.users).id.name;
const accountUserIdColumn = getTableColumns(schema.accounts).userId.name;
const profileIdColumn = getTableColumns(schema.profiles).id.name;
const profileUserIdColumn = getTableColumns(schema.profiles).userId.name;
const metadataIdColumn = getTableColumns(schema.metadata).id.name;
const stableKeyColumn = getTableColumns(schema.metadata).stableKey.name;
const mediaFileIdColumn = getTableColumns(schema.mediaFiles).id.name;
const filePathColumn = getTableColumns(schema.mediaFiles).filePath.name;
const sizeColumn = getTableColumns(schema.mediaFiles).size.name;
const sourceMtimeMsColumn = getTableColumns(schema.mediaFiles).sourceMtimeMs.name;
const mediaMetadataIdColumn = getTableColumns(schema.mediaFiles).metadataId.name;
const streamPrefsProfileColumn = getTableColumns(schema.profileStreamPrefs).profileId.name;
const streamPrefsMetadataColumn = getTableColumns(schema.profileStreamPrefs).metadataId.name;
const streamPrefsAudioColumn = getTableColumns(schema.profileStreamPrefs).audioLanguage.name;
const streamPrefsSubtitleColumn = getTableColumns(schema.profileStreamPrefs).subtitleLanguage.name;
const overrideProfileColumn = getTableColumns(schema.profilePreferenceOverrides).profileId.name;
const overrideKeyColumn = getTableColumns(schema.profilePreferenceOverrides).key.name;
const overrideValueColumn = getTableColumns(schema.profilePreferenceOverrides).value.name;

const pagedTables: Record<
	AdoptionSourcePagedKind,
	{ table: string; idColumn: string; profileIdColumn: string; select: string; mapRow: (row: Record<string, unknown>) => AdoptionSourceRow }
> = {
	rating: {
		table: userRatingsTable,
		idColumn: getTableColumns(schema.userRatings).id.name,
		profileIdColumn: getTableColumns(schema.userRatings).profileId.name,
		select: [
			getTableColumns(schema.userRatings).id.name,
			`${getTableColumns(schema.userRatings).profileId.name} AS sourceProfileId`,
			`${getTableColumns(schema.userRatings).metadataId.name} AS metadataId`,
			getTableColumns(schema.userRatings).rating.name,
			`${getTableColumns(schema.userRatings).ratingValue.name} AS ratingValue`,
		].join(", "),
		mapRow: (row) => ({
			kind: "rating",
			sourceId: String(row.id),
			sourceProfileId: String(row.sourceProfileId),
			metadataId: String(row.metadataId),
			rating: Number(row.rating),
			ratingValue: row.ratingValue === null || row.ratingValue === undefined ? null : Number(row.ratingValue),
		}),
	},
	watchlist: {
		table: watchlistTable,
		idColumn: getTableColumns(schema.watchlist).id.name,
		profileIdColumn: getTableColumns(schema.watchlist).profileId.name,
		select: [
			getTableColumns(schema.watchlist).id.name,
			`${getTableColumns(schema.watchlist).profileId.name} AS sourceProfileId`,
			`${getTableColumns(schema.watchlist).metadataId.name} AS metadataId`,
		].join(", "),
		mapRow: (row) => ({
			kind: "watchlist",
			sourceId: String(row.id),
			sourceProfileId: String(row.sourceProfileId),
			metadataId: String(row.metadataId),
		}),
	},
	history: {
		table: watchedHistoryTable,
		idColumn: getTableColumns(schema.watchedHistory).id.name,
		profileIdColumn: getTableColumns(schema.watchedHistory).profileId.name,
		select: [
			getTableColumns(schema.watchedHistory).id.name,
			`${getTableColumns(schema.watchedHistory).profileId.name} AS sourceProfileId`,
			`${getTableColumns(schema.watchedHistory).mediaFileId.name} AS mediaFileId`,
			`${getTableColumns(schema.watchedHistory).durationWatched.name} AS durationWatched`,
			`${getTableColumns(schema.watchedHistory).isFullWatch.name} AS isFullWatch`,
			`${getTableColumns(schema.watchedHistory).isManual.name} AS isManual`,
			`${getTableColumns(schema.watchedHistory).watchedAt.name} AS watchedAt`,
		].join(", "),
		mapRow: (row) => ({
			kind: "history",
			sourceId: String(row.id),
			sourceProfileId: String(row.sourceProfileId),
			mediaFileId: String(row.mediaFileId),
			durationWatched: row.durationWatched === null || row.durationWatched === undefined ? null : Number(row.durationWatched),
			isFullWatch: Number(row.isFullWatch) === 1,
			isManual: Number(row.isManual) === 1,
			watchedAt: Number(row.watchedAt),
		}),
	},
	progress: {
		table: playbackProgressTable,
		idColumn: getTableColumns(schema.playbackProgress).id.name,
		profileIdColumn: getTableColumns(schema.playbackProgress).profileId.name,
		select: [
			getTableColumns(schema.playbackProgress).id.name,
			`${getTableColumns(schema.playbackProgress).profileId.name} AS sourceProfileId`,
			`${getTableColumns(schema.playbackProgress).mediaFileId.name} AS mediaFileId`,
			getTableColumns(schema.playbackProgress).position.name,
			getTableColumns(schema.playbackProgress).duration.name,
			getTableColumns(schema.playbackProgress).completed.name,
			`${getTableColumns(schema.playbackProgress).audioStreamIndex.name} AS audioStreamIndex`,
			`${getTableColumns(schema.playbackProgress).subtitleId.name} AS subtitleId`,
			`${getTableColumns(schema.playbackProgress).dismissedAt.name} AS dismissedAt`,
		].join(", "),
		mapRow: (row) => ({
			kind: "progress",
			sourceId: String(row.id),
			sourceProfileId: String(row.sourceProfileId),
			mediaFileId: String(row.mediaFileId),
			position: Number(row.position),
			duration: Number(row.duration),
			completed: Number(row.completed) === 1,
			audioStreamIndex: row.audioStreamIndex === null || row.audioStreamIndex === undefined ? null : Number(row.audioStreamIndex),
			subtitleId: typeof row.subtitleId === "string" ? row.subtitleId : null,
			dismissedAt: row.dismissedAt === null || row.dismissedAt === undefined ? null : Number(row.dismissedAt),
		}),
	},
};

function tableExists(db: Database, name: string): boolean {
	return db.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;
}

function placeholders(count: number): string {
	return Array.from({ length: count }, () => "?").join(", ");
}

function existsBy(db: Database, table: string, column: string, value: string): boolean {
	return db.query<{ one: number }, [string]>(`SELECT 1 AS one FROM ${table} WHERE ${column} = ? LIMIT 1`).get(value) !== null;
}

function readProfileScopedRows<T>(db: Database, profileIds: readonly string[], table: string, profileColumn: string, select: string): T[] {
	if (profileIds.length === 0) return [];

	return db
		.query<T, string[]>(`SELECT ${select} FROM ${table} WHERE ${profileColumn} IN (${placeholders(profileIds.length)})`)
		.all(...profileIds);
}

function readMigrationTags(db: Database): string[] {
	if (!tableExists(db, MIGRATIONS_TABLE_NAME)) return [];

	const rows = db.query<{ name: string }, []>(`SELECT name FROM ${MIGRATIONS_TABLE_NAME} ORDER BY id`).all();

	return rows.map((row) => row.name).filter((name) => typeof name === "string" && name.length > 0);
}

/**
 * Reads the bounded parts of a backup: migration tags, the explicit owner evidence, the catalog rows needed to
 * resolve titles and videos, and the two per-profile preference tables. `null` means the file could not be opened.
 */
export function readAdoptionSourceCatalog(path: string, owners: readonly AdoptionSourceOwner[]): AdoptionSourceCatalog | null {
	const profileIds = [...new Set(owners.flatMap((owner) => owner.sourceProfileIds))].filter((id) => id.length > 0);

	return readBackupDatabase(path, (db) => {
		const evidence: AdoptionSourceOwnerEvidence[] = owners.map((owner) => ({
			sourceUserId: owner.sourceUserId,
			hasUser: existsBy(db, usersTable, userIdColumn, owner.sourceUserId),
			hasAccount: existsBy(db, accountsTable, accountUserIdColumn, owner.sourceUserId),
			profiles: owner.sourceProfileIds.map((profileId) => {
				const row = db
					.query<{ id: string; userId: string }, [string]>(
						`SELECT ${profileIdColumn} AS id, ${profileUserIdColumn} AS userId FROM ${profilesTable} WHERE ${profileIdColumn} = ?`,
					)
					.get(profileId);

				return { id: profileId, userId: row?.userId ?? "" };
			}),
		}));

		const metadata = new Map<string, string>();
		for (const row of db
			.query<{ id: string; stableKey: string }, []>(
				`SELECT ${metadataIdColumn} AS id, ${stableKeyColumn} AS stableKey FROM ${metadataTable}`,
			)
			.all()) {
			metadata.set(row.id, row.stableKey);
		}

		const mediaFiles = new Map<string, AdoptionSourceMediaFile>();
		for (const row of db
			.query<AdoptionSourceMediaFile, []>(
				`SELECT ${mediaFileIdColumn} AS id, ${filePathColumn} AS filePath, ${sizeColumn} AS size, ${sourceMtimeMsColumn} AS sourceMtimeMs, ${mediaMetadataIdColumn} AS metadataId FROM ${mediaFilesTable}`,
			)
			.all()) {
			mediaFiles.set(row.id, row);
		}

		const streamPrefs = readProfileScopedRows<AdoptionSourceStreamPref>(
			db,
			profileIds,
			streamPrefsTable,
			streamPrefsProfileColumn,
			`${streamPrefsProfileColumn} AS profileId, ${streamPrefsMetadataColumn} AS metadataId, ${streamPrefsAudioColumn} AS audioLanguage, ${streamPrefsSubtitleColumn} AS subtitleLanguage`,
		);
		const preferenceOverrides = readProfileScopedRows<AdoptionSourcePreferenceOverride>(
			db,
			profileIds,
			preferenceOverridesTable,
			overrideProfileColumn,
			`${overrideProfileColumn} AS profileId, ${overrideKeyColumn} AS key, ${overrideValueColumn} AS value`,
		);

		return { migrationTags: readMigrationTags(db), owners: evidence, metadata, mediaFiles, streamPrefs, preferenceOverrides };
	});
}

/**
 * One keyset page of an id-bearing user-data table. The caller drives the cursor, so the backup is opened for a
 * bounded read per page and no full history table is ever materialised in memory.
 */
export function readAdoptionSourcePage(
	path: string,
	sourceProfileIds: readonly string[],
	kind: AdoptionSourcePagedKind,
	cursor: string | null,
	limit: number,
): AdoptionSourcePage | null {
	if (sourceProfileIds.length === 0) return { rows: [], nextCursor: null };

	const spec = pagedTables[kind];
	const scopedProfileIds = [...new Set(sourceProfileIds)].filter((id) => id.length > 0);
	if (scopedProfileIds.length === 0) return { rows: [], nextCursor: null };

	return readBackupDatabase(path, (db) => {
		const rows = db
			.query<Record<string, unknown>, string[]>(
				`SELECT ${spec.select} FROM ${spec.table} WHERE ${spec.profileIdColumn} IN (${placeholders(scopedProfileIds.length)}) AND ${spec.idColumn} > ? ORDER BY ${spec.idColumn} LIMIT ?`,
			)
			.all(...scopedProfileIds, cursor ?? "", String(limit));

		const lastId = rows.at(-1)?.id;
		const nextCursor = rows.length === limit && typeof lastId === "string" ? lastId : null;

		return { rows: rows.map((row) => spec.mapRow(row)), nextCursor };
	});
}
