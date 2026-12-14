import { afterEach, describe, expect, test } from "bun:test";
import type { PluginJobDefinition } from "@reelvault/sdk/plugin";
import { eq, inArray } from "drizzle-orm";
import { systemResourcesService } from "@/config/system-resources.service";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { workerOperationsService } from "@/workers/core/worker-operations.service";
import { workerService } from "@/workers/worker.service";
import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { pluginJobsService } from "./plugin.jobs";

const { client } = useTestDatabase();

const MAX_PLUGIN_JOB_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const MAX_PLUGIN_JOB_ATTEMPTS = 25;
// Plugin jobs belong to no resource category, so the worker ceiling is the default one.
const PLUGIN_JOB_CONCURRENCY_CEILING = 4;
const registered: string[][] = [];
const stubs: MethodStub[] = [];

afterEach(async () => {
	for (const names of registered.splice(0)) await pluginJobsService.unregister(names);
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

describe("plugin job clamps", () => {
	test("clamps plugin-declared concurrency and timeout to the worker and job ceilings", async () => {
		// The registry scales the timeout by the host's measured speed; the scale is pinned so only the clamp is measured.
		stubs.push(stubMethod(systemResourcesService, "scaledTimeoutMs", (baseMs: number) => baseMs));
		const names = await pluginJobsService.register("org.reelvault.clamp", [
			{
				name: "huge",
				handler: async () => undefined,
				options: { concurrency: 100_000, timeoutMs: 10 ** 12, attempts: 1_000_000 },
			},
		]);
		registered.push(names);

		const definition = workerService.getDefinitions().find((candidate) => candidate.id === names[0]);
		expect(definition?.concurrency).toBe(PLUGIN_JOB_CONCURRENCY_CEILING);
		expect(definition?.timeoutMs).toBe(MAX_PLUGIN_JOB_TIMEOUT_MS);
		expect(definition?.attempts).toBe(MAX_PLUGIN_JOB_ATTEMPTS);
	});

	test("namespaces a local job name with its plugin id", async () => {
		const names = await pluginJobsService.register("org.reelvault.trickplay", [{ name: "generate", handler: async () => undefined }]);
		registered.push(names);

		expect(names).toEqual(["org.reelvault.trickplay:generate"]);
	});

	test("registers a job without a declared concurrency with a concurrency of one", async () => {
		const names = await pluginJobsService.register("org.reelvault.clamp", [{ name: "auto", handler: async () => undefined }]);
		registered.push(names);

		const definition = workerService.getDefinitions().find((candidate) => candidate.id === names[0]);
		// A plugin job belongs to no resource category, so the allocator gives it the
		// unbudgeted default of a single slot.
		expect(definition?.concurrency).toBe(1);
	});
});

describe("plugin job name validation", () => {
	test("refuses to register a job without a name", async () => {
		await expect(pluginJobsService.register("org.reelvault.jobs", [{ name: "", handler: async () => undefined }])).rejects.toMatchObject({
			category: "validation",
			code: "plugin.job_name_required",
		});
	});

	test("refuses to enqueue a job without a name", async () => {
		await expect(pluginJobsService.enqueue("org.reelvault.jobs", "", {})).rejects.toMatchObject({
			category: "validation",
			code: "plugin.job_name_required",
		});
	});

	test("reports the validation code when a batch enqueue has no name", async () => {
		await expect(pluginJobsService.enqueueMany("org.reelvault.jobs", "", [{ data: {} }])).rejects.toMatchObject({
			category: "validation",
			code: "plugin.job_name_required",
		});
	});
});

describe("plugin job backoff registration", () => {
	test("refuses to register a job whose backoff type is unknown and registers nothing", async () => {
		const job = {
			name: "bogus-backoff",
			handler: async () => undefined,
			options: { backoff: { type: "bogus", delayMs: 1_000 } },
		} as unknown as PluginJobDefinition;

		await expect(pluginJobsService.register("org.reelvault.backoff", [job])).rejects.toMatchObject({
			category: "validation",
			code: "plugin.job_options_invalid",
		});
		expect(workerService.getDefinitions().find((candidate) => candidate.id === "org.reelvault.backoff:bogus-backoff")).toBeUndefined();
	});

	test("refuses to register a job whose backoff delay is NaN and registers nothing", async () => {
		await expect(
			pluginJobsService.register("org.reelvault.backoff", [
				{ name: "nan-backoff", handler: async () => undefined, options: { backoff: { type: "fixed", delayMs: Number.NaN } } },
			]),
		).rejects.toMatchObject({ category: "validation", code: "plugin.job_options_invalid" });
		expect(workerService.getDefinitions().find((candidate) => candidate.id === "org.reelvault.backoff:nan-backoff")).toBeUndefined();
	});

	test("stores a registered backoff normalized and applies it to an enqueue without options", async () => {
		const names = await pluginJobsService.register("org.reelvault.backoff-ok", [
			{ name: "retry", handler: async () => undefined, options: { backoff: { type: "exponential", delayMs: 1500.9 } } },
		]);
		registered.push(names);

		const definition = workerService.getDefinitions().find((candidate) => candidate.id === names[0]);
		expect(definition?.backoff).toEqual({ type: "exponential", delayMs: 1500 });

		const handle = await pluginJobsService.enqueue("org.reelvault.backoff-ok", "retry", {});
		const [row] = await client()
			.select({ backoffType: schema.workerJobs.backoffType, backoffDelayMs: schema.workerJobs.backoffDelayMs })
			.from(schema.workerJobs)
			.where(eq(schema.workerJobs.id, handle.id));

		expect(row).toEqual({ backoffType: "exponential", backoffDelayMs: 1500 });
	});
});

describe("plugin job enqueue option limits", () => {
	async function registerJob(pluginId: string, name = "limits"): Promise<string> {
		const names = await pluginJobsService.register(pluginId, [{ name, handler: async () => undefined }]);
		registered.push(names);

		return names[0] ?? "";
	}

	test("clamps enqueue attempts into the plugin range between one and twenty-five", async () => {
		await registerJob("org.reelvault.limits");

		const one = await pluginJobsService.enqueue("org.reelvault.limits", "limits", {}, { attempts: 1 });
		const cap = await pluginJobsService.enqueue("org.reelvault.limits", "limits", {}, { attempts: 25 });
		const above = await pluginJobsService.enqueue("org.reelvault.limits", "limits", {}, { attempts: 26 });
		const huge = await pluginJobsService.enqueue("org.reelvault.limits", "limits", {}, { attempts: 1_000_000 });
		const floored = await pluginJobsService.enqueue(
			"org.reelvault.limits",
			"limits",
			{},
			{
				attempts: 0,
				backoff: { type: "fixed", delayMs: -250 },
			},
		);

		const rows = await client()
			.select({
				id: schema.workerJobs.id,
				maxAttempts: schema.workerJobs.maxAttempts,
				backoffType: schema.workerJobs.backoffType,
				backoffDelayMs: schema.workerJobs.backoffDelayMs,
			})
			.from(schema.workerJobs)
			.where(inArray(schema.workerJobs.id, [one.id, cap.id, above.id, huge.id, floored.id]));
		const byId = new Map(rows.map((row) => [row.id, row]));

		expect(byId.get(one.id)).toMatchObject({ maxAttempts: 1 });
		expect(byId.get(cap.id)).toMatchObject({ maxAttempts: 25 });
		expect(byId.get(above.id)).toMatchObject({ maxAttempts: 25 });
		expect(byId.get(huge.id)).toMatchObject({ maxAttempts: 25 });
		expect(byId.get(floored.id)).toMatchObject({ maxAttempts: 1, backoffType: "fixed", backoffDelayMs: 0 });
	});

	test.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
		"refuses enqueue attempts of %p instead of storing an invalid retry count",
		async (attempts) => {
			await registerJob("org.reelvault.limits");

			await expect(pluginJobsService.enqueue("org.reelvault.limits", "limits", {}, { attempts })).rejects.toMatchObject({
				category: "validation",
				code: "plugin.job_options_invalid",
			});
			expect(await client().select().from(schema.workerJobs)).toEqual([]);
			expect(await client().select().from(schema.workerOperations)).toEqual([]);
		},
	);

	test("refuses an enqueue with a non-finite backoff delay", async () => {
		await registerJob("org.reelvault.limits");

		await expect(
			pluginJobsService.enqueue(
				"org.reelvault.limits",
				"limits",
				{},
				{
					backoff: { type: "fixed", delayMs: Number.POSITIVE_INFINITY },
				},
			),
		).rejects.toMatchObject({ category: "validation", code: "plugin.job_options_invalid" });
		expect(await client().select().from(schema.workerJobs)).toEqual([]);
	});

	test("refuses the whole batch when one item carries an invalid option", async () => {
		await registerJob("org.reelvault.limits", "batch");

		await expect(
			pluginJobsService.enqueueMany("org.reelvault.limits", "batch", [
				{ data: { index: 1 }, options: { attempts: 5 } },
				{ data: { index: 2 }, options: { attempts: Number.NaN } },
			]),
		).rejects.toMatchObject({ category: "validation", code: "plugin.job_options_invalid" });
		expect(await client().select().from(schema.workerJobs)).toEqual([]);
		expect(await client().select().from(schema.workerOperations)).toEqual([]);
	});

	test("clamps each item's attempts in a batch", async () => {
		await registerJob("org.reelvault.limits", "batch");

		const handles = await pluginJobsService.enqueueMany("org.reelvault.limits", "batch", [
			{ data: { index: 1 }, options: { attempts: 1_000_000 } },
			{ data: { index: 2 }, options: { attempts: 3 } },
		]);

		const rows = await client()
			.select({ id: schema.workerJobs.id, maxAttempts: schema.workerJobs.maxAttempts })
			.from(schema.workerJobs)
			.where(
				inArray(
					schema.workerJobs.id,
					handles.map((handle) => handle.id),
				),
			);
		const attemptsById = new Map(rows.map((row) => [row.id, row.maxAttempts]));

		expect(attemptsById.get(handles[0]?.id ?? "")).toBe(25);
		expect(attemptsById.get(handles[1]?.id ?? "")).toBe(3);
	});
});

describe("plugin job enqueue operations", () => {
	test("reports each item's own operation id on its handle", async () => {
		const names = await pluginJobsService.register("org.reelvault.own-op", [{ name: "batch", handler: async () => undefined }]);
		registered.push(names);

		const ownOperation = await workerOperationsService.create({ type: "org.reelvault.own-op:batch" });
		const handles = await pluginJobsService.enqueueMany("org.reelvault.own-op", "batch", [
			{ data: { index: 1 }, options: { operationId: ownOperation.id } },
			{ data: { index: 2 } },
		]);
		const [first, second] = handles;

		expect(first?.operationId).toBe(ownOperation.id);
		const rows = await client()
			.select({ id: schema.workerJobs.id, operationId: schema.workerJobs.operationId })
			.from(schema.workerJobs)
			.where(
				inArray(
					schema.workerJobs.id,
					handles.map((handle) => handle.id),
				),
			);
		const operationIds = new Map(rows.map((row) => [row.id, row.operationId]));

		expect(operationIds.get(first?.id ?? "")).toBe(ownOperation.id);
		expect(operationIds.get(second?.id ?? "")).toBe(second?.operationId);
	});

	test("records the plugin as the operation reference for a batch enqueue", async () => {
		const names = await pluginJobsService.register("org.reelvault.ref", [{ name: "batch", handler: async () => undefined }]);
		registered.push(names);

		const handles = await pluginJobsService.enqueueMany("org.reelvault.ref", "batch", [{ data: {} }, { data: {} }]);
		const handle = handles[0];
		if (!handle) throw new Error("Expected a queued job handle");
		if (!handle.operationId) throw new Error("Expected the queued job to carry an operation id");

		const operation = await workerOperationsService.getById(handle.operationId);

		expect(operation).toMatchObject({
			type: "org.reelvault.ref:batch",
			referenceType: "plugin",
			referenceId: "org.reelvault.ref",
		});
	});
});
