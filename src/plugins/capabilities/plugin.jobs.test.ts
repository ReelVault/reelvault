import { afterEach, describe, expect, test } from "bun:test";
import { PLUGIN_MAX_JOB_ATTEMPTS } from "@reelvault/sdk/common";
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
// Plugin jobs belong to no resource category, so the worker ceiling is the default one.
const PLUGIN_JOB_CONCURRENCY_CEILING = 4;
const registered: string[][] = [];
const stubs: MethodStub[] = [];

async function registerJobs(pluginId: string, jobs: PluginJobDefinition[]) {
	const registrations = await pluginJobsService.register(pluginId, jobs);
	registered.push(registrations.map((registration) => registration.id));

	return registrations;
}

afterEach(async () => {
	for (const names of registered.splice(0)) await pluginJobsService.unregister(names);
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

describe("plugin job clamps", () => {
	test("clamps plugin-declared concurrency and timeout to the worker and job ceilings", async () => {
		// The registry scales the timeout by the host's measured speed; the scale is pinned so only the clamp is measured.
		stubs.push(stubMethod(systemResourcesService, "scaledTimeoutMs", (baseMs: number) => baseMs));
		const [registration] = await registerJobs("org.reelvault.clamp", [
			{
				name: "huge",
				handler: async () => undefined,
				options: { concurrency: 100_000, timeoutMs: 10 ** 12, attempts: 1_000_000 },
			},
		]);

		const definition = workerService.getDefinitions().find((candidate) => candidate.id === registration?.id);
		expect(definition?.concurrency).toBe(PLUGIN_JOB_CONCURRENCY_CEILING);
		expect(definition?.timeoutMs).toBe(MAX_PLUGIN_JOB_TIMEOUT_MS);
		expect(definition?.attempts).toBe(PLUGIN_MAX_JOB_ATTEMPTS);
	});

	test("clamps a job timeout one millisecond past the 24h cap to exactly 86400000ms", async () => {
		stubs.push(stubMethod(systemResourcesService, "scaledTimeoutMs", (baseMs: number) => baseMs));
		const [registration] = await registerJobs("org.reelvault.clamp-boundary", [
			{
				name: "boundary",
				handler: async () => undefined,
				options: { timeoutMs: 86_400_001 },
			},
		]);

		const definition = workerService.getDefinitions().find((candidate) => candidate.id === registration?.id);
		expect(definition?.timeoutMs).toBe(86_400_000);
	});

	test("namespaces a local job name with its plugin id", async () => {
		const [registration] = await registerJobs("org.reelvault.trickplay", [{ name: "generate", handler: async () => undefined }]);

		expect(registration).toMatchObject({ id: "org.reelvault.trickplay:generate", name: "generate", triggerIds: [] });
	});

	test("registers a job without a declared concurrency with a concurrency of one", async () => {
		const [registration] = await registerJobs("org.reelvault.clamp", [{ name: "auto", handler: async () => undefined }]);

		const definition = workerService.getDefinitions().find((candidate) => candidate.id === registration?.id);
		// A plugin job belongs to no resource category, so the allocator gives it the
		// unbudgeted default of a single slot.
		expect(definition?.concurrency).toBe(1);
	});
});

describe("plugin job name validation", () => {
	test("refuses an explicitly empty job name", async () => {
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
		const [registration] = await registerJobs("org.reelvault.backoff-ok", [
			{ name: "retry", handler: async () => undefined, options: { backoff: { type: "exponential", delayMs: 1500.9 } } },
		]);

		const definition = workerService.getDefinitions().find((candidate) => candidate.id === registration?.id);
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
		const [registration] = await registerJobs(pluginId, [{ name, handler: async () => undefined }]);

		return registration?.id ?? "";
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
		await registerJobs("org.reelvault.own-op", [{ name: "batch", handler: async () => undefined }]);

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
		await registerJobs("org.reelvault.ref", [{ name: "batch", handler: async () => undefined }]);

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

describe("plugin job dedupe handles", () => {
	test("returns the existing job and operation when a dedupe key is already queued", async () => {
		await registerJobs("org.reelvault.dedupe", [{ name: "scan", handler: async () => undefined }]);

		const first = await pluginJobsService.enqueue("org.reelvault.dedupe", "scan", { index: 1 }, { dedupeKey: "scan:1" });
		const second = await pluginJobsService.enqueue("org.reelvault.dedupe", "scan", { index: 1 }, { dedupeKey: "scan:1" });

		const rows = await client().select({ id: schema.workerJobs.id, operationId: schema.workerJobs.operationId }).from(schema.workerJobs);
		expect(rows).toHaveLength(1);
		const row = rows[0];
		if (!row?.operationId) throw new Error("Expected the deduped job to carry an operation");
		expect(second.id).toBe(row.id);
		expect(second.operationId).toBe(row.operationId);
		expect(second.operationId).toBe(first.operationId);
		expect(await client().select({ id: schema.workerOperations.id }).from(schema.workerOperations)).toEqual([{ id: row.operationId }]);
	});

	test("returns the existing operation instead of the caller-supplied operation on a dedupe hit", async () => {
		await registerJobs("org.reelvault.dedupe-op", [{ name: "scan", handler: async () => undefined }]);
		const supplied = await workerOperationsService.create({ type: "org.reelvault.dedupe-op:scan" });

		const first = await pluginJobsService.enqueue("org.reelvault.dedupe-op", "scan", {}, { dedupeKey: "scan:op" });
		const second = await pluginJobsService.enqueue(
			"org.reelvault.dedupe-op",
			"scan",
			{},
			{ dedupeKey: "scan:op", operationId: supplied.id },
		);

		const [row] = await client().select({ id: schema.workerJobs.id, operationId: schema.workerJobs.operationId }).from(schema.workerJobs);
		if (!row?.operationId) throw new Error("Expected the deduped job to carry an operation");
		expect(second.id).toBe(row.id);
		expect(second.operationId).toBe(row.operationId);
		expect(second.operationId).toBe(first.operationId);
	});

	test("reports batch jobs in input order when one item dedupes onto a queued job", async () => {
		await registerJobs("org.reelvault.dedupe-batch", [{ name: "scan", handler: async () => undefined }]);
		const existing = await pluginJobsService.enqueue(
			"org.reelvault.dedupe-batch",
			"scan",
			{ index: "existing" },
			{ dedupeKey: "scan:batch" },
		);

		const handles = await pluginJobsService.enqueueMany("org.reelvault.dedupe-batch", "scan", [
			{ data: { index: "new-a" } },
			{ data: { index: "existing" }, options: { dedupeKey: "scan:batch" } },
			{ data: { index: "new-b" } },
		]);

		expect(handles).toHaveLength(3);
		expect(handles[1]?.id).toBe(existing.id);
		expect(handles[1]?.operationId).toBe(existing.operationId);
		const rows = await client()
			.select({ id: schema.workerJobs.id, operationId: schema.workerJobs.operationId, data: schema.workerJobs.data })
			.from(schema.workerJobs)
			.where(
				inArray(
					schema.workerJobs.id,
					handles.map((handle) => handle.id),
				),
			);
		const byId = new Map(rows.map((row) => [row.id, row]));
		expect(handles.map((handle) => byId.get(handle.id)?.data)).toEqual(['{"index":"new-a"}', '{"index":"existing"}', '{"index":"new-b"}']);
		expect(handles.map((handle) => handle.operationId)).toEqual([
			byId.get(handles[0]?.id ?? "")?.operationId ?? undefined,
			existing.operationId,
			byId.get(handles[2]?.id ?? "")?.operationId ?? undefined,
		]);
		expect(rows).toHaveLength(3);
	});

	test("resolves duplicate dedupe keys within one batch to the first queued job", async () => {
		await registerJobs("org.reelvault.dedupe-dup", [{ name: "scan", handler: async () => undefined }]);
		const firstOperation = await workerOperationsService.create({ type: "org.reelvault.dedupe-dup:scan" });
		const secondOperation = await workerOperationsService.create({ type: "org.reelvault.dedupe-dup:scan" });

		const handles = await pluginJobsService.enqueueMany("org.reelvault.dedupe-dup", "scan", [
			{ data: { index: 1 }, options: { dedupeKey: "scan:dup", operationId: firstOperation.id } },
			{ data: { index: 2 }, options: { dedupeKey: "scan:dup", operationId: secondOperation.id } },
			{ data: { index: 3 } },
		]);

		expect(handles).toHaveLength(3);
		expect(handles[1]?.id).toBe(handles[0]?.id);
		expect(handles[0]?.operationId).toBe(firstOperation.id);
		expect(handles[1]?.operationId).toBe(firstOperation.id);
		const rows = await client().select({ id: schema.workerJobs.id, data: schema.workerJobs.data }).from(schema.workerJobs);
		expect(rows).toHaveLength(2);
		expect(rows.find((row) => row.id === handles[0]?.id)?.data).toBe('{"index":1}');
		expect(rows.find((row) => row.id === handles[2]?.id)?.data).toBe('{"index":3}');
	});

	test("queues jobs sharing a dedupe key under different job names separately", async () => {
		await registerJobs("org.reelvault.dedupe-scoped", [
			{ name: "scan-a", handler: async () => undefined },
			{ name: "scan-b", handler: async () => undefined },
		]);

		const a = await pluginJobsService.enqueue("org.reelvault.dedupe-scoped", "scan-a", {}, { dedupeKey: "shared" });
		const b = await pluginJobsService.enqueue("org.reelvault.dedupe-scoped", "scan-b", {}, { dedupeKey: "shared" });

		expect(b.id).not.toBe(a.id);
		const rows = await client()
			.select({ workerId: schema.workerJobs.workerId })
			.from(schema.workerJobs)
			.where(inArray(schema.workerJobs.id, [a.id, b.id]))
			.orderBy(schema.workerJobs.workerId);
		expect(rows).toEqual([{ workerId: "org.reelvault.dedupe-scoped:scan-a" }, { workerId: "org.reelvault.dedupe-scoped:scan-b" }]);
	});
});

describe("plugin job identities and triggers", () => {
	test("generates unique server-owned names, ids and trigger ids for unnamed jobs", async () => {
		const registrations = await registerJobs("org.reelvault.generated", [
			{ title: "Nightly cleanup", triggers: [{ type: "daily", timeOfDay: "03:00" }], handler: async () => undefined },
			{ triggers: [{ type: "startup" }], handler: async () => undefined },
		]);

		expect(registrations[0]).toMatchObject({
			id: "org.reelvault.generated:job-1",
			name: "job-1",
			triggerIds: ["trigger-1"],
		});
		expect(registrations[1]).toMatchObject({
			id: "org.reelvault.generated:job-2",
			name: "job-2",
			triggerIds: ["trigger-2"],
		});
		const first = workerService.getDefinitions().find((candidate) => candidate.id === "org.reelvault.generated:job-1");
		const second = workerService.getDefinitions().find((candidate) => candidate.id === "org.reelvault.generated:job-2");
		expect(first?.defaultTriggers).toEqual([{ id: "trigger-1", type: "daily", timeOfDay: "03:00" }]);
		expect(second?.defaultTriggers).toEqual([{ id: "trigger-2", type: "startup" }]);
	});

	test("prefers top-level triggers over schedule aliases and assigns missing ids across jobs", async () => {
		const registrations = await registerJobs("org.reelvault.trigger-precedence", [
			{
				name: "top",
				triggers: [{ type: "startup" }],
				schedule: { defaultTriggers: [{ id: "legacy", type: "daily", timeOfDay: "01:00" }] },
				handler: async () => undefined,
			},
			{
				name: "schedule-triggers",
				schedule: { triggers: [{ type: "interval", intervalMinutes: 30 }] },
				handler: async () => undefined,
			},
			{
				name: "legacy-default",
				schedule: { defaultTriggers: [{ type: "startup" }] },
				handler: async () => undefined,
			},
		]);

		expect(registrations[0]?.triggerIds).toEqual(["trigger-1"]);
		expect(registrations[1]?.triggerIds).toEqual(["trigger-2"]);
		expect(registrations[2]?.triggerIds).toEqual(["trigger-3"]);
		const top = workerService.getDefinitions().find((candidate) => candidate.id === "org.reelvault.trigger-precedence:top");
		const legacy = workerService.getDefinitions().find((candidate) => candidate.id === "org.reelvault.trigger-precedence:legacy-default");
		expect(top?.defaultTriggers).toEqual([{ id: "trigger-1", type: "startup" }]);
		expect(legacy?.defaultTriggers).toEqual([{ id: "trigger-3", type: "startup" }]);
	});

	test("binds handle enqueue helpers to the server-owned job identity", async () => {
		const [registration] = await registerJobs("org.reelvault.handle", [{ handler: async () => undefined }]);
		if (!registration) throw new Error("Expected a job registration handle");

		const single = await registration.enqueue({ index: 1 });
		const batch = await registration.enqueueMany([{ data: { index: 2 } }, { data: { index: 3 } }]);

		expect(single.name).toBe("job-1");
		expect(batch.map((handle) => handle.name)).toEqual(["job-1", "job-1"]);
		const rows = await client()
			.select({ workerId: schema.workerJobs.workerId })
			.from(schema.workerJobs)
			.where(inArray(schema.workerJobs.id, [single.id, ...batch.map((handle) => handle.id)]));

		expect(rows).toEqual([
			{ workerId: "org.reelvault.handle:job-1" },
			{ workerId: "org.reelvault.handle:job-1" },
			{ workerId: "org.reelvault.handle:job-1" },
		]);
	});

	test("keeps a handler's return value as the job result", async () => {
		const [registration] = await registerJobs("org.reelvault.results", [{ handler: () => "cleaned 3" }]);
		if (!registration) throw new Error("Expected a job registration handle");
		const definition = workerService.getDefinitions().find((candidate) => candidate.id === registration.id);
		if (!definition) throw new Error("Expected a registered worker definition");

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

	test("rolls back earlier jobs when a batch registration repeats a name", async () => {
		await expect(
			pluginJobsService.register("org.reelvault.rollback", [
				{ name: "dup", handler: async () => undefined },
				{ name: "dup", handler: async () => undefined },
			]),
		).rejects.toMatchObject({ category: "validation", code: "plugin.job_duplicate", params: { job: "dup" } });

		expect(workerService.getDefinitions().find((candidate) => candidate.id === "org.reelvault.rollback:dup")).toBeUndefined();
	});
});
