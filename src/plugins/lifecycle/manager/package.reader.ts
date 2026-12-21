import type { ErrorCode } from "@reelvault/sdk/common";

import { loadPluginManifest } from "@/plugins/lifecycle/plugin.manifest";

import { directoryNameOf, type PluginManagerState } from "./state.utils";

export interface PluginPackageDetails {
	capabilities: string[];
	configReadError?: ErrorCode;
	installedAt?: string;
	source?: string;
	integrityOk?: boolean;
	/** Installer-managed plugins only: the admin refuses the CSP sources the manifest declares. */
	cspDisabled?: boolean;
	/** Installer-managed plugins only: the installed version is kept, so catalog updates are not offered. */
	pinned?: boolean;
}

/** The install-record fields the admin view shows; absent for a plugin that is not installed. */
type InstalledPluginState = Partial<Pick<PluginPackageDetails, "installedAt" | "source" | "integrityOk" | "cspDisabled" | "pinned">>;

/** The loaded manifest when there is one; otherwise the one on disk, so a failed or disabled plugin still reports its capabilities. */
async function declaredCapabilities(state: PluginManagerState, pluginId: string, directory: string): Promise<string[]> {
	const runtime = state.registry.get(pluginId);
	if (runtime) return runtime.manifest.capabilities;

	try {
		return (await loadPluginManifest(directory)).capabilities;
	} catch {
		return [];
	}
}

/** What the admin view shows about a plugin's package, beyond its runtime status. */
export async function getPackageDetails(state: PluginManagerState, pluginId: string): Promise<PluginPackageDetails> {
	const directory = state.config.resolvePluginDirectory(await directoryNameOf(state, pluginId));
	const [configReadError, installed] = await Promise.all([
		state.config.readError(directory),
		state.installer
			.list()
			.then((records) => records.find((entry) => entry.id === pluginId)?.record)
			.catch(() => null),
	]);

	let installState: InstalledPluginState = {};
	if (installed) {
		installState = {
			installedAt: installed.installedAt,
			source: installed.source,
			cspDisabled: installed.cspDisabled === true,
			pinned: installed.pinned === true,
		};
		// Only a completed check may claim the package is intact: a plugin no check has
		// reached yet reports no verdict instead of an unearned `true`.
		if (state.integrityIssues.has(pluginId)) installState.integrityOk = false;
		else if (state.integrityVerified.has(pluginId)) installState.integrityOk = true;
	}

	return {
		capabilities: await declaredCapabilities(state, pluginId, directory),
		...(configReadError ? { configReadError } : {}),
		...installState,
	};
}
