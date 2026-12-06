import { CreateProfileSchema } from "@reelvault/sdk/common";
import type { ProfileCreationCandidate } from "@reelvault/sdk/plugin";
import { Value } from "@sinclair/typebox/value";
import { MAX_PROFILE_NAME_LENGTH } from "@/services/users/profile-writes.service";
import { assertHookChangesAllowed, hookCandidateInvalid, PLUGIN_HOOK_NAMES, pluginHookBus } from "@/system/extensions/plugin.hooks";

/**
 * Runs `beforeProfileCreate` for a new profile of `input.userId` and returns the
 * name to store. Only the name may change, and it must pass the profile name rules.
 */
export async function runBeforeProfileCreate(input: ProfileCreationCandidate): Promise<string> {
	const original: ProfileCreationCandidate = { userId: input.userId, name: input.name };
	const hook = PLUGIN_HOOK_NAMES.profileCreate;
	const candidate = await pluginHookBus.run(hook, original);
	assertHookChangesAllowed(hook, original, candidate, ["name"]);
	if (!Value.Check(CreateProfileSchema.properties.name, candidate.name) || candidate.name.length > MAX_PROFILE_NAME_LENGTH) {
		throw hookCandidateInvalid(hook, "name");
	}

	return candidate.name;
}
