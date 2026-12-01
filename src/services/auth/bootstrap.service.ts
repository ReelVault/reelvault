import type { AuthProfile, BootstrapResponse, Permission, ProfilePreferences, ServerCapabilities, User } from "@reelvault/sdk/common";
import { API_CONTRACT_VERSION, SERVER_VERSION } from "@/config/version.constants";
import type { ProfileRow } from "@/repositories/profiles.repository";
import { announcementService } from "@/services/admin/announcement.service";
import { healthService } from "@/services/server/health.service";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";
import { type ProfilePolicy, resolveProfilePolicy } from "@/services/users/profile-policy.service";
import { profilesService } from "@/services/users/profiles.service";
import { toPublicProfile, toPublicUser } from "./auth.service";
import { getNavigation, getPermissions } from "./permission.service";
import { firstRunSetupService } from "./setup/first-run-setup.service";

/** Oldest website build that understands this bootstrap payload and its permission strings. */
const MIN_WEB_VERSION = "1.4.0";

/** Where the client should send the user after reading this payload. */
type BootstrapNext = "setup" | "login" | "profiles" | "app";

/**
 * The SDK contract does not describe this field yet, so the resolved policy is
 * published as an additive hint on the session. It is derived from stored rows
 * on every bootstrap request; a client-sent policy is never accepted anywhere.
 */
type SessionWithPolicyHint = NonNullable<BootstrapResponse["session"]> & { profilePolicy: ProfilePolicy };

/** Additive response shape: every field the SDK contract declares is unchanged. */
export type BootstrapWithPolicyHint = Omit<BootstrapResponse, "session"> & { session: SessionWithPolicyHint | null };

function nextStep(setupRequired: boolean, user: User | null, profile: ProfileRow | null): BootstrapNext {
	if (setupRequired) return "setup";
	if (!user) return "login";
	if (!profile) return "profiles";

	return "app";
}

function loadPreferences(user: User | null, profile: ProfileRow | null): Promise<ProfilePreferences | null> {
	if (user && profile) return profilesService.getPreferences(profile.id, user.id);

	return Promise.resolve(null);
}

/**
 * The session profile is the contract-visible copy of the policy: bootstrap's
 * response schema drops undeclared fields, so the resolved values go into the
 * fields the SDK already declares on `AuthProfile`. `profilePolicy` remains the
 * complete hint for callers that consume the service result directly.
 */
function toPolicyProfile(profile: ProfileRow, policy: ProfilePolicy): AuthProfile {
	return {
		...toPublicProfile(profile),
		ratingCeiling: policy.ceiling,
		blockPlayback: policy.blockPlayback,
		blockProfileCreation: policy.blockProfileCreation,
	};
}

function toSession(
	user: User | null,
	profile: ProfileRow | null,
	permissions: Permission[],
	capabilities: ServerCapabilities,
	profilePolicy: ProfilePolicy,
): SessionWithPolicyHint | null {
	if (!user) return null;

	return {
		user: toPublicUser(user),
		profile: profile ? toPolicyProfile(profile, profilePolicy) : null,
		permissions,
		capabilities: { ...capabilities },
		profileSelectionRequired: profile === null,
		profilePolicy,
	};
}

/**
 * One public snapshot of everything a client needs before it renders: server
 * state, setup state, the signed-in principal with its server-owned decisions,
 * navigation ids and the effective profile preferences. Reuses the setup,
 * health, capability and preference services instead of re-deriving any of them.
 */
export async function buildBootstrap(user: User | null, profile: ProfileRow | null): Promise<BootstrapWithPolicyHint> {
	const capabilities = serverCapabilitiesService.get();
	const [setup, health, effectivePreferences, announcement, profilePolicy] = await Promise.all([
		firstRunSetupService.getStatus(),
		healthService.check(),
		loadPreferences(user, profile),
		announcementService.getActive(),
		resolveProfilePolicy(profile?.id),
	]);
	const permissions = getPermissions(user);

	return {
		server: {
			version: SERVER_VERSION,
			apiContractVersion: API_CONTRACT_VERSION,
			minWebVersion: MIN_WEB_VERSION,
			status: health.status,
			capabilities,
		},
		setup: {
			required: setup.required,
			tokenRequired: setup.tokenRequired,
			next: nextStep(setup.required, user, profile),
		},
		session: toSession(user, profile, permissions, capabilities, profilePolicy),
		navigation: getNavigation(permissions, profilePolicy),
		preferences: effectivePreferences ? { effective: effectivePreferences } : null,
		announcement,
	};
}
