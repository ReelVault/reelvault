import { episodeRangeTargets, extractSeasonEpisode } from "@/modules/recognition/utils/recognition.utils";

export interface ParsedEpisodeNumbers {
	readonly season: number;
	readonly number: number;
	readonly episodeEnd?: number | undefined;
}

/** Season and episode a file name carries, through the same parser online recognition uses. */
export function parseEpisode(fileName: string): ParsedEpisodeNumbers | undefined {
	const { season, episode, episodeEnd } = extractSeasonEpisode(fileName);
	if (season === undefined || episode === undefined) return undefined;

	return {
		season,
		number: episode,
		...(episodeEnd === undefined ? {} : { episodeEnd }),
	};
}

/** Every episode a parsed name covers, expanding a range only within the shared span cap. */
export function coveredEpisodeNumbers(episode: ParsedEpisodeNumbers): number[] {
	const identity = { title: "", type: "episode" as const, episode: episode.number, episodeEnd: episode.episodeEnd };

	return episodeRangeTargets(identity) ?? [episode.number];
}
