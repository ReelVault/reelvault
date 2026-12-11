// awaits: sequential-file — the fixture inserts build on rows created by the statements before them
import { join } from "node:path";
import { DatabaseFactory, MIGRATIONS_TABLE_NAME } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import { writeBackupManifest } from "@/services/admin/database/backup-manifest.utils";

export const BACKUP_SOURCE_USER = "source-user";
export const BACKUP_SOURCE_PROFILE = "source-profile";
export const BACKUP_METADATA_ID = "source-meta";
export const BACKUP_STABLE_KEY = "title-stable-key";
export const BACKUP_MEDIA_ID = "source-media";
export const BACKUP_FILE_PATH = "/old/media/episode.mkv";
export const BACKUP_SIZE = 1234;
export const BACKUP_MTIME = 1700000000000;
export const BACKUP_WATCHED_AT = 1700000000;
export const BACKUP_RATING_ID = "source-rating";
export const BACKUP_WATCHLIST_ID = "source-watchlist";
export const BACKUP_HISTORY_ID = "source-history";
export const BACKUP_PROGRESS_ID = "source-progress";

export interface AdoptionBackupOptions {
	readonly sourceUserId?: string | undefined;
	readonly sourceProfileId?: string | undefined;
	/** A profile owned by someone else is explicit evidence that must be refused. */
	readonly profileUserId?: string | undefined;
	readonly stableKey?: string | undefined;
	readonly filePath?: string | undefined;
	readonly size?: number | undefined;
	readonly sourceMtimeMs?: number | undefined;
	readonly preferenceKey?: string | undefined;
	readonly includeRating?: boolean | undefined;
	readonly includePreferenceOverride?: boolean | undefined;
	readonly extraMigrationTag?: string | undefined;
}

type BackupClient = ReturnType<DatabaseFactory["getClient"]>;

interface BackupFixture {
	readonly client: BackupClient;
	readonly factory: DatabaseFactory;
	readonly sourceUserId: string;
	readonly sourceProfileId: string;
	readonly stableKey: string;
	readonly filePath: string;
	readonly size: number;
	readonly sourceMtimeMs: number;
	readonly preferenceKey: string;
	readonly profileUserId?: string | undefined;
	readonly includeRating?: boolean | undefined;
	readonly includePreferenceOverride?: boolean | undefined;
	readonly extraMigrationTag?: string | undefined;
	readonly now: Date;
}

async function seedOwnerAndCatalog(fixture: BackupFixture): Promise<void> {
	const { client, factory, sourceUserId, sourceProfileId, stableKey, filePath, size, sourceMtimeMs, now } = fixture;
	const profileUserId = fixture.profileUserId ?? sourceUserId;

	if (profileUserId !== sourceUserId) {
		await client.insert(schema.users).values({
			id: profileUserId,
			name: "Unrelated user",
			email: `${profileUserId}@example.com`,
			emailVerified: true,
			createdAt: now,
			updatedAt: now,
		});
	}
	await client.insert(schema.users).values({
		id: sourceUserId,
		name: "Source user",
		email: `${sourceUserId}@example.com`,
		emailVerified: true,
		createdAt: now,
		updatedAt: now,
	});
	await client.insert(schema.accounts).values({
		id: "source-account",
		userId: sourceUserId,
		accountId: sourceUserId,
		providerId: "credential",
		createdAt: now,
		updatedAt: now,
	});
	await client.insert(schema.profiles).values({
		id: sourceProfileId,
		userId: profileUserId,
		name: "Source profile",
		createdAt: now,
		updatedAt: now,
	});
	await client.insert(schema.metadata).values({
		id: BACKUP_METADATA_ID,
		stableKey,
		title: "Source title",
		type: "movie",
		releaseDate: "2020-01-01",
		createdAt: now,
		updatedAt: now,
	});
	await client.insert(schema.libraries).values({ id: "source-library", name: "Movies", type: "movies" });
	await client.insert(schema.movies).values({ id: "source-movie", stableKey, metadataId: BACKUP_METADATA_ID });
	await client.insert(schema.mediaFiles).values({
		id: BACKUP_MEDIA_ID,
		libraryId: "source-library",
		metadataId: BACKUP_METADATA_ID,
		movieId: "source-movie",
		filePath,
		fileName: filePath.slice(filePath.lastIndexOf("/") + 1),
		size,
		sourceMtimeMs,
		createdAt: now,
		updatedAt: now,
	});

	if (fixture.extraMigrationTag) {
		factory.sqlite.run(`INSERT INTO ${MIGRATIONS_TABLE_NAME} (hash, name, created_at) VALUES (?, ?, ?)`, [
			"future-migration-hash",
			fixture.extraMigrationTag,
			Date.now(),
		]);
	}
}

async function seedUserData(fixture: BackupFixture): Promise<void> {
	const { client, sourceProfileId, preferenceKey, now } = fixture;

	if (fixture.includeRating !== false) {
		await client.insert(schema.userRatings).values({
			id: BACKUP_RATING_ID,
			profileId: sourceProfileId,
			metadataId: BACKUP_METADATA_ID,
			rating: 2,
			ratingValue: 9,
			createdAt: now,
			updatedAt: now,
		});
	}
	await client.insert(schema.watchlist).values({
		id: BACKUP_WATCHLIST_ID,
		profileId: sourceProfileId,
		metadataId: BACKUP_METADATA_ID,
		createdAt: now,
		updatedAt: now,
	});
	await client.insert(schema.watchedHistory).values({
		id: BACKUP_HISTORY_ID,
		profileId: sourceProfileId,
		mediaFileId: BACKUP_MEDIA_ID,
		durationWatched: 120,
		isFullWatch: true,
		isManual: true,
		watchedAt: new Date(BACKUP_WATCHED_AT * 1000),
		createdAt: now,
		updatedAt: now,
	});
	await client.insert(schema.playbackProgress).values({
		id: BACKUP_PROGRESS_ID,
		profileId: sourceProfileId,
		mediaFileId: BACKUP_MEDIA_ID,
		position: 30,
		duration: 100,
		completed: false,
		createdAt: now,
		updatedAt: now,
	});
	await client.insert(schema.profileStreamPrefs).values({
		profileId: sourceProfileId,
		metadataId: BACKUP_METADATA_ID,
		audioLanguage: "en",
		subtitleLanguage: "fr",
		createdAt: now,
		updatedAt: now,
	});
	if (fixture.includePreferenceOverride !== false) {
		await client.insert(schema.profilePreferenceOverrides).values({
			profileId: sourceProfileId,
			key: preferenceKey,
			value: "true",
			createdAt: now,
			updatedAt: now,
		});
	}
}

/** A small, real migrated SQLite backup with explicit owner evidence and one row of each adoptable kind. */
export async function createAdoptionBackup(dir: string, options: AdoptionBackupOptions = {}): Promise<string> {
	const path = join(dir, "adoption-backup.sqlite");
	const factory = new DatabaseFactory(path);
	factory.migrate();

	const fixture: BackupFixture = {
		client: factory.getClient(),
		factory,
		sourceUserId: options.sourceUserId ?? BACKUP_SOURCE_USER,
		sourceProfileId: options.sourceProfileId ?? BACKUP_SOURCE_PROFILE,
		profileUserId: options.profileUserId,
		stableKey: options.stableKey ?? BACKUP_STABLE_KEY,
		filePath: options.filePath ?? BACKUP_FILE_PATH,
		size: options.size ?? BACKUP_SIZE,
		sourceMtimeMs: options.sourceMtimeMs ?? BACKUP_MTIME,
		preferenceKey: options.preferenceKey ?? "autoplay",
		includeRating: options.includeRating,
		includePreferenceOverride: options.includePreferenceOverride,
		extraMigrationTag: options.extraMigrationTag,
		now: new Date(),
	};
	await seedOwnerAndCatalog(fixture);
	await seedUserData(fixture);
	factory.shutdown();

	const migrationTags = databaseMaintenanceRepository.getBackupMigrationTags(path) ?? [];
	await writeBackupManifest(path, { migrationTags });

	return path;
}
