import {
	type EpisodeOrdering,
	type EpisodeOrderMode,
	isEpisodeOrderMode,
	normalizeEpisodeOrdering,
	type SpecialsPolicy,
} from "@/config/playback-rules.config";
import { countSpecialEpisodes, findEpisodeOrderRows } from "@/repositories/playback/smart-play.reader";
import { profilePreferencesRepository as defaultProfilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { effectiveEpisodeOrder, resolveEpisodeOrdering } from "@/services/playback/queue/episode-order.resolver";
import { resolveSpecialsPolicy } from "@/services/playback/smart-play/specials.policy";
import { invalidateProfileResponseBodies } from "@/utils/cache/response-body.cache";
import { assertProfileId, DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

export interface SeriesPreferencesRepo {
	getSeriesSpecialsPolicies(input: { profileId: string }): Promise<Record<string, SpecialsPolicy>>;
	setSeriesSpecialsPolicy(input: {
		profileId: string;
		metadataId: string;
		policy: SpecialsPolicy;
	}): Promise<Record<string, SpecialsPolicy>>;
	getSeriesEpisodeOrders(input: { profileId: string }): Promise<Record<string, EpisodeOrdering>>;
	setSeriesEpisodeOrder(input: {
		profileId: string;
		metadataId: string;
		ordering: EpisodeOrdering;
	}): Promise<Record<string, EpisodeOrdering>>;
}

export interface SeriesSpecialsSettings {
	metadataId: string;
	specialsPolicy: SpecialsPolicy;
	specialsCount: number;
}

/** Effective order of a series for the active profile, plus the manual ids it saved. */
export interface SeriesEpisodeOrderSettings {
	metadataId: string;
	mode: EpisodeOrderMode;
	episodeIds: string[];
	manualEpisodeIds: string[];
}

export class SeriesPreferencesService {
	readonly serviceName = "SeriesPreferencesService";
	readonly logger = createLogger("SeriesPreferencesService");

	private readonly repository: SeriesPreferencesRepo;

	constructor(repository: SeriesPreferencesRepo = defaultProfilePreferencesRepository) {
		this.repository = repository;
	}

	async getSpecialsSettings(metadataId: string, profileId?: string): Promise<SeriesSpecialsSettings> {
		return await runSafely(this, "getSpecialsSettings", async () => {
			assertProfileId(profileId);
			const [policies, specialsCount] = await Promise.all([
				this.repository.getSeriesSpecialsPolicies({ profileId }),
				countSpecialEpisodes(metadataId),
			]);

			return { metadataId, specialsPolicy: resolveSpecialsPolicy(policies, metadataId), specialsCount };
		});
	}

	async setSpecialsPolicy(metadataId: string, policy: SpecialsPolicy, profileId?: string): Promise<SeriesSpecialsSettings> {
		return await runSafely(this, "setSpecialsPolicy", async () => {
			assertProfileId(profileId);
			if (metadataId.length === 0) {
				throw new DomainError("validation", "A series id is required", { code: "series.metadata_id_required" });
			}

			const policies = await this.repository.setSeriesSpecialsPolicy({ profileId, metadataId, policy });
			invalidateProfileResponseBodies(profileId);
			const specialsCount = await countSpecialEpisodes(metadataId);

			return { metadataId, specialsPolicy: resolveSpecialsPolicy(policies, metadataId), specialsCount };
		});
	}

	async getOrderSettings(metadataId: string, profileId?: string): Promise<SeriesEpisodeOrderSettings> {
		return await runSafely(this, "getOrderSettings", async () => {
			assertProfileId(profileId);
			assertSeriesId(metadataId);
			const [orders, series] = await Promise.all([this.repository.getSeriesEpisodeOrders({ profileId }), findEpisodeOrderRows(metadataId)]);
			const ordering = resolveEpisodeOrdering(orders, metadataId, series.numberingMode);

			return toSettings(metadataId, series.rows, ordering);
		});
	}

	async setEpisodeOrder(metadataId: string, input: EpisodeOrdering, profileId?: string): Promise<SeriesEpisodeOrderSettings> {
		return await runSafely(this, "setEpisodeOrder", async () => {
			assertProfileId(profileId);
			assertSeriesId(metadataId);
			if (!isEpisodeOrderMode(input.mode)) {
				throw new DomainError("validation", "Unknown episode order mode", { code: "series.episode_order_mode_invalid" });
			}

			const ordering = normalizeEpisodeOrdering(input);
			const series = await findEpisodeOrderRows(metadataId);
			// Validate the submitted list: normalization only cleans stored JSON and would hide duplicates.
			if (ordering.mode === "manual") assertManualIds(series.rows, input.episodeIds);

			const stored = await this.repository.setSeriesEpisodeOrder({ profileId, metadataId, ordering });
			invalidateProfileResponseBodies(profileId);
			const effective = resolveEpisodeOrdering(stored, metadataId, series.numberingMode);

			return toSettings(metadataId, series.rows, effective);
		});
	}
}

function assertSeriesId(metadataId: string): void {
	if (metadataId.length === 0) {
		throw new DomainError("validation", "A series id is required", { code: "series.metadata_id_required" });
	}
}

/** A manual list is explicit: every id must be a distinct episode of this series. */
function assertManualIds(rows: ReadonlyArray<{ id: string }>, episodeIds: readonly string[]): void {
	const seriesIds = new Set(rows.map((row) => row.id));
	const seen = new Set<string>();
	for (const id of episodeIds) {
		if (seen.has(id)) {
			throw new DomainError("validation", "Duplicate episode in manual order", {
				code: "series.episode_order_duplicate_episode",
				params: { episodeId: id },
			});
		}
		seen.add(id);
		if (!seriesIds.has(id)) {
			throw new DomainError("validation", "Episode does not belong to this series", {
				code: "series.episode_order_episode_not_in_series",
				params: { episodeId: id },
			});
		}
	}
}

function toSettings(metadataId: string, rows: ReadonlyArray<{ id: string }>, ordering: EpisodeOrdering): SeriesEpisodeOrderSettings {
	return {
		metadataId,
		mode: ordering.mode,
		episodeIds: effectiveEpisodeOrder(rows, ordering),
		manualEpisodeIds: ordering.mode === "manual" ? [...ordering.episodeIds] : [],
	};
}

export const seriesPreferencesService = new SeriesPreferencesService();
