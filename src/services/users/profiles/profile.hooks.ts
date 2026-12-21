import { CreateProfileSchema } from "@reelvault/sdk/common";
import type { ProfileCreationCandidate } from "@reelvault/sdk/plugin";
import { Value } from "@sinclair/typebox/value";

import { assertHookChangesAllowed, hookCandidateInvalid, PLUGIN_HOOK_NAMES, pluginHookBus } from "@/system/extensions/plugin.hooks";

import { MAX_PROFILE_NAME_LENGTH } from "./profile-writes.service";

/**
 * Runs `beforeProfileCreate` for a new profile of `input.userId` and returns the
 * name to store. Only the name may change, and it must pass the profile name rules.
 */
export async function runBeforeProfileCreate(input: ProfileCreationCandidate): Promise<string> {
	const hook = PLUGIN_HOOK_NAMES.profileCreate;
	let name = input.name;
	if (pluginHookBus.hasHandlers(hook)) {
		const original: ProfileCreationCandidate = { userId: input.userId, name: input.name };
		const candidate = await pluginHookBus.run(hook, original);
		assertHookChangesAllowed(hook, original, candidate, ["name"]);
		name = candidate.name;
	}
	// Validation is not handler-only: some callers reach here without the route schema or assertProfileFields.
	if (!Value.Check(CreateProfileSchema.properties.name, name) || name.length > MAX_PROFILE_NAME_LENGTH) {
		throw hookCandidateInvalid(hook, "name");
	}

	return name;
}
