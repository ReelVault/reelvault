import { isSubtitleDelayMs, MAX_SUBTITLE_DELAY_MS } from "@/config/playback-rules.config";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import {
	profilePreferencesRepository as defaultRepository,
	type SubtitleDelayOverrides,
} from "@/repositories/users/profiles/profile-preferences.repository";
import { invalidateProfileResponseBodies } from "@/utils/cache/response-body.cache";
import { assertFound, assertProfileId, DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

export interface SubtitleDelayRepo {
	getSubtitleDelays(input: { profileId: string }): Promise<SubtitleDelayOverrides>;
	setSubtitleDelay(input: {
		profileId: string;
		scope: "file" | "series";
		id: string;
		delayMs: number | null;
	}): Promise<SubtitleDelayOverrides>;
}

export interface MediaSubtitleDelay {
	mediaFileId: string;
	subtitleDelayMs: number;
}

export interface SeriesSubtitleDelay {
	metadataId: string;
	subtitleDelayMs: number;
}

/** A file's own shift wins; the series is the fallback for its other files. */
export function resolveSubtitleDelay(delays: SubtitleDelayOverrides, mediaFileId: string, metadataId?: string): number {
	return delays.files[mediaFileId] ?? (metadataId ? (delays.series[metadataId] ?? 0) : 0);
}

function assertDelayMs(delayMs: number): void {
	if (!isSubtitleDelayMs(delayMs)) {
		throw new DomainError("validation", "Subtitle delay is outside the supported range", {
			code: "playback.subtitle_delay_out_of_range",
			params: { min: -MAX_SUBTITLE_DELAY_MS, max: MAX_SUBTITLE_DELAY_MS },
		});
	}
}

function assertId(id: string): void {
	if (id.length === 0) throw new DomainError("validation", "An id is required", { code: "playback.subtitle_delay_id_required" });
}

export class SubtitleDelayService {
	readonly serviceName = "SubtitleDelayService";
	readonly logger = createLogger("SubtitleDelayService");

	private readonly repository: SubtitleDelayRepo;

	constructor(repository: SubtitleDelayRepo = defaultRepository) {
		this.repository = repository;
	}

	async getSeries(metadataId: string, profileId?: string): Promise<SeriesSubtitleDelay> {
		return await runSafely(this, "getSeries", async () => {
			assertProfileId(profileId);
			assertId(metadataId);
			const delays = await this.repository.getSubtitleDelays({ profileId });

			return { metadataId, subtitleDelayMs: delays.series[metadataId] ?? 0 };
		});
	}

	async setSeries(metadataId: string, delayMs: number, profileId?: string): Promise<SeriesSubtitleDelay> {
		return await runSafely(this, "setSeries", async () => {
			assertProfileId(profileId);
			assertId(metadataId);
			assertDelayMs(delayMs);
			await this.repository.setSubtitleDelay({ profileId, scope: "series", id: metadataId, delayMs });
			invalidateProfileResponseBodies(profileId);

			return { metadataId, subtitleDelayMs: delayMs };
		});
	}

	async resetSeries(metadataId: string, profileId?: string): Promise<SeriesSubtitleDelay> {
		return await runSafely(this, "resetSeries", async () => {
			assertProfileId(profileId);
			assertId(metadataId);
			await this.repository.setSubtitleDelay({ profileId, scope: "series", id: metadataId, delayMs: null });
			invalidateProfileResponseBodies(profileId);

			return { metadataId, subtitleDelayMs: 0 };
		});
	}

	/**
	 * The file's effective shift. `metadataId` is the title of a file row the
	 * caller already loaded (playback start, the 1.6 view): passing it skips the
	 * identity read this lookup would otherwise do for the series fallback.
	 */
	async getForFile(mediaFileId: string, profileId?: string, metadataId?: string): Promise<MediaSubtitleDelay> {
		return await runSafely(this, "getForFile", async () => {
			assertProfileId(profileId);
			const [file, delays] = await Promise.all([
				metadataId === undefined ? this.findFile(mediaFileId) : Promise.resolve({ metadataId }),
				this.repository.getSubtitleDelays({ profileId }),
			]);

			return { mediaFileId, subtitleDelayMs: resolveSubtitleDelay(delays, mediaFileId, file.metadataId) };
		});
	}

	async setForFile(mediaFileId: string, delayMs: number, profileId?: string): Promise<MediaSubtitleDelay> {
		return await runSafely(this, "setForFile", async () => {
			assertProfileId(profileId);
			await this.findFile(mediaFileId);
			assertDelayMs(delayMs);
			await this.repository.setSubtitleDelay({ profileId, scope: "file", id: mediaFileId, delayMs });
			invalidateProfileResponseBodies(profileId);

			return { mediaFileId, subtitleDelayMs: delayMs };
		});
	}

	async resetForFile(mediaFileId: string, profileId?: string): Promise<MediaSubtitleDelay> {
		return await runSafely(this, "resetForFile", async () => {
			assertProfileId(profileId);
			const [file, delays] = await Promise.all([
				this.findFile(mediaFileId),
				this.repository.setSubtitleDelay({ profileId, scope: "file", id: mediaFileId, delayMs: null }),
			]);
			invalidateProfileResponseBodies(profileId);

			return { mediaFileId, subtitleDelayMs: resolveSubtitleDelay(delays, mediaFileId, file.metadataId) };
		});
	}

	private async findFile(mediaFileId: string): Promise<{ metadataId: string }> {
		assertId(mediaFileId);
		const file = await mediaRepository.findIdentity(mediaFileId);
		assertFound(file, "MediaFile", mediaFileId);

		return file;
	}
}

export const subtitleDelayService = new SubtitleDelayService();
