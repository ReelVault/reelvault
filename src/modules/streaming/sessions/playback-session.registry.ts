import { systemSettingsStore } from "@/config/system-settings.store";
import { normalizeStringList } from "@/modules/streaming/utils/string-list.utils";
import { detach } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { normalizeLower } from "@/utils/types/type.utils";

interface Entry<T> {
	fingerprint: string;
	promise: Promise<T>;
	/** Set when the creation settles; a pending entry never expires or gets evicted. */
	expiresAt: number | undefined;
}

const SWEEP_INTERVAL_MS = 15_000;
const DEFAULT_MAX_ENTRIES = 1_000;

/**
 * Single-node idempotency registry for session creation. The streaming registry,
 * worker and HLS files are local to this process as well, so this deliberately
 * does not claim to provide cross-node guarantees.
 */
export class PlaybackSessionIdempotencyRegistry<T = unknown> {
	private readonly entries = new Map<string, Entry<T>>();
	private readonly maxEntries: number;
	private lastSweepAt = 0;

	/** `maxEntries` caps settled entries only: a pending creation is never dropped, or a retry would start a second session. */
	constructor(maxEntries = DEFAULT_MAX_ENTRIES) {
		this.maxEntries = maxEntries;
	}

	execute(profileId: string, idempotencyKey: string, body: Record<string, unknown>, create: () => Promise<T>): Promise<T> {
		this.removeExpiredEntriesIfDue();

		const key = `${profileId}:${idempotencyKey}`;
		const fingerprint = fingerprintPlaybackSession(body);
		const now = Date.now();
		const existing = this.entries.get(key);
		if (existing?.expiresAt !== undefined && existing.expiresAt <= now) {
			this.entries.delete(key);
		} else if (existing) {
			if (existing.fingerprint !== fingerprint) {
				throw new DomainError("conflict", "Idempotency-Key was already used with different playback session settings", {
					code: "stream.idempotency_conflict",
				});
			}

			return existing.promise;
		}

		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const entry: Entry<T> = { fingerprint, promise, expiresAt: undefined };
		this.evictOldestSettledIfFull();
		this.entries.set(key, entry);

		detach(
			(async () => {
				try {
					resolve(await create());
					entry.expiresAt = Date.now() + systemSettingsStore.get("stream.completedRequestTtlMs");
				} catch (error) {
					reject(error);
					// A failed creation is not replayed: a retry under the same key must reach the server and try again.
					if (this.entries.get(key) === entry) this.entries.delete(key);
				} finally {
					this.removeExpiredEntriesIfDue();
				}
			})(),
		);

		return promise;
	}

	private evictOldestSettledIfFull(): void {
		if (this.entries.size < this.maxEntries) return;

		for (const [key, entry] of this.entries) {
			if (entry.expiresAt === undefined) continue;

			this.entries.delete(key);

			return;
		}
	}

	private removeExpiredEntriesIfDue(): void {
		const now = Date.now();
		// At most one sweep per interval, whatever the size. The old size check
		// made every create rescan all entries once the registry held more than
		// a hundred, which is quadratic under session churn; maxEntries already
		// bounds the settled entries.
		if (now - this.lastSweepAt < SWEEP_INTERVAL_MS) return;

		this.lastSweepAt = now;
		for (const [key, entry] of this.entries) {
			if (entry.expiresAt !== undefined && entry.expiresAt <= now) this.entries.delete(key);
		}
	}
}

export function fingerprintPlaybackSession(body: Record<string, unknown>): string {
	const mediaFileId = normalizeString(body.mediaFileId);
	const sessionId = normalizeString(body.sessionId);
	const videoCodecs = normalizeCodecs(body.videoCodecs).join(",");
	const audioCodecs = normalizeCodecs(body.audioCodecs).join(",");
	const hdrTransfers = normalizeCodecs(body.hdrTransfers).join(",");
	const forceSdr = fingerprintValue(body.forceSdr);
	const maxBitrate = fingerprintValue(body.maxBitrate);
	const maxBitrateKbps = fingerprintValue(body.maxBitrateKbps);
	const qualityProfile = normalizeString(body.qualityProfile);
	const audioStreamIndex = fingerprintValue(body.audioStreamIndex);
	const audioLanguage = normalizeString(body.audioLanguage);
	const subtitleLanguage = normalizeString(body.subtitleLanguage);
	const subtitleId = body.subtitleId === null ? "off" : fingerprintValue(body.subtitleId);
	const subtitlesEnabled = fingerprintValue(body.subtitlesEnabled);
	const forcedSubtitlesOnly = fingerprintValue(body.forcedSubtitlesOnly);

	return `${mediaFileId}|${sessionId}|${videoCodecs}|${audioCodecs}|${hdrTransfers}|${forceSdr}|${maxBitrate}|${maxBitrateKbps}|${qualityProfile}|${audioStreamIndex}|${audioLanguage}|${subtitleLanguage}|${subtitleId}|${subtitlesEnabled}|${forcedSubtitlesOnly}`;
}

/** Stringifies scalar fingerprint fields; non-scalar values collapse to the empty sentinel. */
function fingerprintValue(value: unknown): string {
	if (typeof value === "string") return value;

	if (typeof value === "number" || typeof value === "boolean") return String(value);

	return "";
}

function normalizeCodecs(value: unknown): string[] {
	if (!Array.isArray(value)) return [];

	return normalizeStringList(value);
}

function normalizeString(value: unknown): string {
	return typeof value === "string" ? normalizeLower(value) : "";
}
