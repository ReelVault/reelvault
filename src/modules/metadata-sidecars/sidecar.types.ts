import type { MetadataStorageMode, SidecarFlavor } from "@reelvault/sdk/common";
import type { ExternalIdentifiers } from "@reelvault/sdk/plugin";

export type SidecarMediaKind = "movie" | "series" | "season" | "episode";

/** Target dialect for written sidecars. Kodi's NFO format is the one Plex and
 * Jellyfin also read, so a single non-native flavor covers them all. */
export type { SidecarFlavor };

export interface SidecarArtworkReference {
	readonly path: string;
}

export interface SidecarArtwork {
	readonly poster?: SidecarArtworkReference | undefined;
	readonly backdrop?: SidecarArtworkReference | undefined;
	readonly thumbnail?: SidecarArtworkReference | undefined;
}

interface SidecarCastMember {
	readonly name: string;
	readonly character?: string | undefined;
	readonly order?: number | undefined;
}

interface SidecarCrewMember {
	readonly name: string;
	readonly job: string;
}

export interface SidecarRating {
	readonly source: string;
	readonly value: number;
	readonly voteCount?: number | undefined;
}

export interface CanonicalSidecarDocument {
	readonly mediaKind: SidecarMediaKind;
	readonly identifiers: ExternalIdentifiers;
	readonly title?: string | undefined;
	readonly originalTitle?: string | undefined;
	readonly year?: number | undefined;
	readonly releaseDate?: string | undefined;
	readonly overview?: string | undefined;
	readonly tagline?: string | undefined;
	readonly status?: string | undefined;
	readonly genres?: readonly string[] | undefined;
	readonly cast?: readonly SidecarCastMember[] | undefined;
	readonly ratings?: readonly SidecarRating[] | undefined;
	readonly runtimeMinutes?: number | undefined;
	readonly providerSnapshot?: unknown;
	readonly artwork: SidecarArtwork;
}

export interface SidecarSnapshotDocument {
	readonly reelvaultSchemaVersion: number;
	readonly title: string;
	readonly originalTitle?: string | undefined;
	readonly releaseDate?: string | undefined;
	readonly year?: number | undefined;
	readonly overview?: string | undefined;
	readonly tagline?: string | undefined;
	readonly status?: string | undefined;
	/** Season/episode placement — required by the Kodi dialect for `<season>` and `<episodedetails>`. */
	readonly seasonNumber?: number | undefined;
	readonly episodeNumber?: number | undefined;
	readonly identifiers: ExternalIdentifiers;
	readonly genres: readonly string[];
	readonly keywords: readonly string[];
	readonly collection?: string | undefined;
	readonly productionCompanies: readonly string[];
	readonly cast: readonly SidecarCastMember[];
	readonly crew: readonly SidecarCrewMember[];
	readonly ratings: readonly SidecarRating[];
}

export interface SidecarFormatInput {
	readonly documentPath: string;
	readonly content?: string | undefined;
}

/** Write rules for an administrative rebuild or one-off save. Normal saves leave them unset. */
export interface SidecarWritePolicy {
	/** Keep the target byte-for-byte when it already exists. */
	readonly noOverwrite?: boolean | undefined;
	/** Copy the previous target to `<path>.bak` when its bytes are actually replaced. */
	readonly backupExisting?: boolean | undefined;
}

export interface SidecarFormatOutput {
	readonly documentPath: string;
	readonly document: SidecarSnapshotDocument;
	readonly policy?: SidecarWritePolicy | undefined;
}

export interface SidecarWriteResult {
	readonly documentPath: string;
	readonly writtenFiles: readonly string[];
}

export interface SidecarSnapshotResolver {
	metadata(metadataId: string): Promise<SidecarSnapshotDocument>;
	season(seasonId: string): Promise<SidecarSnapshotDocument>;
	episode(episodeId: string): Promise<SidecarSnapshotDocument>;
}

export interface SidecarMetadataWriter {
	saveMovie(input: {
		metadataId: string;
		movieDirectory: string;
		flavor?: SidecarFlavor | undefined;
		policy?: SidecarWritePolicy | undefined;
	}): Promise<SidecarWriteResult>;
	saveSeries(input: {
		metadataId: string;
		seriesDirectory: string;
		flavor?: SidecarFlavor | undefined;
		policy?: SidecarWritePolicy | undefined;
	}): Promise<SidecarWriteResult>;
	saveSeason(input: {
		seasonId: string;
		seasonDirectory: string;
		seasonNumber: number;
		flavor?: SidecarFlavor | undefined;
		/** Prebuilt snapshot — spares the writer a re-fetch of the already-loaded row. */
		snapshot?: SidecarSnapshotDocument | undefined;
		policy?: SidecarWritePolicy | undefined;
	}): Promise<SidecarWriteResult>;
	saveEpisode(input: {
		episodeId: string;
		episodeDirectory: string;
		videoBaseName: string;
		flavor?: SidecarFlavor | undefined;
		/** Prebuilt snapshot — spares the writer a re-fetch of the already-loaded row. */
		snapshot?: SidecarSnapshotDocument | undefined;
		policy?: SidecarWritePolicy | undefined;
	}): Promise<SidecarWriteResult>;
}

/** Options shared by an administrative sidecar rebuild and a manual single-title save. */
export interface SidecarSaveOptions {
	readonly policy?: SidecarWritePolicy | undefined;
	/** A rebuild regenerates documents from the database; exported artwork is left alone. */
	readonly skipArtwork?: boolean | undefined;
	/** Offline rebuilds have no media on disk, so create the derived sidecar folders. */
	readonly ensureDirectories?: boolean | undefined;
}

/** Outcome of one `saveLibraryMedia` run, counted per document write. */
export interface SidecarSaveSummary {
	written: number;
	skipped: number;
}

export type SidecarDocumentReader = (documentPath: string) => Promise<CanonicalSidecarDocument | null>;

/** The library a sidecar is written for: its storage mode per root and its target dialect. */
export interface SidecarStorageLibrary {
	metadataStorageMode: MetadataStorageMode;
	/** Target NFO dialect; libraries predate the field, so treat missing as the native flavor. */
	sidecarFlavor?: SidecarFlavor | null;
	paths: Array<{ path: string; metadataStorageMode: MetadataStorageMode | null }>;
}

export interface SidecarStorageMediaFile {
	filePath: string;
	metadataId: string;
	movieId: string | null;
	episodeId: string | null;
}

export interface SidecarEpisodeRecord {
	id: string;
	seasonId: string;
	title?: string | null | undefined;
	episodeNumber: number;
	airDate?: string | null | undefined;
	overview?: string | null | undefined;
	imageId?: string | null | undefined;
}

export interface SidecarSeasonRecord {
	id: string;
	seasonNumber: number;
	name?: string | null | undefined;
	airDate?: string | null | undefined;
	overview?: string | null | undefined;
	status?: string | null | undefined;
	imageId?: string | null | undefined;
}
