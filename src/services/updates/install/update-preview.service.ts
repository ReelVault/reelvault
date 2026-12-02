import type { AdminUpdateRelease } from "@reelvault/sdk/common";
import type { UpdateComponent, UpdateInstallType } from "@/services/updates/update-environment.utils";
import { checksumForFile, findReleaseAsset } from "@/services/updates/update-release.utils";
import { readPreviousVersion } from "@/services/updates/update-swap.utils";
import { guardedFetch } from "@/utils/url-guard.utils";
import {
	assertDiskSpace,
	assertInstallSupported,
	assertNewerReleaseAvailable,
	assertNoActiveStreams,
	assertRollbackPreconditions,
} from "./preconditions.guard";
import type { UpdateInstallState, UpdateProgressAction } from "./shared.types";
import { installedVersion } from "./shared.utils";

/** What the admin is asked to confirm; every field also binds the single-use token to this state. */
export interface UpdateActionPlan {
	action: UpdateProgressAction;
	target: UpdateComponent;
	installType: UpdateInstallType;
	fromVersion: string | null;
	targetVersion: string;
	assetName: string | null;
	assetSize: number | null;
	checksum: string | null;
	force: boolean;
	activeStreams: number;
}

export interface UpdateActionPreview {
	plan: UpdateActionPlan;
	fingerprint: string;
}

function previewOf(plan: UpdateActionPlan): UpdateActionPreview {
	// Fixed property order: the same state must produce the same fingerprint on preview and on confirm.
	return { plan, fingerprint: JSON.stringify(plan) };
}

/** The expected digest from the release's SHA256SUMS.txt; a missing listing stays unknown. */
async function expectedChecksum(state: UpdateInstallState, release: AdminUpdateRelease, assetName: string): Promise<string | null> {
	const listing = release.assets.find((asset) => asset.name === "SHA256SUMS.txt");
	if (!listing) return null;

	try {
		const fetcher = state.archiveFetcher ?? guardedFetch;
		const response = await fetcher(listing.url, { signal: AbortSignal.timeout(60_000) });
		if (!response.ok) return null;

		return checksumForFile(await response.text(), assetName) ?? null;
	} catch {
		return null;
	}
}

/**
 * Runs exactly the guards of the real action, then describes it — no job, no history row, no restart.
 * The caller uses the fingerprint to issue and to verify a single-use confirmation token.
 */
export async function buildUpdateActionPlan(
	state: UpdateInstallState,
	action: UpdateProgressAction,
	target: UpdateComponent,
	force: boolean,
): Promise<UpdateActionPreview> {
	if (action === "update-install") {
		assertInstallSupported(state);
		assertNoActiveStreams(state, target, force);
		const release = await assertNewerReleaseAvailable(state, target);
		await assertDiskSpace(state, target, release);

		const asset = findReleaseAsset(release, target);
		const assetName = asset?.name ?? null;
		let checksum: string | null = null;
		if (assetName) checksum = await expectedChecksum(state, release, assetName);

		return previewOf({
			action,
			target,
			installType: state.installType,
			fromVersion: installedVersion(state, target),
			targetVersion: release.version,
			assetName,
			assetSize: asset?.size ?? null,
			checksum,
			force,
			activeStreams: state.countActiveStreams(),
		});
	}

	assertRollbackPreconditions(state, target);
	assertNoActiveStreams(state, target, force);

	return previewOf({
		action,
		target,
		installType: state.installType,
		fromVersion: installedVersion(state, target),
		targetVersion: readPreviousVersion(state.root, target),
		assetName: null,
		assetSize: null,
		checksum: null,
		force,
		activeStreams: state.countActiveStreams(),
	});
}
