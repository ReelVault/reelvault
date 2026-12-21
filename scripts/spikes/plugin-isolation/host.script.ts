/**
 * Spike host: spawns a Bun child, bridges two host capabilities over JSON-RPC
 * and measures startup, call latency, memory, timeout and crash behaviour.
 *
 * Run: bun scripts/spikes/plugin-isolation/host.script.ts
 * This spike is isolated: no production plugin runtime, SDK contract or test is changed.
 */
import { join } from "node:path";

import {
	errorMessage,
	isNotification,
	isRecord,
	isRequest,
	isResponse,
	readMessages,
	RPC_ERROR,
	type RpcMessage,
	type RpcNotification,
	type RpcRequest,
	type RpcResponse,
	withRpcTimeout,
	writeMessage,
} from "./rpc.types";

const CALL_TIMEOUT_MS = 2_000;
const STARTUP_TIMEOUT_MS = 5_000;
const WARMUP_CALLS = 3;
const SAMPLE_CALLS = 20;
const MAX_STORAGE_KEY_LENGTH = 128;
const MAX_STORAGE_VALUE_BYTES = 64 * 1024;
const STORAGE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const guestPath = join(import.meta.dir, "guest.script.ts");
const pluginId = "org.reelvault.spike.isolated";

type HostCall = (method: string, params: Record<string, unknown> | undefined) => Promise<unknown>;

interface Pending {
	resolve: (result: unknown) => void;
	reject: (error: Error) => void;
}

/** The host owns the storage namespace and the network target; the guest can only name them. */
function createHostCall(target: string): HostCall {
	const storage = new Map<string, unknown>();
	return async (method, params) => {
		switch (method) {
			case "http.fetch": {
				if (params?.url !== target) throw new Error("host.http.host_not_allowed");
				const response = await fetch(target, { signal: AbortSignal.timeout(1_000) });
				return { status: response.status, body: await response.text() };
			}
			case "storage.get": {
				const key = assertStorageKey(params?.key);
				return storage.get(`${pluginId}:${key}`) ?? null;
			}
			case "storage.set": {
				const key = assertStorageKey(params?.key);
				const value = params?.value;
				if (value === undefined) throw new Error("host.storage.invalid_value");
				const serialized = JSON.stringify(value);
				if (new TextEncoder().encode(serialized).byteLength > MAX_STORAGE_VALUE_BYTES) {
					throw new Error("host.storage.value_too_large");
				}
				storage.set(`${pluginId}:${key}`, JSON.parse(serialized) as unknown);
				return null;
			}
			default:
				throw new Error("host.method_not_found");
		}
	};
}

function assertStorageKey(value: unknown): string {
	if (typeof value !== "string" || value.length === 0 || value.length > MAX_STORAGE_KEY_LENGTH || !STORAGE_KEY_PATTERN.test(value)) {
		throw new Error("host.storage.invalid_key");
	}
	return value;
}

class SpikedPluginProcess {
	readonly exit: Promise<number>;
	private readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
	private readonly pending = new Map<string, Pending>();
	private readonly tasks: Array<Promise<void>> = [];
	private readonly ready: Promise<Record<string, unknown>>;
	private readonly stderr: Promise<string>;
	private readonly watcher: Promise<void>;
	private readonly call: HostCall;
	private readonly timeoutMs: number;
	private markReady!: (info: Record<string, unknown>) => void;
	private sequence = 0;
	private closed = false;

	constructor(call: HostCall, timeoutMs: number) {
		this.call = call;
		this.timeoutMs = timeoutMs;
		this.ready = new Promise<Record<string, unknown>>((resolve) => {
			this.markReady = resolve;
		});
		this.proc = Bun.spawn({
			cmd: [process.execPath, guestPath],
			env: {
				...process.env,
				RV_PLUGIN_ID: pluginId,
				RV_RPC_HTTP_TARGET: process.env.RV_RPC_HTTP_TARGET ?? "",
				RV_RPC_TIMEOUT_MS: String(this.timeoutMs),
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.exit = this.proc.exited;
		this.stderr = new Response(this.proc.stderr).text();
		this.watcher = this.watchStream();
	}

	async start(): Promise<Record<string, unknown>> {
		return await withRpcTimeout(this.ready, STARTUP_TIMEOUT_MS, "host.plugin.startup_timeout");
	}

	async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
		if (this.closed) throw new Error("host.plugin.crashed");
		this.sequence += 1;
		const id = `h${this.sequence}`;
		const work = new Promise<unknown>((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
		});
		try {
			await writeMessage(this.proc.stdin, {
				jsonrpc: "2.0",
				id,
				method,
				...(params === undefined ? {} : { params }),
			});
		} catch {
			this.onClose();
			throw new Error("host.plugin.crashed");
		}
		try {
			return await withRpcTimeout(work, this.timeoutMs, "host.call.timeout");
		} finally {
			this.pending.delete(id);
		}
	}

	async close(): Promise<void> {
		this.closed = true;
		try {
			const ended = this.proc.stdin.end();
			if (ended instanceof Promise) await ended;
		} catch {
			this.closed = true;
		}
		this.proc.kill();
		await this.exit;
		await Promise.all([this.watcher, this.stderr, ...this.tasks]);
	}

	private async watchStream(): Promise<void> {
		try {
			await readMessages(this.proc.stdout, (message) => this.onMessage(message));
		} catch (error) {
			console.error("host.stream_failed", errorMessage(error));
		} finally {
			this.onClose();
		}
	}

	private onMessage(message: RpcMessage): void {
		if (isNotification(message)) {
			this.onNotification(message);
			return;
		}
		if (isRequest(message)) {
			this.tasks.push(this.answer(message));
			return;
		}
		if (isResponse(message)) this.onResponse(message);
	}

	private onNotification(message: RpcNotification): void {
		if (message.method === "plugin.ready") this.markReady(message.params ?? {});
	}

	private onResponse(message: RpcResponse): void {
		const entry = this.pending.get(message.id);
		if (!entry) return;
		this.pending.delete(message.id);
		if ("error" in message) entry.reject(new Error(message.error.message));
		else entry.resolve(message.result);
	}

	private async answer(request: RpcRequest): Promise<void> {
		let response: RpcResponse;
		try {
			const result = await this.call(request.method, request.params);
			response = { jsonrpc: "2.0", id: request.id, result };
		} catch (error) {
			response = {
				jsonrpc: "2.0",
				id: request.id,
				error: { code: RPC_ERROR.refused, message: errorMessage(error) },
			};
		}
		try {
			await writeMessage(this.proc.stdin, response);
		} catch {
			this.onClose();
		}
	}

	private onClose(): void {
		this.closed = true;
		for (const entry of this.pending.values()) entry.reject(new Error("host.plugin.crashed"));
		this.pending.clear();
	}
}

function expectEqual(actual: unknown, expected: unknown, label: string): void {
	if (!Object.is(actual, expected)) throw new Error(`${label}: expected ${String(expected)}, got ${String(actual)}`);
}

function expectCode(error: unknown, code: string): void {
	expectEqual(errorMessage(error), code, "error code");
}

function percentile(sorted: number[], fraction: number): number {
	const index = Math.min(sorted.length - 1, Math.floor(sorted.length * fraction));
	const value = sorted[index];
	if (value === undefined) throw new Error("spike.no_samples");
	return Math.round(value * 100) / 100;
}

async function captureFailure(work: Promise<unknown>): Promise<unknown> {
	try {
		await work;
		return null;
	} catch (error) {
		return error;
	}
}

const httpServer = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch() {
		return new Response("pong");
	},
});
const port = httpServer.port;
if (port === undefined) throw new Error("spike.no_port");
const target = `http://127.0.0.1:${port}/ping`;
process.env.RV_RPC_HTTP_TARGET = target;
const dispatch = createHostCall(target);

const startedAt = performance.now();
const worker = new SpikedPluginProcess(dispatch, CALL_TIMEOUT_MS);
const readyInfo = await worker.start();
const startupMs = Math.round((performance.now() - startedAt) * 100) / 100;

const globals = await worker.request("plugin.probeGlobals");
if (!isRecord(globals)) throw new Error("spike.globals_shape");

for (let index = 0; index < WARMUP_CALLS; index += 1) await worker.request("plugin.fetchAndStore");
const samples: number[] = [];
for (let index = 0; index < SAMPLE_CALLS; index += 1) {
	const callStartedAt = performance.now();
	const outcome = await worker.request("plugin.fetchAndStore");
	if (!isRecord(outcome) || outcome.status !== 200 || outcome.body !== "pong" || outcome.stored !== "pong") {
		throw new Error("spike.capability_result");
	}
	samples.push(performance.now() - callStartedAt);
}
samples.sort((left, right) => left - right);

const stats = await worker.request("plugin.stats");
if (!isRecord(stats)) throw new Error("spike.stats_shape");

const fanoutSamples: number[] = [];
for (let index = 0; index < 5; index += 1) {
	const fanoutStartedAt = performance.now();
	const fanout = await worker.request("plugin.fanout", { count: 8 });
	if (
		!(isRecord(fanout) && Array.isArray(fanout.statuses)) ||
		fanout.statuses.length !== 8 ||
		fanout.statuses.some((status) => status !== 200)
	) {
		throw new Error("spike.fanout_result");
	}
	fanoutSamples.push(performance.now() - fanoutStartedAt);
}
fanoutSamples.sort((left, right) => left - right);

const refusal = await worker.request("plugin.refusedFetch");
if (!isRecord(refusal) || refusal.refused !== true || refusal.code !== "host.http.host_not_allowed") {
	throw new Error("spike.ssrf_refusal");
}

const timeoutError = await captureFailure(worker.request("plugin.hang"));
expectCode(timeoutError, "host.call.timeout");
await worker.close();

const crashed = new SpikedPluginProcess(dispatch, CALL_TIMEOUT_MS);
await crashed.start();
const crashError = await captureFailure(crashed.request("plugin.crash"));
expectCode(crashError, "host.plugin.crashed");
expectEqual(await crashed.exit, 9, "guest exit code");
await crashed.close();

const recovered = new SpikedPluginProcess(dispatch, CALL_TIMEOUT_MS);
await recovered.start();
const ping = await recovered.request("plugin.ping");
if (!isRecord(ping) || ping.pong !== true) throw new Error("spike.recovery_ping");
await recovered.close();
await httpServer.stop(true);

console.log(
	JSON.stringify(
		{
			platform: process.platform,
			bunVersion: Bun.version,
			startupMs,
			guestPid: readyInfo.pid,
			callLatencyMs: { samples: samples.length, p50: percentile(samples, 0.5), p95: percentile(samples, 0.95) },
			fanout8Ms: percentile(fanoutSamples, 0.5),
			memoryBytes: { hostRss: process.memoryUsage().rss, guestRss: stats.rssBytes },
			guestGlobals: globals,
			ssrfRefusalCode: refusal.code,
			timeoutCode: errorMessage(timeoutError),
			crashCode: errorMessage(crashError),
			crashExitCode: 9,
			hostSurvivedCrash: true,
			recoveryPing: ping.pong,
		},
		null,
		2,
	),
);
