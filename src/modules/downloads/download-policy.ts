import { downloadsPolicyForPath, loadPathPolicyEntries } from "@/services/policies/library-policy.service";
import { DomainError } from "@/utils/errors/domain.errors";

/** Options of preparing one download; bulk callers share one loaded library-path check. */
export interface PrepareDownloadOptions {
	forceQuota?: boolean | undefined;
	promote?: boolean | undefined;
	downloadsEnabledForPath?: ((filePath: string) => boolean) | undefined;
}

/** The library/path veto carries no media file id: ids are not user-facing error data. */
function downloadsDisabled(): DomainError {
	return new DomainError("forbidden", "Downloads are disabled for this library", { code: "downloads.disabled" });
}

/** One library-paths load for the whole batch, checked per distinct source path. */
export async function assertDownloadsEnabledForPaths(paths: readonly string[]): Promise<void> {
	const distinct = [...new Set(paths.filter(Boolean))];
	if (distinct.length === 0) return;

	const entries = await loadPathPolicyEntries();
	for (const filePath of distinct) {
		if (downloadsPolicyForPath(entries, filePath) === "disabled") throw downloadsDisabled();
	}
}

/** One file's library check: against the caller's loaded entries when given, else a fresh load. */
export async function assertDownloadsEnabledForFilePath(filePath: string, enabledForPath?: (filePath: string) => boolean): Promise<void> {
	if (enabledForPath) {
		if (!enabledForPath(filePath)) throw downloadsDisabled();
		return;
	}

	await assertDownloadsEnabledForPaths([filePath]);
}
