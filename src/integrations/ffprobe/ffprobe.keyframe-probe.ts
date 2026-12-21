import { MINUTE } from "@/config/server/server.constants";
import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import { MIB } from "@/utils/bytes/bytes.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { fileVersionSignature } from "@/utils/filesystem/file.utils";

import { ffProbeService } from "./ffprobe.service";
import type { FFProbePacket } from "./ffprobe.types";

const PROBE_WINDOW_SECONDS = 15;
const PTS_EPSILON = 0.001;

// Heap cost of one cached packet: two short strings plus their headers and an
// array slot. The per-list overhead covers the array and its cache entry.
const PACKET_BYTES = 160;
const BUCKET_OVERHEAD_BYTES = 512;

// Scrubbing re-seeks around the same positions. Probe once per 60 s bucket and
// keep the packet list: every target in that bucket answers from it, and a
// bucket containing no keyframes is cached as an empty list (a miss is repeatable).
// The probe window below is a superset of every target's own 15 s look-back in
// the bucket, and the exact-target filter still bounds each answer to it, so
// the filter — not the bucket size — decides every pick; widening the bucket
// only returns larger packet lists (~3x weight per entry). The cache stays bounded by the same weight
// budget either way, so the total retained weight is unchanged; fewer, larger
// entries are kept instead. Scrub steps that cross a bucket boundary are the
// common case, and each avoided probe is a ~36 ms ffprobe spawn.
const KEYFRAME_BUCKET_SECONDS = 60;

export function keyframeCacheBudgets(resources: Pick<SystemResourcesService, "getRamScaled">): { maxWeight: number; maxSize: number } {
	return {
		// 4 MiB per GiB: 8 MiB at 2 GiB, 32 MiB at 8 GiB, 128 MiB at 32 GiB.
		maxWeight: resources.getRamScaled(4 * MIB, 8 * MIB, 128 * MIB),
		maxSize: resources.getRamScaled(30, 150, 600),
	};
}

export function weighKeyframePackets(packets: FFProbePacket[]): number {
	return packets.length * PACKET_BYTES + BUCKET_OVERHEAD_BYTES;
}

export interface KeyframeCacheOptions {
	readonly resources?: Pick<SystemResourcesService, "getRamScaled">;
	readonly maxWeight?: number;
	readonly maxSize?: number;
}

/** The packet-list cache; injectable so a test can bound it without touching host RAM. */
export function createKeyframeCache(options: KeyframeCacheOptions = {}): MemoryCache<FFProbePacket[]> {
	const budgets = keyframeCacheBudgets(options.resources ?? systemResourcesService);

	return new MemoryCache<FFProbePacket[]>({
		ttlMs: 10 * MINUTE,
		maxSize: options.maxSize ?? budgets.maxSize,
		maxWeight: options.maxWeight ?? budgets.maxWeight,
		weigh: weighKeyframePackets,
		name: "keyframes",
	});
}

const keyframeCache = createKeyframeCache();

/**
 * Returns the last keyframe packet (in list order) with pts_time between
 * `earliest` and `limit`, each bound allowing a small tolerance for float
 * rounding, or null when the window holds no usable keyframe. `earliest`
 * defaults to unbounded below.
 */
export function pickLastKeyframePackets(
	packets: FFProbePacket[],
	limit: number,
	earliest: number = Number.NEGATIVE_INFINITY,
): number | null {
	let result: number | null = null;
	const lowerBound = earliest - PTS_EPSILON;
	const upperBound = limit + PTS_EPSILON;
	for (const packet of packets) {
		const pts = Number.parseFloat(packet.pts_time ?? "");
		if (Number.isNaN(pts) || pts < lowerBound || pts > upperBound) continue;

		if (packet.flags?.startsWith("K")) result = pts;
	}

	return result;
}

/**
 * Probes the input file around `target` seconds to find the nearest keyframe
 * (I-frame / IDR) packet strictly before or at that position.
 * null = could not be determined; callers must fall back to `target`.
 */
export async function findKeyframeBefore(filePath: string, target: number, signal?: AbortSignal): Promise<number | null> {
	if (target <= 0) return null;

	// The file's (size, mtime) signature keeps a replaced file from serving the
	// previous content's packets for the whole TTL. Probing up to the bucket end
	// covers every target that shares the key; pickLastKeyframe still filters by
	// the exact target, so an earlier seek can never receive a later keyframe.
	const signature = await fileVersionSignature(filePath);
	const bucketEnd = Math.ceil(target / KEYFRAME_BUCKET_SECONDS) * KEYFRAME_BUCKET_SECONDS;
	const cacheKey = `${filePath}:${signature}:${bucketEnd}`;
	let packets: FFProbePacket[];
	try {
		// Cover the full look-back of the earliest target in this bucket. The
		// window extends one second past each end: ffprobe `-read_intervals`
		// ends are exclusive (measured: a keyframe exactly at the interval end
		// is dropped), so without the guard a target sitting exactly on a
		// bucket boundary would miss its own keyframe. The pick below still
		// enforces each target's exact bounds over whatever extra packets the
		// guard admits.
		const from = Math.max(0, bucketEnd - KEYFRAME_BUCKET_SECONDS - PROBE_WINDOW_SECONDS - 1);
		const to = bucketEnd + 1;
		// A packet listing, not a format probe: ffprobe answers
		// `-show_entries packet=…` with the packets alone.
		packets = await keyframeCache.getOrSet(cacheKey, () =>
			ffProbeService
				.create()
				.addArg("-read_intervals", `${from}%${to}`)
				.selectStreams("v")
				.addArg("-show_entries", "packet=pts_time,flags")
				.executePackets(filePath, signal, signature),
		);
	} catch (error) {
		// `getOrSet` caches only successes: an aborted or failed probe leaves the bucket
		// unprobed, so the next seek retries instead of pinning "no keyframe" for the TTL.
		if (signal?.aborted) throw error;

		return null;
	}

	// The bucket's probe window starts earlier than this target's own 15 s
	// look-back; the pick enforces both per-target bounds in one pass.
	const earliest = target - PROBE_WINDOW_SECONDS;

	return pickLastKeyframePackets(packets, target, earliest);
}
