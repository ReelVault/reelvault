import type { ErrorCode, MetadataCandidate } from "@reelvault/sdk/common";
import {
	type ArtifactCreationCandidate,
	type DownloadQueueCandidate,
	type LibraryCreationCandidate,
	type MediaRecognitionCandidate,
	type NotificationCreationCandidate,
	PluginHookRejection,
	type ProfileCreationCandidate,
	type SeekCandidate,
	type SettingsUpdateCandidate,
	type StreamInitCandidate,
	type UserCreationCandidate,
	type UserDeletionCandidate,
	type UserLoginCandidate,
	type UserRegistrationCandidate,
} from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { runWithoutPluginRequestContext } from "@/plugins/lifecycle/host/plugin-request-context.store";
import { deepFreeze } from "@/system/extensions/plugin.object.utils";
import { withTimeoutIfThenable } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

import { PluginHandlerTable } from "./plugin-handler.registry";

/**
 * Every "before" hook core runs, keyed by name, with the candidate its chain
 * transforms. A hook receives the candidate frozen and returns a replacement, or
 * nothing to keep it; `rejectPluginHook()` stops the action.
 *
 * Opening a new hook point is two steps: add its candidate here, then call
 * `pluginHookBus.run(name, candidate)` where core is about to act. The call site
 * validates what the chain returns, because only it knows which fields a plugin
 * may change.
 */
export interface PluginHookCandidates {
	beforeArtifactCreate: ArtifactCreationCandidate;
	beforeMediaRecognition: MediaRecognitionCandidate;
	beforeMetadataSave: MetadataCandidate;
	beforeUserRegister: UserRegistrationCandidate;
	beforeUserLogin: UserLoginCandidate;
	beforeUserCreate: UserCreationCandidate;
	beforeUserDelete: UserDeletionCandidate;
	beforeProfileCreate: ProfileCreationCandidate;
	beforeStreamInit: StreamInitCandidate;
	beforeSeek: SeekCandidate;
	beforeDownloadQueue: DownloadQueueCandidate;
	beforeNotificationCreate: NotificationCreationCandidate;
	beforeLibraryCreate: LibraryCreationCandidate;
	beforeSettingsUpdate: SettingsUpdateCandidate;
}

export type PluginHookName = keyof PluginHookCandidates;

/** Hook point names shared with the plugin host capability; the SDK type is fixed externally. */
export const PLUGIN_HOOK_NAMES = {
	artifactCreate: "beforeArtifactCreate",
	mediaRecognition: "beforeMediaRecognition",
	metadataSave: "beforeMetadataSave",
	userRegister: "beforeUserRegister",
	userLogin: "beforeUserLogin",
	userCreate: "beforeUserCreate",
	userDelete: "beforeUserDelete",
	profileCreate: "beforeProfileCreate",
	streamInit: "beforeStreamInit",
	seek: "beforeSeek",
	downloadQueue: "beforeDownloadQueue",
	notificationCreate: "beforeNotificationCreate",
	libraryCreate: "beforeLibraryCreate",
	settingsUpdate: "beforeSettingsUpdate",
} as const satisfies Record<string, PluginHookName>;

/** Code of the error a call site raises when a hook changed a field it may not change, or left an allowed one invalid. */
export const PLUGIN_HOOK_CANDIDATE_INVALID = "plugin.hook_candidate_invalid" satisfies ErrorCode;

/** The refusal for a hook result the call site will not apply. */
export function hookCandidateInvalid(hook: PluginHookName, field: string): DomainError {
	return new DomainError("validation", `Plugin ${hook} hook returned an invalid ${field}`, {
		code: PLUGIN_HOOK_CANDIDATE_INVALID,
		params: { hook, field },
	});
}

/**
 * Refuses a hook result that changed any field outside `mutableFields`. The call site then checks
 * each mutable field itself, because only it knows the rules for that field.
 */
export function assertHookChangesAllowed(hook: PluginHookName, original: object, changed: object, mutableFields: readonly string[]): void {
	if (changed === original) return;

	for (const field of Object.keys(original)) {
		if (mutableFields.includes(field)) continue;
		if (Bun.deepEquals(Reflect.get(original, field), Reflect.get(changed, field))) continue;

		throw hookCandidateInvalid(hook, field);
	}

	for (const field of Object.keys(changed)) {
		if (Object.hasOwn(original, field)) continue;
		if (mutableFields.includes(field)) continue;
		if (Bun.deepEquals(undefined, Reflect.get(changed, field))) continue;

		throw hookCandidateInvalid(hook, field);
	}
}

export type PluginCandidateHook<N extends PluginHookName> = (input: {
	readonly candidate: Readonly<PluginHookCandidates[N]>;
}) => PluginHookCandidates[N] | undefined | Promise<PluginHookCandidates[N] | undefined>;

type PluginHookTables = { [N in PluginHookName]: PluginHandlerTable<PluginCandidateHook<N>> };

export class PluginHookBus {
	readonly serviceName = "PluginHookBus";
	readonly logger = createLogger("PluginHookBus");

	private readonly tables: PluginHookTables = {
		[PLUGIN_HOOK_NAMES.artifactCreate]: new PluginHandlerTable(),
		[PLUGIN_HOOK_NAMES.mediaRecognition]: new PluginHandlerTable(),
		[PLUGIN_HOOK_NAMES.metadataSave]: new PluginHandlerTable(),
		[PLUGIN_HOOK_NAMES.userRegister]: new PluginHandlerTable(),
		[PLUGIN_HOOK_NAMES.userLogin]: new PluginHandlerTable(),
		[PLUGIN_HOOK_NAMES.userCreate]: new PluginHandlerTable(),
		[PLUGIN_HOOK_NAMES.userDelete]: new PluginHandlerTable(),
		[PLUGIN_HOOK_NAMES.profileCreate]: new PluginHandlerTable(),
		[PLUGIN_HOOK_NAMES.streamInit]: new PluginHandlerTable(),
		[PLUGIN_HOOK_NAMES.seek]: new PluginHandlerTable(),
		[PLUGIN_HOOK_NAMES.downloadQueue]: new PluginHandlerTable(),
		[PLUGIN_HOOK_NAMES.notificationCreate]: new PluginHandlerTable(),
		[PLUGIN_HOOK_NAMES.libraryCreate]: new PluginHandlerTable(),
		[PLUGIN_HOOK_NAMES.settingsUpdate]: new PluginHandlerTable(),
	};
	private readonly timeoutMs: number;

	constructor(timeoutMs = serverConfig.plugins.runtime.hookTimeoutMs) {
		this.timeoutMs = timeoutMs;
	}

	register<N extends PluginHookName>(pluginId: string, name: N, hook: PluginCandidateHook<N>): () => void {
		const table: PluginHandlerTable<PluginCandidateHook<N>> = this.tables[name];

		return table.register(pluginId, hook);
	}

	/** Whether any hook is registered for `name`; callers can skip work whose only purpose is feeding the hook. */
	hasHandlers(name: PluginHookName): boolean {
		return this.tables[name].size > 0;
	}

	/** Hook points this plugin registered on, in declaration order; no handler is exposed. */
	listHookNames(pluginId: string): PluginHookName[] {
		const names: PluginHookName[] = [];
		for (const name of Object.values(PLUGIN_HOOK_NAMES)) {
			if (this.tables[name].has(pluginId)) names.push(name);
		}

		return names;
	}

	/**
	 * Runs every hook of `name` in registration order. The candidate is cloned and
	 * frozen once, so no hook can mutate the caller's object; a returned value is
	 * frozen in place and becomes the next hook's input. A hook that throws
	 * `PluginHookRejection` aborts the chain as a forbidden `plugin.hook_rejected`
	 * error naming the hook and plugin; any other failure (a timeout included) is
	 * logged and skipped.
	 */
	async run<N extends PluginHookName>(name: N, candidate: PluginHookCandidates[N]): Promise<PluginHookCandidates[N]> {
		const table: PluginHandlerTable<PluginCandidateHook<N>> = this.tables[name];
		if (table.size === 0) return candidate;

		const timeoutLabel = `Plugin ${name} hook`;

		let transformed = candidate;
		let frozenInput: Readonly<PluginHookCandidates[N]> = deepFreeze(structuredClone(candidate));
		// A hook's replacement is cloned and frozen only when a later hook runs:
		// freezing the plugin's own object would mutate state it may reuse
		// across calls, while after the last hook nothing downstream reads the
		// clone (the returned value has always been the hook's own object) and
		// a hook that returned its already-frozen input needs no clone at all.
		let pendingClone = false;

		for (const [pluginId, handlers] of table.byPlugin()) {
			for (const handler of handlers) {
				if (pendingClone) {
					frozenInput = deepFreeze(structuredClone(transformed));
					pendingClone = false;
				}

				try {
					// A hook handler is not the caller's plugin route: run it without
					// that route's request context, so a hook of another plugin (or a
					// detached continuation of this one) cannot read its capabilities.
					const handlerCandidate = frozenInput;
					const result = await withTimeoutIfThenable(
						runWithoutPluginRequestContext(() => handler({ candidate: handlerCandidate })),
						this.timeoutMs,
						timeoutLabel,
					);
					if (result) {
						transformed = result;
						pendingClone = result !== frozenInput;
					}
				} catch (error) {
					if (error instanceof PluginHookRejection) {
						throw new DomainError("forbidden", error.message, {
							code: "plugin.hook_rejected",
							params: { hook: name, plugin: pluginId },
							cause: error,
						});
					}

					this.logger.error(`Plugin ${name} hook failed`, error);
				}
			}
		}

		return transformed;
	}
}

export const pluginHookBus = new PluginHookBus();
