import type { RecommendationCandidateRow, RecommendationSeedRow } from "@/repositories/users/discover/discover-recommendations.reader";
import type { RecommendationSeedSet } from "@/services/users/recommendations/recommendation-seed.builder";
import type { RecommendationTasteProfile } from "@/services/users/recommendations/recommendation-taste.builder";
import type { RecommendationItemVector } from "@/services/users/recommendations/recommendation-vector.builder";
import type { RecommendationFeatureStats } from "@/utils/recommendation/recommendation-feature.utils";

/** Inputs shared by the request-path and background recommendation scoring passes. */
export interface RecommendationStages {
	seeds: RecommendationSeedRow[];
	seedSet: RecommendationSeedSet;
	profile: RecommendationTasteProfile;
	stats: RecommendationFeatureStats;
	generation: number;
	candidates: RecommendationCandidateRow[];
	candidateVectors: ReadonlyMap<string, RecommendationItemVector>;
	similarityScale: number;
	smallCatalog: boolean;
}
