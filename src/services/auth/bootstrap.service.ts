import type { BootstrapResponse, Permission, ProfilePreferences, ServerCapabilities, User } from "@reelvault/sdk/common";
import { API_CONTRACT_VERSION, SERVER_VERSION } from "@/config/version.constants";
import type { ProfileRow } from "@/repositories/profiles.repository";
import { announcementService } from "@/services/admin/announcement.service";
import { healthService } from "@/services/server/health.service";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";
import { type ResolvedProfilePolicy, resolveProfilePolicy } from "@/services/users/profile-policy.service";
import { profilesService } from "@/services/users/profiles.service";
import { toPublicProfile, toPublicUser } from "./auth.service";
import { getNavigation, getProfilePermissions } from "./permission.service";
import { firstRunSetupService } from "./setup/first-run-setup.service";

/** Oldest website build that understands this bootstrap payload and its permission strings. */
const MIN_WEB_VERSION = "1.4.0";

/** Where the client should send the user after reading this payload. */
type BootstrapNext = "setup" | "login" | "profiles" | "app";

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

function toSession(
	user: User | null,
	profile: ProfileRow | null,
	permissions: Permission[],
	capabilities: ServerCapabilities,
	profilePolicy: ResolvedProfilePolicy,
): NonNullable<BootstrapResponse["session"]> | null {
	if (!user) return null;

	return {
		user: toPublicUser(user),
		profile: profile ? toPublicProfile(profile, profilePolicy) : null,
		permissions,
		capabilities: { ...capabilities },
		profileSelectionRequired: profile === null,
	};
}

/**
 * One public snapshot of everything a client needs before it renders: server
 * state, setup state, the signed-in principal with its server-owned decisions,
 * navigation ids and the effective profile preferences. Reuses the setup,
 * health, capability and preference services instead of re-deriving any of them.
 */
export async function buildBootstrap(user: User | null, profile: ProfileRow | null): Promise<BootstrapResponse> {
	const capabilities = serverCapabilitiesService.get();
	const [setup, health, effectivePreferences, announcement, profilePolicy] = await Promise.all([
		firstRunSetupService.getStatus(),
		healthService.check(),
		loadPreferences(user, profile),
		announcementService.getActive(),
		resolveProfilePolicy(profile?.id),
	]);
	const permissions = getProfilePermissions(user, profilePolicy);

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
