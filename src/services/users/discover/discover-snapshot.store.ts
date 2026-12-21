import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { type DiscoverResponse, DiscoverResponseSchema } from "@reelvault/sdk/common";
import { FormatRegistry } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import { serverConfig } from "@/config/server/server.config";
import { HOUR } from "@/config/server/server.constants";
import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { createHash } from "@/utils/crypto/crypto.utils";
import { createDirectory, directoryExists } from "@/utils/filesystem/directory.utils";
import { writeFileAtomic } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isRecord } from "@/utils/types/type.utils";

import {
	DISCOVER_SNAPSHOT_INACTIVE_TTL_MS,
	DISCOVER_SNAPSHOT_MAX_BYTES,
	DISCOVER_SNAPSHOT_PREFIX,
	DISCOVER_SNAPSHOT_SWEEP_MAX_ENTRIES,
	DISCOVER_SNAPSHOT_VERSION,
	type DiscoverSnapshot,
	type DiscoverSnapshotFile,
	type DiscoverView,
} from "./discover-snapshot.types";

// The SDK wire-timestamp format, registered for raw `Value.Check` calls outside Elysia.
const WIRE_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
FormatRegistry.Set("date-time", (value: string) => WIRE_TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value)));

const DATE_TAG = "__rvDiscoverDate";
/** A serialized view occupies roughly three times its JSON bytes once parsed into objects and Dates. */
const MEMORY_HEAP_FACTOR = 3;

export function weighDiscoverSnapshot(view: DiscoverView): number {
	return Buffer.byteLength(serializeView(view), "utf8") * MEMORY_HEAP_FACTOR;
}
const SHRINK_LIMITS = [25, 10, 5, 1] as const;

export function snapshotCacheBudgets(resources: Pick<SystemResourcesService, "getRamScaled">): { maxWeight: number; maxSize: number } {
	return {
		// 2 MiB per GiB: 4 MiB at 2 GiB, 16 MiB at 8 GiB and above.
		maxWeight: resources.getRamScaled(2 * MIB, 4 * MIB, 16 * MIB),
		maxSize: resources.getRamScaled(1, 4, 16),
	};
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
function serializeView(view: DiscoverView): string {
	return JSON.stringify(view, dateReplacer);
}

/**
 * Encodes one candidate from a single serialization: the checksum and the
 * heap weight reuse the string embedded in the envelope body. Concatenating
 * the JSON-stringified envelope fields around it, in literal order, is
 * byte-identical to `JSON.stringify(envelope, dateReplacer)`.
 */
function encodeSnapshotCandidate(
	profileId: string,
	candidate: DiscoverView,
	dirty: boolean,
	generatedAt: number,
): { body: string; checksum: string; weight: number } {
	const viewJson = serializeView(candidate);
	const checksum = createHash("sha256").update(viewJson).digest("hex");
	const body =
		`{"version":${JSON.stringify(DISCOVER_SNAPSHOT_VERSION)},` +
		`"profileId":${JSON.stringify(profileId)},` +
		`"generatedAt":${JSON.stringify(new Date(generatedAt).toISOString())},` +
		`"checksum":${JSON.stringify(checksum)},` +
		`"dirty":${JSON.stringify(dirty)},` +
		`"view":${viewJson}}`;
	const weight = Buffer.byteLength(viewJson, "utf8") * MEMORY_HEAP_FACTOR;

	return { body, checksum, weight };
}

function truncateView(view: DiscoverView, limit: number): DiscoverView {
	const recommendations = view.recommendations.slice(0, limit);
	const recommendedMovies = (view.recommendedMovies ?? []).slice(0, limit);
	const recommendedShows = (view.recommendedShows ?? []).slice(0, limit);
	const servedIds = new Set([...recommendations, ...recommendedMovies, ...recommendedShows].map((item) => item.id));

	return {
		recentlyAddedMovies: view.recentlyAddedMovies.slice(0, limit),
		recentlyAddedShows: view.recentlyAddedShows.slice(0, limit),
		recommendations,
		recommendedMovies,
		recommendedShows,
		recommendationReasons: (view.recommendationReasons ?? []).filter((reason) => servedIds.has(reason.metadataId)).slice(0, limit),
		trending: view.trending.slice(0, limit),
	};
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
 * Bounded on-disk and in-memory cache of full-size Discover views. Disk files are
 * versioned, checksummed and capped at 1 MiB; a torn or corrupt file is a miss,
 * never a request failure. Staleness is a flag, not a deletion, so invalidation
 * never blocks a write path with filesystem work.
 */
export interface DiscoverSnapshotStoreOptions {
	readonly resources?: Pick<SystemResourcesService, "getRamScaled">;
	readonly maxWeight?: number;
	readonly maxSize?: number;
}

export class DiscoverSnapshotStore {
	private readonly logger = createLogger("DiscoverSnapshotStore");
	private readonly memory: MemoryCache<{ view: DiscoverView; generatedAt: number; weight: number }>;
	private readonly staleProfiles = new Set<string>();
	private allProfilesDirty = false;
	private directoryProvider: () => string;

	constructor(directoryProvider: () => string = () => serverConfig.paths.cache, options: DiscoverSnapshotStoreOptions = {}) {
		this.directoryProvider = directoryProvider;
		const budgets = snapshotCacheBudgets(options.resources ?? systemResourcesService);
		this.memory = new MemoryCache<{ view: DiscoverView; generatedAt: number; weight: number }>({
			ttlMs: DISCOVER_SNAPSHOT_INACTIVE_TTL_MS,
			sweepIntervalMs: HOUR,
			maxSize: options.maxSize ?? budgets.maxSize,
			maxWeight: options.maxWeight ?? budgets.maxWeight,
			weigh: (value) => value.weight,
			name: "discover.snapshots",
		});
	}

	/** Test seam: point the singleton at an isolated directory without touching global settings. */
	setDirectory(directoryProvider: () => string): void {
		this.directoryProvider = directoryProvider;
	}

	/** Memory → disk lookup. A missing or corrupt disk file is reported as a miss. */
	async get(profileId: string): Promise<DiscoverSnapshot | null> {
		const cached = this.memory.get(profileId);
		if (cached) return { view: cached.view, generatedAt: cached.generatedAt, stale: this.isStale(profileId, cached.generatedAt) };

		const file = parseSnapshotFile(await this.readDisk(profileId), profileId);
		if (!file) return null;

		const view = toDiscoverView(file.view);

		const generatedAt = Date.parse(file.generatedAt);
		const viewJson = serializeView(view);
		if (createHash("sha256").update(viewJson).digest("hex") !== file.checksum) {
			this.logger.warn("Discover snapshot checksum mismatch — rebuilding", { profileId });

			return null;
		}

		const weight = Buffer.byteLength(viewJson, "utf8") * MEMORY_HEAP_FACTOR;
		this.memory.set(profileId, { view, generatedAt, weight });

		return { view, generatedAt, stale: file.dirty || this.isStale(profileId, generatedAt) };
	}

	/** Writes via a temp file and atomic rename, then warms the in-memory LRU. */
	async put(profileId: string, view: DiscoverView, dirty = false, generatedAt = Date.now()): Promise<void> {
		const envelope = this.fitToCap(profileId, view, dirty, generatedAt);

		// awaits: sequential — the directory must exist before the atomic rename into it
		await createDirectory(this.directoryProvider());
		await writeFileAtomic(this.snapshotPath(profileId), envelope.body, { chmod: 0o600 });

		this.memory.set(profileId, { view: envelope.view, generatedAt, weight: envelope.weight });
		if (dirty) this.staleProfiles.add(profileId);
		else this.staleProfiles.delete(profileId);
	}

	/** True when a write changed the inputs of this profile's view. */
	isStale(profileId: string, generatedAt: number): boolean {
		if (this.allProfilesDirty || this.staleProfiles.has(profileId)) return true;

		const hours = serverConfig.discover.recommendationRefreshHours;
		if (hours <= 0) return false;

		return generatedAt <= Date.now() - hours * HOUR;
	}

	markStale(profileId: string): void {
		this.staleProfiles.add(profileId);
	}

	/** A catalog/library write affects every profile's slate. */
	markAllStale(): void {
		this.allProfilesDirty = true;
	}

	/** Drops only the in-memory copy and the stale flag; the disk snapshot stays readable. */
	clearMemory(profileId?: string): void {
		if (profileId) {
			this.memory.delete(profileId);
			this.staleProfiles.delete(profileId);

			return;
		}

		this.memory.clear();
		this.staleProfiles.clear();
		this.allProfilesDirty = false;
	}

	/**
	 * Removes snapshot files whose profile no longer has enough activity.
	 * In-memory entries of inactive profiles are swept when they are marked
	 * dirty or older than the inactive TTL; fresh ones survive a sweep. Returns
	 * the number of disk files removed.
	 */
	async prune(activeProfileIds: readonly string[], now = Date.now()): Promise<number> {
		const directory = this.directoryProvider();
		if (!(await directoryExists(directory))) return 0;

		const active = new Set(activeProfileIds);
		const keep = new Set(activeProfileIds.map((profileId) => this.fileName(profileId)));
		const orphans = (await readdir(directory)).filter((name) => this.isSnapshotFile(name) && !keep.has(name));
		await mapConcurrent(orphans, systemResourcesService.getIoConcurrency(), async (name) => {
			await Bun.file(join(directory, name)).delete();
		});

		let swept = 0;
		for (const [profileId, snapshot] of this.memory.entries()) {
			if (active.has(profileId) || swept >= DISCOVER_SNAPSHOT_SWEEP_MAX_ENTRIES) continue;
			if (!this.staleProfiles.has(profileId) && now - snapshot.generatedAt < DISCOVER_SNAPSHOT_INACTIVE_TTL_MS) continue;

			this.memory.delete(profileId);
			this.staleProfiles.delete(profileId);
			swept++;
		}

		return orphans.length;
	}

	/** Age of every in-memory snapshot, for Prometheus reporting. */
	agesMs(): number[] {
		const now = Date.now();

		return this.memory.values().map((snapshot) => Math.max(0, now - snapshot.generatedAt));
	}

	private fitToCap(
		profileId: string,
		view: DiscoverView,
		dirty: boolean,
		generatedAt: number,
	): { view: DiscoverView; body: string; weight: number } {
		let chosen = view;
		let encoded = encodeSnapshotCandidate(profileId, chosen, dirty, generatedAt);
		if (Buffer.byteLength(encoded.body, "utf8") <= DISCOVER_SNAPSHOT_MAX_BYTES)
			return { view: chosen, body: encoded.body, weight: encoded.weight };

		for (const limit of SHRINK_LIMITS) {
			chosen = truncateView(view, limit);
			encoded = encodeSnapshotCandidate(profileId, chosen, dirty, generatedAt);
			if (Buffer.byteLength(encoded.body, "utf8") <= DISCOVER_SNAPSHOT_MAX_BYTES)
				return { view: chosen, body: encoded.body, weight: encoded.weight };
		}

		// Even one full relation set can exceed the cap on an extreme catalog: keep a
		// tiny dirty placeholder instead of an oversized file, and retry next refresh.
		chosen = truncateView(view, 0);
		encoded = encodeSnapshotCandidate(profileId, chosen, true, generatedAt);

		return { view: chosen, body: encoded.body, weight: encoded.weight };
	}

	private async readDisk(profileId: string): Promise<string> {
		try {
			return await Bun.file(this.snapshotPath(profileId)).text();
		} catch {
			return "";
		}
	}

	private isSnapshotFile(name: string): boolean {
		return name.startsWith(DISCOVER_SNAPSHOT_PREFIX) && name.endsWith(".json");
	}

	private fileName(profileId: string): string {
		const digest = createHash("sha256").update(profileId).digest("hex").slice(0, 32);

		return `${DISCOVER_SNAPSHOT_PREFIX}${digest}.json`;
	}

	private snapshotPath(profileId: string): string {
		return join(this.directoryProvider(), this.fileName(profileId));
	}
}

export const discoverSnapshotStore = new DiscoverSnapshotStore();
