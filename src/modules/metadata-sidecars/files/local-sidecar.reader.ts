import { dirname } from "node:path";

import type { ExternalIdentifiers } from "@reelvault/sdk/plugin";

import { metadataSidecarsService } from "@/modules/metadata-sidecars/metadata-sidecars.service";
import type { CanonicalSidecarDocument, SidecarArtworkReference } from "@/modules/metadata-sidecars/sidecar.types";
import { createConfinedRealPathResolver } from "@/utils/filesystem/path.utils";

import { type LocalNfoChain, type LocalNfoLookupOptions, locateLocalNfoChain } from "./local-nfo.locator";
import { invalidateSidecarDocumentCache, readCachedSidecarDocument } from "./local-sidecar-document.cache";

export { invalidateSidecarDocumentCache };

/**
 * Identity + descriptive payload distilled from the NFO documents next to a
 * video file. `posterPath`/`backdropPath`/season/episode artwork are LOCAL
 * absolute paths — the image pipeline accepts them alongside provider URLs.
 */
export interface SidecarMetadataHint {
	readonly identifiers: ExternalIdentifiers;
	readonly title?: string | undefined;
	readonly originalTitle?: string | undefined;
	readonly year?: number | undefined;
	readonly releaseDate?: string | undefined;
	readonly overview?: string | undefined;
	readonly posterPath?: string | undefined;
	readonly backdropPath?: string | undefined;
	readonly genres?: readonly string[] | undefined;
	readonly seasonName?: string | undefined;
	readonly seasonPosterPath?: string | undefined;
	readonly episodeName?: string | undefined;
	readonly episodeThumbnailPath?: string | undefined;
}

/**
 * Reads the NFO chain for a video file (sidecar-first import). Returns
 * undefined when the file has no sidecar documents — callers must fall back
 * to filename-parsed identity.
 */
export async function readSidecarMetadataHint(
	videoPath: string,
	kind: "movie" | "tv_show",
	options?: LocalNfoLookupOptions,
): Promise<SidecarMetadataHint | undefined> {
	const chain = await locateLocalNfoChain(videoPath, kind, options);

	if (kind === "movie") return await readMovieHint(chain);

	return await readSeriesHint(chain);
}

/**
 * Artwork named by an NFO resolves through its real path and must stay inside the
 * document's own directory: the mapper's lexical check refuses `../` but a symlink
 * planted beside the NFO could still point the image import outside the library.
 */
async function confineDocumentArtwork(documentPath: string, document: CanonicalSidecarDocument): Promise<CanonicalSidecarDocument> {
	const { poster, backdrop, thumbnail } = document.artwork;
	if (!(poster || backdrop || thumbnail)) return document;

	const confine = createConfinedRealPathResolver([dirname(documentPath)]);
	const confinedReference = async (reference: SidecarArtworkReference | undefined): Promise<SidecarArtworkReference | undefined> => {
		if (!reference) return undefined;
		const real = await confine(reference.path);

		return real.status === "confined" ? { path: real.path } : undefined;
	};
	const [confinedPoster, confinedBackdrop, confinedThumbnail] = await Promise.all([
		confinedReference(poster),
		confinedReference(backdrop),
		confinedReference(thumbnail),
	]);

	return { ...document, artwork: { poster: confinedPoster, backdrop: confinedBackdrop, thumbnail: confinedThumbnail } };
}

/** Reads one chain document when the chain declares it. */
async function readIfPresent(documentPath: string | undefined): Promise<CanonicalSidecarDocument | undefined> {
	if (!documentPath) return undefined;

	const document = await readDocument(documentPath);
	if (!document) return undefined;

	return await confineDocumentArtwork(documentPath, document);
}

/** Fields a movie and a series document share, mapped once. */
type SharedHint = Pick<
	SidecarMetadataHint,
	"identifiers" | "title" | "originalTitle" | "year" | "releaseDate" | "overview" | "posterPath" | "backdropPath" | "genres"
>;

function documentHint(document: CanonicalSidecarDocument | undefined, identifiers: ExternalIdentifiers = {}): SharedHint {
	return {
		identifiers: document?.identifiers ?? identifiers,
		title: document?.title,
		originalTitle: document?.originalTitle,
		year: document?.year,
		releaseDate: document?.releaseDate,
		overview: document?.overview,
		posterPath: document?.artwork.poster?.path,
		backdropPath: document?.artwork.backdrop?.path,
		genres: document?.genres,
	};
}

async function readMovieHint(chain: LocalNfoChain): Promise<SidecarMetadataHint | undefined> {
	const document = await readIfPresent(chain.movieDocument);
	if (!document) return undefined;

	return documentHint(document);
}

interface SeriesDocuments {
	primary: CanonicalSidecarDocument | undefined;
	season: CanonicalSidecarDocument | undefined;
	episode: CanonicalSidecarDocument | undefined;
}

/** Series, season and episode documents of one chain, read together; series wins over season. */
async function readSeriesDocuments(chain: LocalNfoChain): Promise<SeriesDocuments> {
	const [series, season, episode] = await Promise.all([
		readIfPresent(chain.seriesDocument),
		readIfPresent(chain.seasonDocument),
		readIfPresent(chain.episodeDocument),
	]);

	return { primary: series ?? season, season, episode };
}

async function readSeriesHint(chain: LocalNfoChain): Promise<SidecarMetadataHint | undefined> {
	const { primary, season, episode } = await readSeriesDocuments(chain);
	if (!(primary || episode)) return undefined;

	return {
		...documentHint(primary, episode?.identifiers),
		seasonName: season?.title,
		seasonPosterPath: season?.artwork.poster?.path,
		episodeName: episode?.title,
		episodeThumbnailPath: episode?.artwork.thumbnail?.path,
	};
}

async function readDocument(documentPath: string): Promise<CanonicalSidecarDocument | undefined> {
	return await readCachedSidecarDocument(documentPath, () => metadataSidecarsService.readDocument(documentPath));
}
