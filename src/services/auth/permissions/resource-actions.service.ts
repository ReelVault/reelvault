import type { ActionDecision, ApiKeyScope, ErrorCode, Permission, ResourceActions, ServerCapabilities, User } from "@reelvault/sdk/common";

import type { ResolvedProfilePolicy } from "@/services/users/profiles/profile-policy.service";

import { getPermissions, getProfilePermissions } from "./permission.service";

/** The resolved profile-policy flags an action map may depend on. */
export type ActionPolicyBlocks = Pick<ResolvedProfilePolicy, "blockPlayback" | "blockDownloads"> &
	Partial<Pick<ResolvedProfilePolicy, "lockSwitching">>;

/** The session facts an action map may depend on. No request, database or clock is read here. */
export interface ResourceActionContext {
	permissions: readonly Permission[];
	capabilities: ServerCapabilities;
	hasProfile: boolean;
	blockPlayback: boolean;
	blockDownloads: boolean;
}

/** A file only needs its enabled flag to decide whether playback or download can work. */
export interface PlayableFile {
	isEnabled?: boolean | undefined;
}

/** The two file facts play/download decisions need, so a caller need not load the files to count them. */
export interface MediaFileActionCounts {
	readonly fileCount: number;
	readonly enabledCount: number;
}

function countsFromFiles(files: readonly PlayableFile[]): MediaFileActionCounts {
	let enabledCount = 0;
	for (const file of files) {
		if (file.isEnabled !== false) enabledCount++;
	}

	return { fileCount: files.length, enabledCount };
}

/**
 * Derives the pure decision inputs from a resolved session and the live server capabilities.
 * `policy` is the caller's already-resolved profile policy (resolved server-side from the
 * session profile, never from the request); omitted means an unrestricted profile.
 */
export function toResourceActionContext(
	user: Pick<User, "role"> | null | undefined,
	profile: { id: string } | null | undefined,
	capabilities: ServerCapabilities,
	policy?: ActionPolicyBlocks,
	apiKeyScope?: ApiKeyScope,
): ResourceActionContext {
	let permissions: readonly Permission[];
	if (policy) {
		permissions = getProfilePermissions(user, { lockSwitching: policy.lockSwitching === true }, apiKeyScope);
	} else {
		permissions = getPermissions(user, apiKeyScope);
	}

	return {
		permissions,
		capabilities,
		hasProfile: Boolean(profile?.id),
		blockPlayback: policy?.blockPlayback === true,
		blockDownloads: policy?.blockDownloads === true,
	};
}

/** Adds the optional action block to a detail DTO without shipping `actions: undefined`. */
export function withActions<T extends object>(dto: T, actions: ResourceActions | undefined): T {
	if (actions) return Object.assign(dto, { actions });

	return dto;
}

const ALLOWED: ActionDecision = Object.freeze({ allowed: true });

function denied(code: ErrorCode): ActionDecision {
	return { allowed: false, code };
}

function permissionDecision(context: ResourceActionContext, permission: Permission): ActionDecision {
	return context.permissions.includes(permission) ? ALLOWED : denied("permission.denied");
}

function playDecision(context: ResourceActionContext, counts: MediaFileActionCounts): ActionDecision {
	if (!context.hasProfile) return denied("play.profile_required");
	// Mirrors execution: the stream-access guard refuses a playback-blocked profile first.
	if (context.blockPlayback) return denied("profile.playback_blocked");
	if (counts.fileCount === 0) return denied("play.no_files");
	if (counts.enabledCount === 0) return denied("play.unavailable");

	return ALLOWED;
}

function downloadDecision(context: ResourceActionContext, counts: MediaFileActionCounts): ActionDecision {
	if (!context.hasProfile) return denied("download.profile_required");
	// Mirrors execution order (smart downloads and the stream-access guard): playback block first.
	if (context.blockPlayback) return denied("profile.playback_blocked");
	if (context.blockDownloads) return denied("profile.downloads_blocked");
	if (!context.capabilities.downloads) return denied("download.disabled");
	if (counts.fileCount === 0) return denied("download.no_files");
	if (counts.enabledCount === 0) return denied("download.unavailable");

	return ALLOWED;
}

/** Server-owned policy for a title from its file counts: playback follows its files, management follows the catalog permissions. */
export function metadataActionsFromCounts(input: ResourceActionContext & { mediaFileCounts: MediaFileActionCounts }): ResourceActions {
	return {
		play: playDecision(input, input.mediaFileCounts),
		download: downloadDecision(input, input.mediaFileCounts),
		edit: permissionDecision(input, "metadata.edit"),
		delete: permissionDecision(input, "metadata.delete"),
		refresh: permissionDecision(input, "metadata.refresh"),
		identify: permissionDecision(input, "metadata.edit"),
		manage: permissionDecision(input, "metadata.edit"),
	};
}

/** Server-owned policy for a title whose files are already loaded, as in the details bundle. */
export function metadataActions(input: ResourceActionContext & { mediaFiles: readonly PlayableFile[] }): ResourceActions {
	return metadataActionsFromCounts({ ...input, mediaFileCounts: countsFromFiles(input.mediaFiles) });
}

/** Server-owned policy for one media file: the file itself decides play and download availability. */
export function mediaFileActions(input: ResourceActionContext & { mediaFile: PlayableFile }): ResourceActions {
	const counts = countsFromFiles([input.mediaFile]);

	return {
		play: playDecision(input, counts),
		download: downloadDecision(input, counts),
		edit: permissionDecision(input, "media.manage"),
		delete: permissionDecision(input, "media.manage"),
		refresh: permissionDecision(input, "media.manage"),
		identify: permissionDecision(input, "media.manage"),
		manage: permissionDecision(input, "media.manage"),
	};
}

/** Server-owned policy for a collection: only catalog management is offered. */
export function collectionActions(context: ResourceActionContext): ResourceActions {
	return { manage: permissionDecision(context, "metadata.edit") };
}

/** Server-owned policy for a library: only library management is offered. */
export function libraryActions(context: ResourceActionContext): ResourceActions {
	return { manage: permissionDecision(context, "library.manage") };
}
