import type { AdminFfmpegCapabilities, FfmpegDecodeTest } from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import {
	getEffectiveHwaccel,
	getFfmpegCapabilities,
	getFfmpegCapabilityFingerprint,
	getToneMappingMethod,
	initializeFfmpegCapabilities,
} from "@/integrations/ffmpeg/capabilities/ffmpeg.capabilities";
import { getDetectedDriDevice } from "@/integrations/ffmpeg/capabilities/probe.utils";
import { runHwaccelDecodeTest } from "@/integrations/ffmpeg/capabilities/verify.service";
import { clearFFProbeCache } from "@/integrations/ffprobe/ffprobe.builder";
import { createLogger } from "@/utils/logging/logger.utils";

const HARDWARE_ENCODER_PATTERN = /_(nvenc|vaapi|qsv|amf|videotoolbox)$/;

/**
 * Re-runs the FFmpeg probe and drops the cached FFprobe results only when the
 * binary or its effective configuration changed. An explicit refresh (`force`)
 * always clears, so an admin action is never served stale probe data.
 */
export async function refreshFfmpegCapabilities(force = false): Promise<boolean> {
	const before = getFfmpegCapabilityFingerprint();
	// A refresh exists to re-run the probe: the persisted boot result would answer
	// with the old fingerprint and an admin action must never be served stale data.
	await initializeFfmpegCapabilities({ force: true });
	const changed = getFfmpegCapabilityFingerprint() !== before;
	if (force || changed) clearFFProbeCache();

	return force || changed;
}

/**
 * Read-only view over the FFmpeg capability probe for the admin panel: what the
 * binary supports, which accelerator the server actually uses, and whether the
 * startup test encode passed (with the error that made it fall back to software).
 */
class AdminFfmpegCapabilitiesService {
	readonly serviceName = "AdminFfmpegCapabilitiesService";
	readonly logger = createLogger("AdminFfmpegCapabilitiesService");

	private lastDecodeTest: FfmpegDecodeTest | null = null;

	getCapabilities(): AdminFfmpegCapabilities {
		return this.buildView();
	}

	/** Re-runs the full probe (encoders/hwaccels/test encode) and additionally runs a one-off decode test. */
	async refreshCapabilities(): Promise<AdminFfmpegCapabilities> {
		await refreshFfmpegCapabilities(true);

		const effective = getEffectiveHwaccel();
		const decodeTest = await runHwaccelDecodeTest(effective);
		this.lastDecodeTest = { accelerator: effective.type, ok: decodeTest.ok, code: decodeTest.code, detail: decodeTest.detail };
		if (!decodeTest.ok && effective.type !== "none") {
			this.logger.warn("HW decode test failed", { accelerator: effective.type, code: decodeTest.code, detail: decodeTest.detail });
		}

		return this.buildView();
	}

	private buildView(): AdminFfmpegCapabilities {
		const capabilities = getFfmpegCapabilities();

		return {
			version: capabilities.version,
			binaryPath: serverConfig.ffmpeg.path,
			configured: serverConfig.ffmpeg.hwaccel,
			effective: { ...getEffectiveHwaccel() },
			verification: capabilities.verification ? { ...capabilities.verification } : null,
			decodeTest: this.lastDecodeTest,
			hwaccelApis: [...capabilities.hwaccels].toSorted(),
			hardwareEncoders: [...capabilities.encoders].filter((encoder) => HARDWARE_ENCODER_PATTERN.test(encoder)).toSorted(),
			driDevice: getDetectedDriDevice(),
			toneMappingMethod: getToneMappingMethod(),
			toneMapping: serverConfig.ffmpeg.toneMapping,
			toneMapAlgorithm: serverConfig.ffmpeg.toneMapAlgorithm,
		};
	}
}

export const adminFfmpegCapabilitiesService = new AdminFfmpegCapabilitiesService();
