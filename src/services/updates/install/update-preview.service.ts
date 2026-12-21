import type { AdminUpdateInstallAllPlan, AdminUpdateRelease } from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import { contractVersionOf } from "@/config/version.constants";
import { readPluginManifests } from "@/plugins/lifecycle/host/plugin-directory.reader";
import type { UpdateComponent, UpdateInstallType } from "@/services/updates/update-environment.utils";
import { checksumForFile, findReleaseAsset } from "@/services/updates/update-release.utils";
import { readPreviousMetadata } from "@/services/updates/update-swap.utils";
import { readResponseTextBounded } from "@/utils/filesystem/file.utils";
import { guardedFetch } from "@/utils/http/url-guard.utils";
import { isNewerVersion } from "@/utils/release/semver.utils";

import {
	assertDiskSpace,
	assertInstallAllReleases,
	assertInstallSupported,
	assertNewerReleaseAvailable,
	assertNoActiveStreams,
	assertRollbackPreconditions,
	type InstallAllComponent,
} from "./preconditions.guard";
import type { UpdateInstallState, UpdateProgressAction } from "./update-install.types";
import { CHECKSUM_LISTING_MAX_BYTES, checksumListingTooLarge, installAllComponentVersions, installedVersion } from "./update-install.utils";

/** One installed plugin whose manifest floor is newer than the version a rollback would restore. */
export interface IncompatibleRollbackPlugin {
	id: string;
	minServerVersion: string;
}

/** What the admin is asked to confirm; every field also binds the single-use token to this state. */
export interface UpdateActionPlan {
	action: Extract<UpdateProgressAction, "update-install" | "update-rollback">;
	target: UpdateComponent;
	installType: UpdateInstallType;
	fromVersion: string | null;
	targetVersion: string;
	assetName: string | null;
	assetSize: number | null;
	checksum: string | null;
	force: boolean;
	activeStreams: number;
	/** Rollback only: pre-update database backup linked to this rollback point. */
	backupFileName?: string | null;
	/** Rollback only: API contract recorded with the previous version. */
	previousApiContractVersion?: string | null;
	/** Rollback only: latest database migration tag recorded with the previous version. */
	previousSchemaVersion?: string | null;
	/** Rollback only: plugins whose `minServerVersion` exceeds the restored server version. */
	incompatiblePlugins?: IncompatibleRollbackPlugin[];
}

/** Installed plugins whose manifest floor is above `serverVersion`, sorted by id. */
async function incompatiblePluginsForVersion(serverVersion: string): Promise<IncompatibleRollbackPlugin[]> {
	const incompatible: IncompatibleRollbackPlugin[] = [];
	try {
		for await (const { manifest } of readPluginManifests(serverConfig.paths.plugins)) {
			if (manifest.minServerVersion && isNewerVersion(manifest.minServerVersion, serverVersion)) {
				incompatible.push({ id: manifest.id, minServerVersion: manifest.minServerVersion });
			}
		}
	} catch {
		// An unreadable plugins root must not block the preview; the admin still sees contract/schema/backup fields.
	}

	return incompatible.toSorted((left, right) => left.id.localeCompare(right.id));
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

		return checksumForFile(await readResponseTextBounded(response, CHECKSUM_LISTING_MAX_BYTES, checksumListingTooLarge), assetName) ?? null;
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
	action: Extract<UpdateProgressAction, "update-install" | "update-rollback">,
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
	const previous = readPreviousMetadata(state.root, target);
	let incompatiblePlugins: IncompatibleRollbackPlugin[] = [];
	if (target === "server") incompatiblePlugins = await incompatiblePluginsForVersion(previous.version);

	return previewOf({
		action,
		target,
		installType: state.installType,
		fromVersion: installedVersion(state, target),
		targetVersion: previous.version,
		assetName: null,
		assetSize: null,
		checksum: null,
		force,
		activeStreams: state.countActiveStreams(),
		backupFileName: previous.backupFileName,
		previousApiContractVersion: previous.apiContractVersion,
		previousSchemaVersion: previous.schemaVersion,
		incompatiblePlugins,
	});
}

/** What the admin confirms for a combined install, and the fingerprint that binds its token to both archives. */
export interface InstallAllPreview {
	plan: AdminUpdateInstallAllPlan;
	fingerprint: string;
}

/**
 * Runs exactly the guards of the combined install, then describes it: no job, no history row, no restart. The
 * fingerprint covers both component plans and both archives, so a token cannot confirm only half of the install.
 */
export async function buildInstallAllPreview(state: UpdateInstallState, force: boolean): Promise<InstallAllPreview> {
	const releases = await assertInstallAllReleases(state, force);
	const plan: AdminUpdateInstallAllPlan = {
		components: installAllComponentVersions(state, releases),
		apiContractVersion: contractVersionOf(releases.server.release.version),
		activeStreams: state.countActiveStreams(),
		force,
	};
	const archives = {
		server: await archiveIdentity(state, releases.server),
		web: await archiveIdentity(state, releases.web),
	};

	// Fixed property order: the same state must produce the same fingerprint on preview and on confirm.
	return { plan, fingerprint: JSON.stringify({ plan, archives }) };
}

async function archiveIdentity(state: UpdateInstallState, component: InstallAllComponent) {
	return {
		name: component.asset.name,
		size: component.asset.size,
		checksum: await expectedChecksum(state, component.release, component.asset.name),
	};
}
