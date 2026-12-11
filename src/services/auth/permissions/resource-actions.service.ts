import type { ActionDecision, Permission, ResourceActions, ServerCapabilities, User } from "@reelvault/sdk/common";
import { getPermissions } from "./permission.service";

/** The session facts an action map may depend on. No request, database or clock is read here. */
export interface ResourceActionContext {
	permissions: readonly Permission[];
	capabilities: ServerCapabilities;
	hasProfile: boolean;
}

/** A file only needs its enabled flag to decide whether playback or download can work. */
export interface PlayableFile {
	isEnabled?: boolean | undefined;
}

/** Derives the pure decision inputs from a resolved session and the live server capabilities. */
export function toResourceActionContext(
	user: Pick<User, "role"> | null | undefined,
	profile: { id: string } | null | undefined,
	capabilities: ServerCapabilities,
): ResourceActionContext {
	return { permissions: getPermissions(user), capabilities, hasProfile: Boolean(profile?.id) };
}

/** Adds the optional action block to a detail DTO without shipping `actions: undefined`. */
export function withActions<T extends object>(dto: T, actions: ResourceActions | undefined): T {
	if (actions) return Object.assign(dto, { actions });

	return dto;
}

const ALLOWED: ActionDecision = Object.freeze({ allowed: true });

function denied(reason: string): ActionDecision {
	return { allowed: false, reason };
}

function permissionDecision(context: ResourceActionContext, permission: Permission): ActionDecision {
	return context.permissions.includes(permission) ? ALLOWED : denied("permission.denied");
}

function playDecision(context: ResourceActionContext, files: readonly PlayableFile[]): ActionDecision {
	if (!context.hasProfile) return denied("play.profile_required");
	if (files.length === 0) return denied("play.no_files");
	if (files.every((file) => file.isEnabled === false)) return denied("play.unavailable");

	return ALLOWED;
}

function downloadDecision(context: ResourceActionContext, files: readonly PlayableFile[]): ActionDecision {
	if (!context.hasProfile) return denied("download.profile_required");
	if (!context.capabilities.downloads) return denied("download.disabled");
	if (files.length === 0) return denied("download.no_files");
	if (files.every((file) => file.isEnabled === false)) return denied("download.unavailable");

	return ALLOWED;
}

/** Server-owned policy for a title: playback follows its files, management follows the catalog permissions. */
export function metadataActions(input: ResourceActionContext & { mediaFiles: readonly PlayableFile[] }): ResourceActions {
	return {
		play: playDecision(input, input.mediaFiles),
		download: downloadDecision(input, input.mediaFiles),
		edit: permissionDecision(input, "metadata.edit"),
		delete: permissionDecision(input, "metadata.delete"),
		refresh: permissionDecision(input, "metadata.refresh"),
		identify: permissionDecision(input, "metadata.edit"),
		manage: permissionDecision(input, "metadata.edit"),
	};
}

/** Server-owned policy for one media file: the file itself decides play and download availability. */
export function mediaFileActions(input: ResourceActionContext & { mediaFile: PlayableFile }): ResourceActions {
	const files = [input.mediaFile];

	return {
		play: playDecision(input, files),
		download: downloadDecision(input, files),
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
