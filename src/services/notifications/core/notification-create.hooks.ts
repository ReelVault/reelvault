import { CreateNotificationSchema } from "@reelvault/sdk/common";
import type { NotificationCreationCandidate } from "@reelvault/sdk/plugin";
import { Value } from "@sinclair/typebox/value";

import { assertHookChangesAllowed, hookCandidateInvalid, PLUGIN_HOOK_NAMES, pluginHookBus } from "@/system/extensions/plugin.hooks";

const MUTABLE_FIELDS = ["title", "message", "data", "skip"] as const;

/** The notification fields a create call carries before a plugin may change them. */
export interface NotificationDraft {
	userId: string;
	profileId?: string | null | undefined;
	type: string;
	title: string;
	message?: string | null | undefined;
	data?: Record<string, unknown> | null | undefined;
}

/**
 * Runs `beforeNotificationCreate` for one notification about to be stored. Returns the candidate to store, or `null`
 * when a plugin muted it. Only `title`, `message` and `data` may change, and a changed value must pass the create
 * schema; the recipient and the type stay as the caller set them.
 */
export async function runBeforeNotificationCreate(draft: NotificationDraft): Promise<NotificationCreationCandidate | null> {
	const hook = PLUGIN_HOOK_NAMES.notificationCreate;
	const original: NotificationCreationCandidate = {
		userId: draft.userId,
		profileId: draft.profileId ?? null,
		type: draft.type,
		title: draft.title,
		message: draft.message ?? null,
		data: draft.data ?? {},
	};
	if (!pluginHookBus.hasHandlers(hook)) return original;
	const candidate = await pluginHookBus.run(hook, original);
	assertHookChangesAllowed(hook, original, candidate, MUTABLE_FIELDS);
	if (candidate.skip === true) return null;

	const schema = CreateNotificationSchema.properties;
	if (candidate.title !== original.title && !Value.Check(schema.title, candidate.title)) throw hookCandidateInvalid(hook, "title");
	if (candidate.message !== original.message && candidate.message !== null && !Value.Check(schema.message, candidate.message)) {
		throw hookCandidateInvalid(hook, "message");
	}
	if (candidate.data !== original.data && !Value.Check(schema.data, candidate.data)) throw hookCandidateInvalid(hook, "data");

	return candidate;
}
