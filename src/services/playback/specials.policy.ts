import { DEFAULT_SPECIALS_POLICY, type SpecialsPolicy } from "@/config/playback-rules.config";

interface EpisodeType {
	episodeType?: string | null | undefined;
}

/** A special is a non-regular episode, wherever its season row puts it. */
export function isSpecialEpisode(episode: EpisodeType): boolean {
	return (episode.episodeType ?? "regular") === "special";
}

/** Number of specials the title has, whatever the profile's display policy. */
export function countSpecials(episodes: readonly EpisodeType[]): number {
	let count = 0;
	for (const episode of episodes) {
		if (isSpecialEpisode(episode)) count++;
	}

	return count;
}

export function resolveSpecialsPolicy(policies: Readonly<Record<string, SpecialsPolicy>>, metadataId: string): SpecialsPolicy {
	return policies[metadataId] ?? DEFAULT_SPECIALS_POLICY;
}

/** Specials join the numbered order only under the season-zero policy; both other policies keep them out of Next Up. */
export function nextUpEpisodes<E extends EpisodeType>(episodes: readonly E[], policy: SpecialsPolicy): E[] {
	if (policy === "seasonZero") return [...episodes];

	return episodes.filter((episode) => !isSpecialEpisode(episode));
}

/** Hidden removes specials from the title's episode list; separate and season zero still show them. */
export function listedEpisodes<E extends EpisodeType>(episodes: readonly E[], policy: SpecialsPolicy): E[] {
	if (policy === "hidden") return episodes.filter((episode) => !isSpecialEpisode(episode));

	return [...episodes];
}
