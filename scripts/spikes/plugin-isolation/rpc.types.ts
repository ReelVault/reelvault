/** Minimal newline-delimited JSON-RPC 2.0 framing shared by the spike host and guest. */

export interface RpcRequest {
	jsonrpc: "2.0";
	id: string;
	method: string;
	params?: Record<string, unknown> | undefined;
}

export interface RpcNotification {
	jsonrpc: "2.0";
	method: string;
	params?: Record<string, unknown> | undefined;
}

export interface RpcSuccess {
	jsonrpc: "2.0";
	id: string;
	result: unknown;
}

export interface RpcFailure {
	jsonrpc: "2.0";
	id: string;
	error: { code: number; message: string };
}

export type RpcResponse = RpcSuccess | RpcFailure;
export type RpcMessage = RpcRequest | RpcNotification | RpcResponse;

export const RPC_ERROR = {
	invalidParams: -32602,
	methodNotFound: -32601,
	timeout: -32000,
	refused: -32001,
	crashed: -32002,
} as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function isRequest(message: RpcMessage): message is RpcRequest {
	return "method" in message && "id" in message;
}

export function isNotification(message: RpcMessage): message is RpcNotification {
	return !("id" in message);
}

export function isResponse(message: RpcMessage): message is RpcResponse {
	return "id" in message && !("method" in message);
}

function optionalParams(value: unknown): Record<string, unknown> | undefined {
	return isRecord(value) ? value : undefined;
}

/** Parses one line; a malformed frame fails the connection instead of being interpreted. */
export function decodeMessage(line: string): RpcMessage {
	const parsed: unknown = JSON.parse(line);
	if (!isRecord(parsed) || parsed.jsonrpc !== "2.0") throw new Error("rpc.protocol_version");

	if (!("method" in parsed)) {
		if (typeof parsed.id !== "string") throw new Error("rpc.protocol_id");
		if ("error" in parsed) {
			const failure = parsed.error;
			if (!isRecord(failure) || typeof failure.code !== "number" || typeof failure.message !== "string") {
				throw new Error("rpc.protocol_error");
			}

			return { jsonrpc: "2.0", id: parsed.id, error: { code: failure.code, message: failure.message } };
		}

		return { jsonrpc: "2.0", id: parsed.id, result: parsed.result };
	}

	if (typeof parsed.method !== "string") throw new Error("rpc.protocol_method");
	const params = optionalParams(parsed.params);
	if (!("id" in parsed)) {
		return { jsonrpc: "2.0", method: parsed.method, ...(params === undefined ? {} : { params }) };
	}
	if (typeof parsed.id !== "string") throw new Error("rpc.protocol_id");

	return { jsonrpc: "2.0", id: parsed.id, method: parsed.method, ...(params === undefined ? {} : { params }) };
}

export interface StringSink {
	write(chunk: string): number | boolean | Promise<number | boolean>;
}

/** One JSON-RPC message per line, written in a single sink call. */
export async function writeMessage(sink: StringSink, message: RpcMessage): Promise<void> {
	const written = sink.write(`${JSON.stringify(message)}\n`);
	if (written instanceof Promise) await written;
}

/** Reads a byte stream to EOF and decodes complete lines as they arrive. */
export async function readMessages(stream: ReadableStream<Uint8Array>, onMessage: (message: RpcMessage) => void): Promise<void> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffered = "";
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			buffered += decoder.decode(chunk.value, { stream: true });
			let end = buffered.indexOf("\n");
			while (end !== -1) {
				const line = buffered.slice(0, end);
				buffered = buffered.slice(end + 1);
				if (line.length > 0) onMessage(decodeMessage(line));
				end = buffered.indexOf("\n");
			}
		}
		buffered += decoder.decode();
		if (buffered.length > 0) onMessage(decodeMessage(buffered));
	} finally {
		reader.releaseLock();
	}
}

export async function withRpcTimeout<T>(work: Promise<T>, timeoutMs: number, code: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error(code)), timeoutMs);
	});
	try {
		return await Promise.race([work, deadline]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}
