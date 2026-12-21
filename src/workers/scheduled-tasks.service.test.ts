import { afterEach, describe, expect, test } from "bun:test";

import { pluginJobsService } from "@/plugins/capabilities/plugin.jobs";

import { scheduledTasksService } from "./scheduled-tasks.service";
import { workerService } from "./worker.service";

const pluginId = "org.reelvault.scheduled-tasks-test";
const otherPluginId = "org.reelvault.other-plugin";

afterEach(async () => {
	await scheduledTasksService.unregisterByPlugin(pluginId);
	await scheduledTasksService.unregisterByPlugin(otherPluginId);
});

describe("scheduledTasksService legacy adapter", () => {
	test("stores the task's return value as the job result instead of an operation id", async () => {
		const registration = await scheduledTasksService.register(pluginId, {
			name: "nightly",
			handler: () => "cleaned 3",
			triggers: [],
		});
		const definition = workerService.getDefinitions().find((candidate) => candidate.id === registration.id);
		if (!definition) throw new Error("Expected the scheduled task worker definition");

		const result = await definition.handler({
			taskId: "task-1",
			workerId: registration.id,
			data: {},
			attempt: 1,
			signal: new AbortController().signal,
			logger: workerService.logger,
			updateProgress: async () => undefined,
			extendTimeout: () => undefined,
		});

		expect(result).toBe("cleaned 3");
	});

	test("legacy direct task registration returns its run result without operationId wrapping", async () => {
		scheduledTasksService.register({
			id: `${pluginId}:legacy-direct`,
			category: "plugins",
			defaultTriggers: [{ type: "startup" }],
			run: () => "cleaned 3",
		});
		const definition = workerService.getDefinitions().find((candidate) => candidate.id === `${pluginId}:legacy-direct`);
		if (!definition) throw new Error("Expected the legacy task worker definition");

		expect(definition.defaultTriggers).toEqual([{ id: "trigger-1", type: "startup" }]);
		const result = await definition.handler({
			taskId: "task-1",
			workerId: definition.id,
			data: {},
			attempt: 1,
			signal: new AbortController().signal,
			logger: workerService.logger,
			updateProgress: async () => undefined,
			extendTimeout: () => undefined,
		});

		expect(result).toBe("cleaned 3");
	});

	test("unregisterByPlugin reclaims generated ids without touching another plugin", async () => {
		const generatedJob = await scheduledTasksService.register(pluginId, { handler: () => undefined, triggers: [] });
		const generatedTask = await scheduledTasksService.register(pluginId, { name: "task-1", handler: () => undefined, triggers: [] });
		const other = await pluginJobsService.registerJob(otherPluginId, { handler: () => undefined, triggers: [] });
		const pluginWorkerIds = workerService
			.getDefinitions()
			.filter((definition) => definition.id.startsWith(`${pluginId}:`))
			.map((definition) => definition.id);

		expect(pluginWorkerIds).toEqual([generatedJob.id, generatedTask.id]);
		expect(generatedJob.id).toBe(`${pluginId}:job-1`);
		expect(generatedTask.id).toBe(`${pluginId}:task-1`);

		await scheduledTasksService.unregisterByPlugin(pluginId);

		expect(
			workerService
				.getDefinitions()
				.filter((definition) => definition.id.startsWith(`${pluginId}:`))
				.map((definition) => definition.id),
		).toEqual([]);
		expect(
			workerService
				.getDefinitions()
				.filter((definition) => definition.id === other.id)
				.map((definition) => definition.id),
		).toEqual([other.id]);
	});
});
