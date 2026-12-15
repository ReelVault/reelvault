export interface PreferredMediaFileCandidate {
	id: string;
	isDefault?: boolean | undefined;
	updatedAt?: Date | undefined;
}

/**
 * The server's preferred-file rule: a default file wins, else the file with
 * the newest `updatedAt`; equal timestamps break deterministically by id.
 */
export function selectPreferredMediaFile<T extends PreferredMediaFileCandidate>(mediaFiles: readonly T[]): T | undefined {
	let newest: T | undefined;
	let newestDefault: T | undefined;
	for (const mediaFile of mediaFiles) {
		const target = mediaFile.isDefault ? newestDefault : newest;
		const targetTime = target?.updatedAt?.getTime() ?? 0;
		const mediaFileTime = mediaFile.updatedAt?.getTime() ?? 0;
		if (!target || mediaFileTime > targetTime || (mediaFileTime === targetTime && mediaFile.id < target.id)) {
			if (mediaFile.isDefault) newestDefault = mediaFile;
			else newest = mediaFile;
		}
	}

	return newestDefault ?? newest;
}
