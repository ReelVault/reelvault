import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import type { ArchiveFetcher } from "@/plugins/catalog/plugin-package/download.fetcher";
import type { RestartScheduler, UpdateActionOptions, UpdateInstallState, UpdateJob } from "@/services/updates/install/update-install.types";
import { createLogger } from "@/utils/logging/logger.utils";

import { cancelInstall, cleanupStaleArtifacts, startInstall, startInstallAll, startRollback } from "./install/actions.service";
import { defaultRestartScheduler } from "./install/restart.scheduler";
import {
	buildInstallAllPreview,
	buildUpdateActionPlan,
	type InstallAllPreview,
	type UpdateActionPreview,
} from "./install/update-preview.service";
import {
	detectFlavor,
	detectInstallType,
	isPreviousVersionPresent,
	resolveInstallRoot,
	type UpdateComponent,
	type UpdateFlavor,
	type UpdateInstallType,
} from "./update-environment.utils";

interface UpdateServiceOptions {
	root?: string | undefined;
	installType?: UpdateInstallType | undefined;
	flavor?: UpdateFlavor | undefined;
	restartScheduler?: RestartScheduler | undefined;
	/** Test seam — overrides the SSRF-guarded fetcher for archive downloads. */
	archiveFetcher?: ArchiveFetcher | undefined;
	/** Test seam — counts the streams a server restart would end; defaults to the live streaming manager. */
	countActiveStreams?: (() => number) | undefined;
}

export class UpdateInstallService {
	readonly serviceName = "UpdateInstallService";
	readonly logger = createLogger("UpdateInstallService");

	private readonly state: UpdateInstallState;

	constructor(options: UpdateServiceOptions = {}) {
		const root = options.root ?? resolveInstallRoot();
		this.state = {
			logger: this.logger,
			root,
			installType: options.installType ?? detectInstallType(root),
			flavor: options.flavor ?? detectFlavor(root),
			restartScheduler: options.restartScheduler ?? defaultRestartScheduler(),
			archiveFetcher: options.archiveFetcher,
			countActiveStreams: options.countActiveStreams ?? (() => streamingManager.getAllActiveSessions().length),
			job: null,
			cancelController: null,
			lastServerError: null,
			lastWebError: null,
		};
	}

	getJob(): UpdateJob | null {
		return this.state.job;
	}

	getLastError(target: UpdateComponent): string | null {
		return target === "server" ? this.state.lastServerError : this.state.lastWebError;
	}

	getInstallType(): UpdateInstallType {
		return this.state.installType;
	}

	getFlavor(): UpdateFlavor {
		return this.state.flavor;
	}

	/** Streams a restart would end; the update-status DTO reports this as an action reason. */
	countActiveStreams(): number {
		return this.state.countActiveStreams();
	}

	isRollbackAvailable(target: UpdateComponent): boolean {
		return this.state.installType === "archive" && isPreviousVersionPresent(target, this.state.root);
	}

	/** Removes scratch directories left behind by an interrupted update. */
	async cleanupStaleArtifacts(): Promise<void> {
		await cleanupStaleArtifacts(this.state);
	}

	/** Read-only description of an install: runs its guards, starts no job and writes no history. */
	async previewInstall(target: UpdateComponent, force = false): Promise<UpdateActionPreview> {
		return await buildUpdateActionPlan(this.state, "update-install", target, force);
	}

	/** Read-only description of a rollback, using the same guards as the real action. */
	async previewRollback(target: UpdateComponent, force = false): Promise<UpdateActionPreview> {
		return await buildUpdateActionPlan(this.state, "update-rollback", target, force);
	}

	/** Read-only description of a combined install of the server and the web UI, using the same guards as the real action. */
	async previewInstallAll(force = false): Promise<InstallAllPreview> {
		return await buildInstallAllPreview(this.state, force);
	}

	async startInstallAll(
		actorUserId: string | null = null,
		options: UpdateActionOptions = {},
	): Promise<{ started: boolean; versions: { server: string; web: string } }> {
		return await startInstallAll(this.state, actorUserId, options);
	}

	async startInstall(
		target: UpdateComponent,
		actorUserId: string | null = null,
		options: UpdateActionOptions = {},
	): Promise<{ started: boolean; target: UpdateComponent; version: string }> {
		return await startInstall(this.state, target, actorUserId, options);
	}

	async startRollback(
		target: UpdateComponent,
		actorUserId: string | null = null,
		options: UpdateActionOptions = {},
	): Promise<{ started: boolean; target: UpdateComponent; version: string }> {
		return await startRollback(this.state, target, actorUserId, options);
	}

	/**
	 * Stops an install that has not replaced any file yet. The download aborts at once; the
	 * extraction and checksum stages stop at their next checkpoint. A swap in progress always completes.
	 */
	cancelInstall(target: UpdateComponent): { target: UpdateComponent } {
		return cancelInstall(this.state, target);
	}
}

export const updateInstallService = new UpdateInstallService();
