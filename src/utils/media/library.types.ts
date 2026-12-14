import type { CreateLibrary, LibraryConfiguration, LibraryFilters, LibraryWithRelations, UpdateLibrary } from "@reelvault/sdk/common";

/**
 * Library types the server accepts. The SDK contract predates local videos, so
 * the wider input types live here until the contract is published.
 */
export type LocalLibraryType = "movies" | "tv_shows" | "local_videos";

export type LocalCreateLibrary = Omit<CreateLibrary, "type"> & {
	type: LocalLibraryType;
	scanTimeoutMinutes?: number | null | undefined;
	trickplayStorageMode?: CreateLibrary["trickplayStorageMode"];
};

export type LocalUpdateLibrary = Omit<UpdateLibrary, "type"> & {
	type?: LocalLibraryType | undefined;
	scanTimeoutMinutes?: number | null | undefined;
	trickplayStorageMode?: UpdateLibrary["trickplayStorageMode"];
};

export type LocalLibraryFilters = Omit<LibraryFilters, "type"> & { type?: LocalLibraryType | undefined };

/** The stored library DTO: the SDK union predates local videos. Administrator scan/storage/provider policy rides flat here (the stored columns); routes nest it under `configuration` for admins only. */
export type LocalLibraryWithRelations = Omit<LibraryWithRelations, "type"> & {
	type: LocalLibraryType;
	scanTimeoutMinutes: number | null;
} & LibraryConfiguration;
