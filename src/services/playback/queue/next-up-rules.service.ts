import { MAX_NEXT_UP_AGE_DAYS, type NextUpRules } from "@/config/playback-rules.config";
import { profilePreferencesRepository as defaultProfilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { unique } from "@/utils/array/array.utils";
import { invalidateProfileResponseBodies } from "@/utils/cache/response-body.cache";
import { assertProfileId, DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

export interface NextUpRulesRepo {
	getNextUpRules(input: { profileId: string }): Promise<NextUpRules>;
	setNextUpRules(input: { profileId: string; rules: NextUpRules }): Promise<NextUpRules>;
}

export interface NextUpRejectionResult {
	metadataId: string;
	rejected: boolean;
}

export interface NextUpRewatchResult {
	metadataId: string;
	rewatch: boolean;
}

export interface NextUpAgeResult {
	maxAgeDays: number | null;
}

type SeriesRuleField = "rejectedSeriesIds" | "rewatchSeriesIds";

export class NextUpRulesService {
	readonly serviceName = "NextUpRulesService";
	readonly logger = createLogger("NextUpRulesService");

	private readonly repository: NextUpRulesRepo;

	constructor(repository: NextUpRulesRepo = defaultProfilePreferencesRepository) {
		this.repository = repository;
	}

	async getRules(profileId?: string): Promise<NextUpRules> {
		return await runSafely(this, "getRules", async () => {
			assertProfileId(profileId);

			return await this.repository.getNextUpRules({ profileId });
		});
	}

	async setMaxAgeDays(maxAgeDays: number | null, profileId?: string): Promise<NextUpAgeResult> {
		return await runSafely(this, "setMaxAgeDays", async () => {
			assertProfileId(profileId);
			if (maxAgeDays !== null && (!Number.isInteger(maxAgeDays) || maxAgeDays < 0 || maxAgeDays > MAX_NEXT_UP_AGE_DAYS)) {
				throw new DomainError("validation", "Next Up age limit is out of range", {
					code: "next_up.max_age_days_invalid",
					params: { min: 0, max: MAX_NEXT_UP_AGE_DAYS },
				});
			}

			const rules = await this.repository.getNextUpRules({ profileId });
			const effective = await this.repository.setNextUpRules({ profileId, rules: { ...rules, maxAgeDays } });
			invalidateProfileResponseBodies(profileId);

			return { maxAgeDays: effective.maxAgeDays };
		});
	}

	async rejectSeries(metadataId: string, profileId?: string): Promise<NextUpRejectionResult> {
		return await runSafely(this, "rejectSeries", async () => {
			await this.setSeriesRule(metadataId, "rejectedSeriesIds", true, profileId);

			return { metadataId, rejected: true };
		});
	}

	async restoreSeries(metadataId: string, profileId?: string): Promise<NextUpRejectionResult> {
		return await runSafely(this, "restoreSeries", async () => {
			await this.setSeriesRule(metadataId, "rejectedSeriesIds", false, profileId);

			return { metadataId, rejected: false };
		});
	}

	async markRewatch(metadataId: string, profileId?: string): Promise<NextUpRewatchResult> {
		return await runSafely(this, "markRewatch", async () => {
			await this.setSeriesRule(metadataId, "rewatchSeriesIds", true, profileId);

			return { metadataId, rewatch: true };
		});
	}

	async clearRewatch(metadataId: string, profileId?: string): Promise<NextUpRewatchResult> {
		return await runSafely(this, "clearRewatch", async () => {
			await this.setSeriesRule(metadataId, "rewatchSeriesIds", false, profileId);

			return { metadataId, rewatch: false };
		});
	}

	private async setSeriesRule(metadataId: string, field: SeriesRuleField, present: boolean, profileId: string | undefined): Promise<void> {
		assertProfileId(profileId);
		if (metadataId.length === 0) {
			throw new DomainError("validation", "A series id is required", { code: "next_up.metadata_id_required" });
		}

		const rules = await this.repository.getNextUpRules({ profileId });
		const ids = present ? unique([...rules[field], metadataId]) : rules[field].filter((id) => id !== metadataId);
		await this.repository.setNextUpRules({ profileId, rules: { ...rules, [field]: ids } });
		invalidateProfileResponseBodies(profileId);
	}
}

export const nextUpRulesService = new NextUpRulesService();
