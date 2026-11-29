import type { SpecialsPolicy } from "@/config/playback-rules.config";
import { countSpecialEpisodes } from "@/repositories/playback/smart-play.reader";
import { profilePreferencesRepository as defaultProfilePreferencesRepository } from "@/repositories/profile-preferences.repository";
import { assertProfileId, DomainError } from "@/utils/domain.errors";
import { createLogger } from "@/utils/logger.utils";
import { invalidateProfileResponseBodies } from "@/utils/response-body.cache";
import { runSafely } from "@/utils/safe-execute.utils";
import { resolveSpecialsPolicy } from "./specials-policy";

export interface SeriesPreferencesRepo {
	getSeriesSpecialsPolicies(input: { profileId: string }): Promise<Record<string, SpecialsPolicy>>;
	setSeriesSpecialsPolicy(input: {
		profileId: string;
		metadataId: string;
		policy: SpecialsPolicy;
	}): Promise<Record<string, SpecialsPolicy>>;
}

export interface SeriesSpecialsSettings {
	metadataId: string;
	specialsPolicy: SpecialsPolicy;
	specialsCount: number;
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
}

export const seriesPreferencesService = new SeriesPreferencesService();
