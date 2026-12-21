import type { PluginStatus } from "@reelvault/sdk/plugin";

import { errorMessage } from "@/utils/errors/domain.errors";

import { disabledStatusFromRecord } from "./disabled.service";
import type { PluginManagerState } from "./state.utils";

function byStatusName(a: PluginStatus, b: PluginStatus): number {
	return a.name.localeCompare(b.name);
}

/**
 * The one admin status projection. Live and failed plugins come from the
 * registry's single record per plugin; a plugin that is neither is listed
 * only when its lockfile record says the administrator disabled it — the
 * lockfile flag is the disabled fact, read fresh through the shared store,
 * so no in-memory mirror can drift from it.
 */
export async function getStatus(state: PluginManagerState): Promise<PluginStatus[]> {
	const loaded = [...state.registry.getStatuses()].toSorted(byStatusName);
	const failed = [...state.registry.getFailedStatuses()].toSorted(byStatusName);
	const listedIds = new Set([...loaded.map((status) => status.id), ...failed.map((status) => status.id)]);

	let disabled: PluginStatus[] = [];
	try {
		const lockfile = await state.lockfileStore.read();
		const records = Object.entries(lockfile.plugins).filter(([id, record]) => record.disabled === true && !listedIds.has(id));
		disabled = await Promise.all(records.map(async ([id, record]) => await disabledStatusFromRecord(state, id, record)));
		disabled = [...disabled].toSorted(byStatusName);
	} catch (error) {
		// An unreadable lockfile hides the disabled section; loaded and failed stay listed.
		state.logger.warn("Disabled plugin status skipped — lockfile unreadable", { error: errorMessage(error) });
	}

	return [...loaded, ...disabled, ...failed];
}
