import type { DefinedPage } from "@/integrations/drizzle-orm/query/pagination.utils";

/** The sidecar families ReelVault manages next to library media. */
export type OrphanSidecarType = "nfo" | "subtitle" | "artwork";

export type OrphanSidecarAction = "delete" | "move" | "export";

/** Actions every admin caller gets on an orphan; the route itself is admin-only. */
export const ORPHAN_SIDECAR_ACTIONS: OrphanSidecarAction[] = ["delete", "move", "export"];

export interface OrphanSidecarEntry {
	/** Path relative to the library root, with `/` separators. */
	path: string;
	type: OrphanSidecarType;
	size: number;
	modifiedAt: string;
	library: { id: string; name: string };
	actions: OrphanSidecarAction[];
}

export type OrphanSidecarSortField = "path" | "type" | "size" | "modifiedAt" | "library";

/** The shared list-query envelope: paging, projection, filters and sorting. */
export interface OrphanSidecarsQuery {
	page?: number | undefined;
	limit?: number | undefined;
	fields?: string | undefined;
	libraryId?: string | undefined;
	type?: OrphanSidecarType | undefined;
	q?: string | undefined;
	sortBy?: OrphanSidecarSortField | undefined;
	sortOrder?: "asc" | "desc" | undefined;
}

export type OrphanSidecarsPage = DefinedPage<OrphanSidecarEntry>;

/** Internal record: absolute paths stay server-side, only the relative path is exposed. */
export interface OrphanSidecarRecord {
	relativePath: string;
	absolutePath: string;
	type: OrphanSidecarType;
	size: number;
	modifiedAtMs: number;
	libraryId: string;
	libraryName: string;
	libraryRoot: string;
}

export interface OrphanSidecarTargetRequest {
	libraryId: string;
	paths: string[];
}

export interface OrphanSidecarsExport extends OrphanSidecarsQuery {
	format?: "json" | undefined;
}
