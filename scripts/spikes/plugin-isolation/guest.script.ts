/**
 * Spike guest: the "third-party plugin" process.
 *
 * It talks to the host only through newline-delimited JSON-RPC on stdin/stdout.
 * Nothing here is a real sandbox: Bun.spawn gives the child full process
 * privileges. `plugin.probeGlobals` exists to measure that fact, not to hide it.
 */
import {
	errorMessage,
	isRecord,
	isRequest,
	isResponse,
	RPC_ERROR,
	type RpcMessage,
	type RpcRequest,
	type RpcResponse,
	readMessages,
	withRpcTimeout,
	writeMessage,
} from "./rpc.types";

const pluginId = process.env.RV_PLUGIN_ID ?? "org.reelvault.spike.guest";
const callTimeoutMs = Number(process.env.RV_RPC_TIMEOUT_MS ?? "2000");

interface Pending {
	resolve: (result: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

const pendingCalls = new Map<string, Pending>();
const tasks: Array<Promise<void>> = [];
let sequence = 0;

function settle(id: string, message: RpcResponse): void {
	const entry = pendingCalls.get(id);
	if (!entry) return;
	pendingCalls.delete(id);
	clearTimeout(entry.timer);
	if ("error" in message) entry.reject(new Error(message.error.message));
	else entry.resolve(message.result);
}

function onMessage(message: RpcMessage): void {
	if (isResponse(message)) {
		settle(message.id, message);
		return;
	}
	if (isRequest(message)) tasks.push(handleRequest(message));
}

async function callHost(method: string, params?: Record<string, unknown>): Promise<unknown> {
	sequence += 1;
	const id = `g${sequence}`;
	const work = new Promise<unknown>((resolve, reject) => {
		const timer = setTimeout(() => {
			pendingCalls.delete(id);
			reject(new Error("guest.call.timeout"));
		}, callTimeoutMs);
		pendingCalls.set(id, { resolve, reject, timer });
	});
	try {
		await writeMessage(process.stdout, {
			jsonrpc: "2.0",
			id,
			method,
			...(params === undefined ? {} : { params }),
		});
		return await withRpcTimeout(work, callTimeoutMs, "guest.call.timeout");
	} finally {
		const entry = pendingCalls.get(id);
		if (entry) {
			clearTimeout(entry.timer);
			pendingCalls.delete(id);
		}
	}
}

async function handleRequest(request: RpcRequest): Promise<void> {
	try {
		let result: unknown;
		switch (request.method) {
			case "plugin.ping":
				result = { pong: true, pluginId };
				break;
			case "plugin.probeGlobals":
				result = {
					hasGlobalFetch: typeof fetch === "function",
					hasProcessEnv: typeof process.env === "object",
					canSpawnProcesses: typeof Bun.spawn === "function",
				};
				break;
			case "plugin.stats":
				result = { pid: process.pid, rssBytes: process.memoryUsage().rss };
				break;
			case "plugin.fanout": {
				const count = request.params?.count;
				const width = typeof count === "number" ? Math.min(8, Math.max(1, count)) : 8;
				const replies = await Promise.all(
					Array.from({ length: width }, () => callHost("http.fetch", { url: process.env.RV_RPC_HTTP_TARGET })),
				);
				result = { statuses: replies.map((reply) => (isRecord(reply) ? reply.status : null)) };
				break;
			}
			case "plugin.refusedFetch":
				try {
					await callHost("http.fetch", { url: "http://169.254.169.254/latest/meta-data" });
					result = { refused: false };
				} catch (error) {
					result = { refused: true, code: errorMessage(error) };
				}
				break;
			case "plugin.fetchAndStore": {
				const fetched = await callHost("http.fetch", { url: process.env.RV_RPC_HTTP_TARGET });
				const payload = isRecord(fetched) ? fetched : {};
				const body = typeof payload.body === "string" ? payload.body : "";
				await callHost("storage.set", { key: "probe.lastFetch", value: body });
				const stored = await callHost("storage.get", { key: "probe.lastFetch" });
				result = { status: payload.status, body, stored };
				break;
			}
			case "plugin.hang":
				return;
			case "plugin.crash":
				return process.exit(9);
			case "plugin.shutdown":
				result = { stopped: true };
				break;
			default:
				throw new Error("plugin.method_not_found");
		}
		await writeMessage(process.stdout, { jsonrpc: "2.0", id: request.id, result });
		if (request.method === "plugin.shutdown") process.exit(0);
	} catch (error) {
		try {
			await writeMessage(process.stdout, {
				jsonrpc: "2.0",
				id: request.id,
				error: { code: RPC_ERROR.refused, message: errorMessage(error) },
			});
		} catch (writeError) {
			console.error("guest.reply_failed", errorMessage(writeError));
		}
	}
}

await writeMessage(process.stdout, {
	jsonrpc: "2.0",
	method: "plugin.ready",
	params: { pid: process.pid, rssBytes: process.memoryUsage().rss },
});
await readMessages(Bun.stdin.stream(), onMessage);
await Promise.all(tasks);
