/** One episode's candidate media file for a season download. */
export interface SeasonFileCandidate {
	mediaFileId: string;
	isDefault: boolean;
	sizeBytes: number;
}

/** The default file of an episode wins; otherwise the first file seen is kept. */
export function preferDefaultFile(current: SeasonFileCandidate | null, candidate: SeasonFileCandidate | null): SeasonFileCandidate | null {
	if (!current) return candidate;
	if (candidate?.isDefault && !current.isDefault) return candidate;

	return current;
}
