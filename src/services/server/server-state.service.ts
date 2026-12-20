import type {
	ApiKeyScope,
	MeNavigation,
	MePermissions,
	ServerCapabilities,
	ServerInfo,
	SetupNext,
	SetupState,
	User,
} from "@reelvault/sdk/common";
import { API_CONTRACT_VERSION, OLDEST_SERVED_API_CONTRACT, SERVER_VERSION } from "@/config/version.constants";
import type { ProfileRow } from "@/repositories/users/profiles/profiles.repository";
import { firstRunSetupService } from "@/services/auth/bootstrap/setup/setup/first-run-setup.service";
import { getNavigation, getProfilePermissions } from "@/services/auth/permissions/permission.service";
import { healthService } from "@/services/server/health.service";
import { serverCapabilitiesService } from "@/services/server/server-capabilities.service";
import { resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import type { LanEndpoint } from "@/system/discovery.service";

function nextStep(setupRequired: boolean, user: User | null, profile: ProfileRow | null): SetupNext {
	if (setupRequired) return "setup";
	if (!user) return "login";
	if (!profile) return "profiles";

	return "app";
}

/** The frozen core of `GET /server`; `capabilities` joins it only when asked for with `include`. */
async function getServerInfo(include: ReadonlySet<string>): Promise<ServerInfo> {
	const health = await healthService.check();
	const core: ServerInfo = {
		version: SERVER_VERSION,
		apiContractVersion: API_CONTRACT_VERSION,
		// Compat still serves 1.6 pages, so only a page older than that is refused.
		minWebVersion: OLDEST_SERVED_API_CONTRACT,
		status: health.status,
	};

	return include.has("capabilities") ? { ...core, capabilities: serverCapabilitiesService.get() } : core;
}

function getServerCapabilities(): ServerCapabilities {
	return serverCapabilitiesService.get();
}

/** First-run state and the screen this caller should open next. The LAN fields appear only while setup is required. */
async function getSetupState(user: User | null, profile: ProfileRow | null): Promise<SetupState & { lanEndpoints?: LanEndpoint[] }> {
	const setup = await firstRunSetupService.getStatus();

	return { ...setup, next: nextStep(setup.required, user, profile) };
}

/** A selected profile whose PIN proof is missing keeps no admin powers, like a switch-locked one. */
const LOCKED_PROFILE_POLICY = { lockSwitching: true } as const;
const LOCKED_NAVIGATION_POLICY = { blockPlayback: false, blockDownloads: false, blockProfileCreation: false } as const;

/** The permission and capability decisions for the caller's active profile. */
async function getMePermissions(
	user: User,
	profile: ProfileRow | null,
	profileLocked?: boolean,
	apiKeyScope?: ApiKeyScope,
): Promise<MePermissions> {
	if (profileLocked === true) {
		return {
			permissions: getProfilePermissions(user, LOCKED_PROFILE_POLICY, apiKeyScope),
			capabilities: { ...serverCapabilitiesService.get() },
			profileSelectionRequired: true,
		};
	}
	const policy = await resolveProfilePolicy(profile?.id);

	return {
		permissions: getProfilePermissions(user, policy, apiKeyScope),
		capabilities: { ...serverCapabilitiesService.get() },
		profileSelectionRequired: profile === null,
	};
}

/** The page ids the caller's active profile may open. */
async function getMeNavigation(
	user: User,
	profile: ProfileRow | null,
	profileLocked?: boolean,
	apiKeyScope?: ApiKeyScope,
): Promise<MeNavigation> {
	if (profileLocked === true) {
		return getNavigation(getProfilePermissions(user, LOCKED_PROFILE_POLICY, apiKeyScope), LOCKED_NAVIGATION_POLICY);
	}
	const policy = await resolveProfilePolicy(profile?.id);

	return getNavigation(getProfilePermissions(user, policy, apiKeyScope), policy);
}

export const serverStateService = { getServerInfo, getServerCapabilities, getSetupState, getMePermissions, getMeNavigation };
