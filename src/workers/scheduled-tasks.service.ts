import type { ScheduledTaskCategory, TaskTrigger } from "@reelvault/sdk/common";
import type { PluginJobDefinition, PluginJobRegistration } from "@reelvault/sdk/plugin";

import { pluginJobsService } from "@/plugins/capabilities/plugin.jobs";
import { DomainError } from "@/utils/errors/domain.errors";
import { normalizeTaskTriggers } from "@/workers/utils/worker-policy.utils";

import { workerService } from "./worker.service";

interface LegacyScheduledTaskRegistration {
	id: string;
	category: ScheduledTaskCategory;
	defaultTriggers: TaskTrigger[];
	run: () => unknown;
}

/** Legacy 1.6/1.7 task adapter: registers the adapted task on the unified plugin job path. */
function registerScheduledTask(pluginId: string, task: PluginJobDefinition): Promise<PluginJobRegistration>;
/** Direct legacy task registration used by older callers and tests. */
function registerScheduledTask(task: LegacyScheduledTaskRegistration): void;
function registerScheduledTask(
	pluginIdOrTask: string | LegacyScheduledTaskRegistration,
	task?: PluginJobDefinition,
): Promise<PluginJobRegistration> | undefined {
	if (typeof pluginIdOrTask !== "string") {
		const normalized = normalizeTaskTriggers(pluginIdOrTask.defaultTriggers, new Set<string>()).triggers;
		workerService.registerWorker({
			id: pluginIdOrTask.id,
			category: pluginIdOrTask.category,
			defaultTriggers: normalized,
			handler: () => pluginIdOrTask.run(),
		});

		return;
	}
	if (task === undefined) {
		throw new DomainError("validation", "Plugin scheduled task registration requires a task definition", {
			code: "plugin.scheduled_task_invalid",
		});
	}

	return pluginJobsService.registerJob(pluginIdOrTask, task);
}

export const scheduledTasksService = {
	register: registerScheduledTask,

	async unregisterByPlugin(pluginId: string): Promise<void> {
		for (const def of workerService.getDefinitions()) {
			if (def.id.startsWith(`${pluginId}:`) || def.id === pluginId) {
				await workerService.unregisterWorker(def.id);
			}
		}
	},
};
