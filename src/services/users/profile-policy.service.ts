import { serverConfig } from "@/config/server/server.config";
import { profilesRepository } from "@/repositories/profiles.repository";

/** Same vocabulary as the server-wide Kids ceiling, reused for every profile. */
export const RATING_CEILING_OPTIONS = [
	"G",
	"PG",
	"PG-13",
	"R",
	"NC-17",
	"TV-Y",
	"TV-Y7",
	"TV-G",
	"TV-PG",
	"TV-14",
	"TV-MA",
	"unrestricted",
] as const;

export type RatingCeiling = (typeof RATING_CEILING_OPTIONS)[number];

const RATING_CEILING_SET = new Set<string>(RATING_CEILING_OPTIONS);

export function isRatingCeiling(value: string): value is RatingCeiling {
	return RATING_CEILING_SET.has(value);
}

export interface ProfilePolicy {
	readonly ceiling: RatingCeiling;
	readonly includeUnrated: boolean;
	readonly blockPlayback: boolean;
	readonly blockProfileCreation: boolean;
}

const UNRESTRICTED: ProfilePolicy = {
	ceiling: "unrestricted",
	includeUnrated: true,
	blockPlayback: false,
	blockProfileCreation: false,
};

/** Kids is only a preset; explicit profile columns win over it. */
export async function resolveProfilePolicy(profileId: string | undefined): Promise<ProfilePolicy> {
	if (!profileId) return UNRESTRICTED;
	const profile = await profilesRepository.findByPrimaryId({ primaryId: profileId });
	if (!profile) return UNRESTRICTED;

	const kidsPreset = profile.kids;
	const explicitCeiling = profile.ratingCeiling;
	let ceiling: RatingCeiling = "unrestricted";
	if (typeof explicitCeiling === "string" && isRatingCeiling(explicitCeiling)) {
		ceiling = explicitCeiling;
	} else if (kidsPreset) {
		ceiling = serverConfig.profiles.kids.maxContentRating;
	}

	return {
		ceiling,
		includeUnrated: typeof profile.ratingCeiling === "string" || kidsPreset ? serverConfig.profiles.kids.includeUnrated : true,
		blockPlayback: profile.blockPlayback,
		blockProfileCreation: profile.blockProfileCreation,
	};
}
