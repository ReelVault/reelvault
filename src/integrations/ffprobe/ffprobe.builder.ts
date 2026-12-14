import { serverConfig } from "@/config/server/server.config";
import { HOUR } from "@/config/server/server.constants";
import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import { FFMPEG_FILE_INPUT_ARGS } from "@/integrations/ffmpeg/args/ffmpeg.args";
import { type SpawnCollectOptions, type SpawnCollectResult, spawnAndCollect } from "@/integrations/ffmpeg/process/ffmpeg.process-runner";
import { createSemaphore, raceWithAbort } from "@/utils/async/promise.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { DomainError, errorMessage } from "@/utils/errors/domain.errors";
import { fileVersionSignature } from "@/utils/filesystem/file.utils";
import { isRecord } from "@/utils/types/type.utils";
import type { FFProbePacket, FFProbeResult } from "./ffprobe.types";

// Heap cost of a parsed probe, estimated from its parts: a stream has ~48 JSON
// fields, a chapter ~8, a packet ~4, and each field's key and value occupy ~96
// bytes. Measuring with JSON.stringify on every insert would cost more than the
// probe itself on an analysis sweep.
const PROBE_FIELD_BYTES = 96;
const PROBE_ENTRY_OVERHEAD_BYTES = 512;
const PROBE_STREAM_FIELDS = 48;
const PROBE_CHAPTER_FIELDS = 8;
const PROBE_PACKET_FIELDS = 4;

// One probe-process budget for every ffprobe caller (scanner, keyframe seek,
// capability checks). Acquired inside the cached loader, so a caller that aborts
// while a shared probe runs does not release the slot the process still holds.
const probeSemaphore = createSemaphore(() => systemResourcesService.getFfprobeConcurrency());

interface ProbeWaiters {
	controller: AbortController;
	waiters: number;
	/** Set once a waiter of this entry starts the shared load; until then a pending cache load still belongs to a previous entry. */
	loadStarted: boolean;
}

// A cached probe is shared between its waiters, so the process may only be
// aborted once the last waiter has cancelled; until then the remaining
// waiters still need its result. Each waiter joins the entry for its cache
// key and the loader runs under the entry's combined signal.
const probeWaitersByKey = new Map<string, ProbeWaiters>();

function joinProbeWaiters(
	cacheKey: string,
	signal: AbortSignal | undefined,
): { combinedSignal: AbortSignal; awaitPreviousLoad: boolean; markLoadStarted: () => void; release: () => void } {
	let entry = probeWaitersByKey.get(cacheKey);
	if (entry === undefined || entry.controller.signal.aborted) {
		entry = { controller: new AbortController(), waiters: 0, loadStarted: false };
		probeWaitersByKey.set(cacheKey, entry);
	}
	entry.waiters++;
	// A fresh entry (or one whose first waiter is still waiting out a previous
	// load) has not started its own load yet: a pending cache load at this
	// moment belongs to the previous entry, whose combined signal is aborted.
	const awaitPreviousLoad = !entry.loadStarted;

	const current = entry;
	let released = false;
	function release(): void {
		if (released) return;
		released = true;
		signal?.removeEventListener("abort", release);
		current.waiters--;
		if (current.waiters > 0) return;

		if (probeWaitersByKey.get(cacheKey) === current) probeWaitersByKey.delete(cacheKey);
		if (signal?.aborted) current.controller.abort(signal.reason);
	}
	signal?.addEventListener("abort", release, { once: true });

	function markLoadStarted(): void {
		current.loadStarted = true;
	}

	return { combinedSignal: current.controller.signal, awaitPreviousLoad, markLoadStarted, release };
}

function isFFProbeResult(value: unknown): value is FFProbeResult {
	return isRecord(value) && Array.isArray(value.streams) && isRecord(value.format);
}

function isFFProbePacket(value: unknown): value is FFProbePacket {
	return (
		isRecord(value) &&
		(value.pts_time === undefined || typeof value.pts_time === "string") &&
		(value.flags === undefined || typeof value.flags === "string")
	);
}

/** A packet listing: ffprobe answers `-show_entries packet=…` with the packets alone. */
function isFFProbePacketList(value: unknown): value is { packets: FFProbePacket[] } {
	return isRecord(value) && Array.isArray(value.packets) && value.packets.every(isFFProbePacket);
}

export function ffprobeCacheBudgets(resources: Pick<SystemResourcesService, "getRamScaled">): { maxWeight: number; maxSize: number } {
	return {
		// 8 MiB per GiB: 16 MiB at 2 GiB, 64 MiB at 8 GiB, 96 MiB at 32 GiB.
		maxWeight: resources.getRamScaled(8 * MIB, 16 * MIB, 96 * MIB),
		maxSize: resources.getRamScaled(100, 250, 2000),
	};
}

export function weighFFProbeResult(value: unknown): number {
	if (isFFProbePacketList(value)) {
		return PROBE_ENTRY_OVERHEAD_BYTES + value.packets.length * PROBE_PACKET_FIELDS * PROBE_FIELD_BYTES;
	}
	if (isFFProbeResult(value)) {
		const chapters = isRecord(value) && Array.isArray(value.chapters) ? value.chapters.length : 0;

		return (
			PROBE_ENTRY_OVERHEAD_BYTES +
			value.streams.length * PROBE_STREAM_FIELDS * PROBE_FIELD_BYTES +
			chapters * PROBE_CHAPTER_FIELDS * PROBE_FIELD_BYTES
		);
	}

	return PROBE_ENTRY_OVERHEAD_BYTES;
}

export interface FFProbeCacheOptions {
	readonly resources?: Pick<SystemResourcesService, "getRamScaled">;
	readonly maxWeight?: number;
	readonly maxSize?: number;
}

/** Cached parsed probes. The cache key carries the file signature, so a TTL only retires unused entries. */
export function createFFProbeCache(options: FFProbeCacheOptions = {}): MemoryCache<unknown> {
	const budgets = ffprobeCacheBudgets(options.resources ?? systemResourcesService);

	return new MemoryCache<unknown>({
		name: "ffprobe",
		ttlMs: HOUR,
		maxSize: options.maxSize ?? budgets.maxSize,
		maxWeight: options.maxWeight ?? budgets.maxWeight,
		weigh: weighFFProbeResult,
	});
}

const ffprobeCache = createFFProbeCache();

export function clearFFProbeCache(): void {
	ffprobeCache.clear();
}

export class FFProbeBuilder {
	private readonly args: string[] = ["-v", "error", "-of", "json"];
	/**
	 * The probe process boundary. Injectable so the probe's output handling can
	 * be tested without spawning ffprobe.
	 */
	private readonly spawn: (options: SpawnCollectOptions) => Promise<SpawnCollectResult>;

	constructor(spawn: (options: SpawnCollectOptions) => Promise<SpawnCollectResult> = spawnAndCollect) {
		this.spawn = spawn;
	}

	selectStreams(type: "v" | "a" | "video" | "audio", index = 0) {
		this.args.push("-select_streams", `${type.charAt(0)}:${index}`);

		return this;
	}

	showFormat() {
		this.args.push("-show_format");

		return this;
	}

	showStreams() {
		this.args.push("-show_streams");

		return this;
	}

	includeChapters() {
		this.args.push("-show_chapters");

		return this;
	}

	addArg(key: string, value?: string) {
		this.args.push(key);
		if (value) this.args.push(value);

		return this;
	}

	async execute(filePath: string, signal?: AbortSignal): Promise<FFProbeResult> {
		const parsed = await this.executeParsed(filePath, "format", signal);
		if (!isFFProbeResult(parsed)) throw new DomainError("internal", "ffprobe returned no usable data", { code: "ffprobe_invalid_output" });

		return parsed;
	}

	/**
	 * A packet listing. ffprobe answers `-show_entries packet=…` with the packets
	 * alone — no streams, no format — so the format probe's shape check does not
	 * apply here. A caller that already statted the file for its own cache key
	 * passes that signature so both keys share one snapshot (and one stat);
	 * omitted, the file is statted here as before.
	 */
	async executePackets(filePath: string, signal?: AbortSignal, signature?: string): Promise<FFProbePacket[]> {
		const parsed = await this.executeParsed(filePath, "packets", signal, signature);
		if (!isFFProbePacketList(parsed))
			throw new DomainError("internal", "ffprobe returned no packet data", { code: "ffprobe_invalid_output" });

		return parsed.packets;
	}

	private async executeParsed(filePath: string, shape: "format" | "packets", signal?: AbortSignal, signature?: string): Promise<unknown> {
		if (signal?.aborted) throw signal.reason ?? new Error("FFprobe aborted");

		// `??` keeps an explicitly supplied empty signature (a missing file)
		// instead of statting again for the same answer.
		const statSignature = signature ?? (await fileVersionSignature(filePath));

		// The shape is part of the key: the same arguments can be read as a
		// format probe or as a packet listing, and the two hold different data.
		const cacheKey = `${filePath}:${statSignature}:${shape}:${this.args.join(" ")}`;
		const args = [...this.args];
		const waiter = joinProbeWaiters(cacheKey, signal);

		try {
			// A fresh entry first lets the aborted predecessor's load settle, or
			// getOrSet would join that load and hand this caller the
			// predecessor's rejection instead of a fresh probe.
			if (waiter.awaitPreviousLoad) await ffprobeCache.peekPending(cacheKey)?.catch(() => null);
			waiter.markLoadStarted();
			const promise = ffprobeCache.getOrSet(cacheKey, () => this.probe(filePath, args, waiter.combinedSignal, shape === "packets"));

			return await raceWithAbort(promise, signal, "FFprobe aborted");
		} finally {
			waiter.release();
		}
	}

	private async probe(filePath: string, args: string[], signal: AbortSignal | undefined, priority: boolean): Promise<unknown> {
		const operation = async () => {
			const {
				exitCode,
				stdout: output,
				stderr: errorOutput,
				timedOut,
			} = await this.spawn({
				cmd: [serverConfig.ffprobe.path, ...args, ...FFMPEG_FILE_INPUT_ARGS, "--", filePath],
				timeoutMs: serverConfig.ffprobe.timeoutMs,
				purpose: "probe",
				maxBuffer: serverConfig.ffprobe.maxOutputBytes,
				signal,
			});

			try {
				if (timedOut) {
					throw new DomainError("timeout", `FFprobe timed out after ${serverConfig.ffprobe.timeoutMs}ms`, { code: "ffprobe_timeout" });
				}

				if (exitCode !== 0) {
					const details = errorOutput.trim();
					throw new DomainError("internal", `FFprobe exited with code ${exitCode}${details ? `: ${details}` : ""}`, {
						code: "ffprobe_exit_error",
					});
				}

				return JSON.parse(output) as unknown;
			} catch (error) {
				if (error instanceof DomainError && (error.category === "timeout" || error.category === "internal")) throw error;

				const message = errorMessage(error);
				throw new DomainError("internal", `FFprobe execution failed: ${message}`, {
					cause: error,
					code: "ffprobe_execution_failed",
					details: error instanceof Error ? error : new Error(message),
				});
			}
		};

		// Packet probes serve the playback seek path and take the priority lane;
		// format probes are bulk ingest/analysis and keep FIFO order.
		if (priority) return await probeSemaphore.runPriority(operation, signal);

		return await probeSemaphore.run(operation, signal);
	}
}
