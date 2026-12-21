import { readdir } from "node:fs/promises";
import { release } from "node:os";
import { isAbsolute, join } from "node:path";

import type { ErrorCode } from "@reelvault/sdk/common";
import { which } from "bun";

import { serverConfig } from "@/config/server/server.config";
import { FFMPEG_QUIET_ARGS } from "@/integrations/ffmpeg/args/ffmpeg.args";
import { MIB } from "@/utils/bytes/bytes.utils";
import { DomainError, isMissingFile } from "@/utils/errors/domain.errors";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { getFileStats, readJsonFile, writeFileIfChanged } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isRecord } from "@/utils/types/type.utils";

import { type DetectedHwaccel, getCandidateHwaccels, SOFTWARE_HWACCEL } from "./hwaccel.utils";
import {
	getDetectedDriDevice,
	parseEncoderNames,
	parseFfmpegVersion,
	parseFilterNames,
	parseHwaccelNames,
	runFfmpegDiagnostic,
} from "./probe.utils";
import { resolveToneMappingMethod, type ToneMapConfig, type ToneMappingMethod } from "./tone-mapping.resolver";
import { type HwaccelVerification, verifyHwaccelCandidates } from "./verify.service";

const logger = createLogger("FfmpegCapabilities");

/** Bumped whenever the persisted shape, its key or the meaning of a stored verdict changes: an older file is ignored and re-probed. */
const PROBE_CACHE_SCHEMA = 2;
const PROBE_CACHE_FILE_NAME = "ffmpeg-capabilities.json";
const PROBE_CACHE_MAX_BYTES = MIB;
const DRI_DIRECTORY = "/dev/dri";
/** The only failure codes a test encode produces; an unknown one invalidates the persisted probe. */
const VERIFICATION_CODES: readonly ErrorCode[] = ["ffmpeg.hwaccel.verify_failed", "ffmpeg.hwaccel.none_effective"];

export interface FfmpegCapabilities {
	version: string;
	filters: ReadonlySet<string>;
	encoders: ReadonlySet<string>;
	hwaccels: ReadonlySet<string>;
	detectedHwaccel: DetectedHwaccel;
	verification: HwaccelVerification | null;
	toneMappingMethod: ToneMappingMethod;
}

export interface FfmpegProbeOptions {
	/** Ignores the persisted probe and re-runs FFmpeg: an admin refresh must never be served stale data. */
	force?: boolean;
}

/** The capabilities as persisted: derived fields (the tone-mapping method) are recomputed on load. */
interface PersistedCapabilities {
	version: string;
	filters: string[];
	encoders: string[];
	hwaccels: string[];
	detectedHwaccel: DetectedHwaccel;
	verification: HwaccelVerification | null;
}

interface PersistedProbe {
	schema: number;
	key: string;
	result: PersistedCapabilities;
}

let capabilities: FfmpegCapabilities = {
	version: "unavailable",
	filters: new Set(),
	encoders: new Set(),
	hwaccels: new Set(),
	detectedHwaccel: SOFTWARE_HWACCEL,
	verification: null,
	toneMappingMethod: "none",
};

export async function initializeFfmpegCapabilities(options: FfmpegProbeOptions = {}): Promise<FfmpegCapabilities> {
	const cacheKey = await currentProbeCacheKey();
	if (!options.force && cacheKey !== null) {
		const restored = await readProbeCache(cacheKey);
		if (restored) {
			capabilities = restored;
			logCapabilities("cache");

			return capabilities;
		}
	}

	const timeoutMs = serverConfig.ffmpeg.diagnosticTimeoutMs;
	const [versionOutput, filtersOutput, encodersOutput, hwaccelsOutput] = await Promise.all([
		runFfmpegDiagnostic(["-version"], timeoutMs),
		runFfmpegDiagnostic([...FFMPEG_QUIET_ARGS, "-filters"], timeoutMs),
		runFfmpegDiagnostic([...FFMPEG_QUIET_ARGS, "-encoders"], timeoutMs),
		runFfmpegDiagnostic([...FFMPEG_QUIET_ARGS, "-hwaccels"], timeoutMs),
	]);

	if (versionOutput.exitCode !== 0)
		throw new DomainError("internal", `FFmpeg version probe failed: ${versionOutput.stderr}`, { code: "ffmpeg.version_probe_failed" });

	// A build that fails `-filters` or prints an unexpected banner can still
	// transcode — degrade to no filter detection (tone mapping off) the same way
	// encoders/hwaccels do, instead of refusing to boot.
	if (filtersOutput.exitCode !== 0) {
		logger.warn("FFmpeg filters probe failed — continuing without filter detection", { stderr: filtersOutput.stderr.slice(0, 500) });
	}

	const version = parseFfmpegVersion(versionOutput.stdout);
	if (!version) logger.warn("FFmpeg version probe returned an unexpected response — reporting version as unknown");

	const filters = parseFilterNames(filtersOutput.stdout);
	const encoders: ReadonlySet<string> = encodersOutput.exitCode === 0 ? parseEncoderNames(encodersOutput.stdout) : new Set<string>();
	const hwaccels: ReadonlySet<string> = hwaccelsOutput.exitCode === 0 ? parseHwaccelNames(hwaccelsOutput.stdout) : new Set<string>();

	const { detected, verification } = await verifyHwaccelCandidates(getCandidateHwaccels(encoders, hwaccels));

	capabilities = {
		version: version ?? "unknown",
		filters,
		encoders,
		hwaccels,
		detectedHwaccel: detected,
		verification,
		toneMappingMethod: resolveToneMappingMethod(filters),
	};
	logCapabilities("binary");

	// A failed diagnostic is transient (a killed child, a timeout), not a
	// property of the binary: persisting it would pin a degraded answer until
	// FFmpeg itself changes. The probe still returns the degraded capabilities.
	const cacheable = version !== undefined && filtersOutput.exitCode === 0 && encodersOutput.exitCode === 0 && hwaccelsOutput.exitCode === 0;
	if (cacheKey !== null && cacheable) await writeProbeCache(cacheKey, capabilities);

	return capabilities;
}

export function getFfmpegCapabilities(): FfmpegCapabilities {
	return capabilities;
}

/** Matches the leading major.minor of FFmpeg versions like `7.0.2`, `6.1.1-3ubuntu5` or `n7.0`. */
const FFMPEG_VERSION_REGEX = /^n?(\d+)\.(\d+)/;

/**
 * `-readrate_initial_burst` exists since FFmpeg 6.1. An older build rejects the
 * option and the input never opens, so streaming falls back to unpaced reads
 * there instead of passing it.
 */
export function supportsReadrateInitialBurst(): boolean {
	const match = FFMPEG_VERSION_REGEX.exec(capabilities.version);
	if (!match) return false;

	const major = Number(match[1]);
	const minor = Number(match[2]);

	return major > 6 || (major === 6 && minor >= 1);
}

function logCapabilities(probeSource: "cache" | "binary"): void {
	const hwaccel = capabilities.detectedHwaccel;
	logger.info("FFmpeg capabilities initialized", {
		probeSource,
		version: capabilities.version,
		hwaccelConfigured: serverConfig.ffmpeg.hwaccel,
		hwaccelEffective: hwaccel.type,
		hwaccelDevice: hwaccel.device,
		h264Encoder: hwaccel.h264Encoder,
		hwEncodeVerified: capabilities.verification?.ok ?? null,
		toneMappingMethod: capabilities.toneMappingMethod,
	});
}

function sortedNames(names: ReadonlySet<string>): string {
	return [...names].toSorted().join(",");
}

/**
 * Stable identity of the probed binary and its effective configuration. Only a
 * change here can change what FFprobe sees, so a re-probe with the same
 * fingerprint keeps its cached probe results.
 */
export function capabilityFingerprint(probed: FfmpegCapabilities): string {
	const hw = probed.detectedHwaccel;

	return [
		`version=${probed.version}`,
		`encoders=${sortedNames(probed.encoders)}`,
		`hwaccels=${sortedNames(probed.hwaccels)}`,
		`filters=${sortedNames(probed.filters)}`,
		`detected=${hw.type}:${hw.device ?? "-"}:${hw.h264Encoder}:${hw.hevcEncoder}`,
		`toneMap=${probed.toneMappingMethod}`,
	].join("|");
}

/** Fingerprint of the capabilities currently held by this process. */
export function getFfmpegCapabilityFingerprint(): string {
	return capabilityFingerprint(capabilities);
}

/**
 * The boot-verified accelerator. Both the explicit and the auto configuration
 * are decided by the test encode, so an unusable pinned accelerator reports software.
 */
export function getEffectiveHwaccel(): DetectedHwaccel {
	return capabilities.detectedHwaccel;
}

export function missingAudioFilters(): string[] {
	return serverConfig.ffmpeg.requiredAudioFilters.filter((filter) => !capabilities.filters.has(filter));
}

export function getToneMappingMethod(): ToneMappingMethod {
	return capabilities.toneMappingMethod;
}

/**
 * Resolves the tone-mapping method + algorithm once at the streaming boundary,
 * so the arg builders stay pure and share one availability decision.
 */
export function resolveToneMapConfig(): ToneMapConfig {
	return {
		method: serverConfig.ffmpeg.toneMapping === "auto" ? capabilities.toneMappingMethod : "none",
		algorithm: serverConfig.ffmpeg.toneMapAlgorithm,
	};
}

function probeCachePath(): string {
	return join(serverConfig.paths.cache, PROBE_CACHE_FILE_NAME);
}

/**
 * Identity of every input the probe's answer depends on: the FFmpeg binary
 * (its version, filters, encoders and hwaccels can only change with the file),
 * the host it runs on (platform, kernel, DRM render nodes, the configured
 * accelerator) and the persisted document's schema (checked when parsed).
 *
 * The binary is identified by a stat, not a content hash: a static FFmpeg build
 * is tens of megabytes and hashing it every boot would cost more than the probe
 * it saves. A same-size, same-mtime replacement is the one hole; a changed
 * driver, a removed GPU or a re-created device node changes the DRM entries.
 */
function probeCacheKey(binaryPath: string, binary: { size: number; mtimeMs: number; ino: number; dev: number }, driNodes: string): string {
	return JSON.stringify({
		binaryPath,
		binarySize: binary.size,
		binaryMtimeMs: binary.mtimeMs,
		binaryIno: binary.ino,
		binaryDev: binary.dev,
		platform: process.platform,
		arch: process.arch,
		kernelRelease: release(),
		driDevice: getDetectedDriDevice(),
		driNodes,
		hwaccel: serverConfig.ffmpeg.hwaccel,
		hwaccelDevice: serverConfig.ffmpeg.hwaccelDevice.trim(),
	});
}

/**
 * Identity of the DRM device nodes, or `null` when they cannot be read - the
 * cache is then skipped entirely rather than trusted against an unknown host.
 * A missing directory is a real answer (a host without a GPU): "".
 */
async function driNodesSignature() {
	let names: string[];
	try {
		names = await readdir(DRI_DIRECTORY);
	} catch (error) {
		if (isMissingFile(error)) return "";

		return null;
	}

	const parts: string[] = [];
	for (const name of names.toSorted()) {
		const stats = await getFileStats(join(DRI_DIRECTORY, name));
		if (!stats) return null;
		parts.push(`${name}:${stats.rdev}:${stats.size}:${stats.mtimeMs}`);
	}

	return parts.join(",");
}

/** The key of this host right now, or `null` when the inputs cannot be read (no cache read or write). */
async function currentProbeCacheKey(): Promise<string | null> {
	const configured = serverConfig.ffmpeg.path;
	const binaryPath = isAbsolute(configured) ? configured : which(configured);
	if (!binaryPath) return null;

	const [binary, driNodes] = await Promise.all([getFileStats(binaryPath), driNodesSignature()]);
	if (!binary || driNodes === null) return null;

	return probeCacheKey(binaryPath, binary, driNodes);
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isHwaccelType(value: unknown): value is DetectedHwaccel["type"] {
	return value === "none" || value === "nvenc" || value === "vaapi" || value === "qsv" || value === "amf" || value === "videotoolbox";
}

function parseDetectedHwaccel(raw: unknown): DetectedHwaccel | null {
	if (!(isRecord(raw) && isHwaccelType(raw.type))) return null;
	const device = raw.device;
	if (device !== null && typeof device !== "string") return null;
	if (typeof raw.h264Encoder !== "string" || typeof raw.hevcEncoder !== "string") return null;

	return { type: raw.type, device, h264Encoder: raw.h264Encoder, hevcEncoder: raw.hevcEncoder };
}

function isVerificationCode(value: unknown): value is ErrorCode | null {
	if (value === null) return true;

	return VERIFICATION_CODES.some((code) => code === value);
}

/** `undefined` = malformed (drop the cache), `null` = legitimately absent (software path). */
function parseVerification(raw: unknown): HwaccelVerification | null | undefined {
	if (raw === null) return null;
	if (!isRecord(raw) || typeof raw.encoder !== "string" || typeof raw.ok !== "boolean") return undefined;
	const { code, detail } = raw;
	if (!isVerificationCode(code)) return undefined;
	if (detail !== null && typeof detail !== "string") return undefined;

	return { encoder: raw.encoder, ok: raw.ok, code, detail };
}

function parsePersistedCapabilities(raw: unknown): PersistedCapabilities | null {
	if (!isRecord(raw)) return null;
	const { version, filters, encoders, hwaccels } = raw;
	if (typeof version !== "string" || !isStringArray(filters) || !isStringArray(encoders) || !isStringArray(hwaccels)) return null;
	const detectedHwaccel = parseDetectedHwaccel(raw.detectedHwaccel);
	if (!detectedHwaccel) return null;
	const verification = parseVerification(raw.verification);
	if (verification === undefined) return null;

	return { version, filters, encoders, hwaccels, detectedHwaccel, verification };
}

function parsePersistedProbe(raw: unknown): PersistedProbe | null {
	if (!isRecord(raw) || raw.schema !== PROBE_CACHE_SCHEMA || typeof raw.key !== "string") return null;
	const result = parsePersistedCapabilities(raw.result);
	if (!result) return null;

	return { schema: PROBE_CACHE_SCHEMA, key: raw.key, result };
}

function capabilitiesFromPersisted(result: PersistedCapabilities): FfmpegCapabilities {
	const filters = new Set(result.filters);

	return {
		version: result.version,
		filters,
		encoders: new Set(result.encoders),
		hwaccels: new Set(result.hwaccels),
		detectedHwaccel: result.detectedHwaccel,
		verification: result.verification,
		toneMappingMethod: resolveToneMappingMethod(filters),
	};
}

function persistableCapabilities(probed: FfmpegCapabilities): PersistedCapabilities {
	return {
		version: probed.version,
		filters: [...probed.filters],
		encoders: [...probed.encoders],
		hwaccels: [...probed.hwaccels],
		detectedHwaccel: probed.detectedHwaccel,
		verification: probed.verification,
	};
}

/** A missing, unreadable, malformed or differently-keyed file is a miss: the caller re-probes. */
async function readProbeCache(key: string): Promise<FfmpegCapabilities | null> {
	const raw = await readJsonFile<unknown>(probeCachePath(), { silent: true, maxSize: PROBE_CACHE_MAX_BYTES });
	const persisted = parsePersistedProbe(raw);
	if (!persisted || persisted.key !== key) return null;

	return capabilitiesFromPersisted(persisted.result);
}

/** Best effort: a cache that cannot be written costs the next boot its probe, never this one. */
async function writeProbeCache(key: string, probed: FfmpegCapabilities): Promise<void> {
	try {
		await createDirectory(serverConfig.paths.cache);
		const document: PersistedProbe = { schema: PROBE_CACHE_SCHEMA, key, result: persistableCapabilities(probed) };
		await writeFileIfChanged(probeCachePath(), `${JSON.stringify(document)}\n`);
	} catch (error) {
		logger.warn("Could not persist the FFmpeg capability probe", { error });
	}
}
