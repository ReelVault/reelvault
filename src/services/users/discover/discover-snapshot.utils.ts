import { type DiscoverResponse, DiscoverResponseSchema } from "@reelvault/sdk/common";
import { FormatRegistry } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import { createHash } from "@/utils/crypto/crypto.utils";
import { isRecord } from "@/utils/types/type.utils";

import { DISCOVER_SNAPSHOT_VERSION, type DiscoverSnapshotFile, type DiscoverView } from "./discover-snapshot.types";

// The SDK wire-timestamp format, registered for raw `Value.Check` calls outside Elysia.
const WIRE_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
FormatRegistry.Set("date-time", (value: string) => WIRE_TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value)));

const DATE_TAG = "__rvDiscoverDate";
/** A serialized view occupies roughly three times its JSON bytes once parsed into objects and Dates. */
export const MEMORY_HEAP_FACTOR = 3;

/** What a read of one snapshot file produced: a validated view, or the reason it is a miss. */
export type DiscoverSnapshotRead =
	| { status: "ok"; view: DiscoverView; generatedAt: number; dirty: boolean; weight: number }
	| { status: "checksum-mismatch" }
	| { status: "missing" };

/** The read worker's input: one envelope to validate, tagged so a late reply can be matched to its request. */
export interface DiscoverSnapshotWorkerRequest {
	id: number;
	raw: string;
	profileId: string;
}

/** The read worker's reply, exactly the validated read the synchronous fallback produces. */
export interface DiscoverSnapshotWorkerResponse {
	id: number;
	read: DiscoverSnapshotRead;
}

/**
 * Dates stay Dates across a JSON round-trip. `JSON.stringify` calls `toJSON`
 * before the replacer, so the Date is read from the holder rather than `value`.
 */
function dateReplacer(this: Record<string, unknown>, key: string, value: unknown): unknown {
	const original = this[key];

	return original instanceof Date ? { [DATE_TAG]: original.toISOString() } : value;
}

function dateReviver(_key: string, value: unknown): unknown {
	if (isRecord(value) && typeof value[DATE_TAG] === "string") return new Date(value[DATE_TAG]);

	return value;
}

/** One canonical string serves both the checksum and the verification on read. */
export function serializeView(view: DiscoverView): string {
	return JSON.stringify(view, dateReplacer);
}

export function weighDiscoverSnapshot(view: DiscoverView): number {
	return Buffer.byteLength(serializeView(view), "utf8") * MEMORY_HEAP_FACTOR;
}

/** Stored rows were built with the badge call-outs, but the SDK response schema does not type them; older files may omit them, so they default to null. */
function withBadges(rows: DiscoverResponse["recentlyAddedMovies"]): DiscoverView["recentlyAddedMovies"] {
	return rows.map((row) => ({
		...row,
		latestMediaCreatedAt: "latestMediaCreatedAt" in row && typeof row.latestMediaCreatedAt === "string" ? row.latestMediaCreatedAt : null,
		newContent: "newContent" in row && (row.newContent === "title" || row.newContent === "episodes") ? row.newContent : null,
	}));
}

function toDiscoverView(view: DiscoverResponse): DiscoverView {
	return {
		...view,
		recentlyAddedMovies: withBadges(view.recentlyAddedMovies),
		recentlyAddedShows: withBadges(view.recentlyAddedShows),
		recommendations: withBadges(view.recommendations),
		recommendedMovies: view.recommendedMovies === undefined ? undefined : withBadges(view.recommendedMovies),
		recommendedShows: view.recommendedShows === undefined ? undefined : withBadges(view.recommendedShows),
		trending: withBadges(view.trending),
	};
}

function parseSnapshotFile(raw: string, profileId: string): DiscoverSnapshotFile | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw, dateReviver);
	} catch {
		return null;
	}
	if (!isRecord(parsed)) return null;
	if (parsed.version !== DISCOVER_SNAPSHOT_VERSION || parsed.profileId !== profileId) return null;
	if (typeof parsed.generatedAt !== "string" || typeof parsed.checksum !== "string") return null;
	if (typeof parsed.dirty !== "boolean" || !Value.Check(DiscoverResponseSchema, parsed.view)) return null;

	const generatedAt = Date.parse(parsed.generatedAt);
	if (!Number.isFinite(generatedAt)) return null;

	return {
		version: DISCOVER_SNAPSHOT_VERSION,
		profileId,
		generatedAt: parsed.generatedAt,
		checksum: parsed.checksum,
		dirty: parsed.dirty,
		view: parsed.view,
	};
}

/**
 * Validates one raw snapshot envelope end to end: parse, schema check, badge
 * mapping, re-serialization and checksum verification. This is the whole
 * read path, so the store can run it in a worker or inline with the same result.
 */
export function readDiscoverSnapshot(raw: string, profileId: string): DiscoverSnapshotRead {
	const file = parseSnapshotFile(raw, profileId);
	if (!file) return { status: "missing" };

	const view = toDiscoverView(file.view);
	const generatedAt = Date.parse(file.generatedAt);
	const viewJson = serializeView(view);
	if (createHash("sha256").update(viewJson).digest("hex") !== file.checksum) return { status: "checksum-mismatch" };

	return {
		status: "ok",
		view,
		generatedAt,
		dirty: file.dirty,
		weight: Buffer.byteLength(viewJson, "utf8") * MEMORY_HEAP_FACTOR,
	};
}
