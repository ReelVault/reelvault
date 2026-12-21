import type { ErrorCode } from "@reelvault/sdk/common";
import type { LogLevel, LogMeta } from "@reelvault/sdk/common/logger";

import type { DomainErrorCategory, DomainErrorParams } from "@/utils/errors/domain.errors";

/**
 * Messages of the worker-per-plugin bridge.
 *
 * One plugin runs inside one Worker. The main thread owns the real
 * `PluginHost` (capability gates, buses, scope); the worker runs the plugin
 * code against a proxy host. Every exchange is correlated by an id the
 * sending side allocated, so both directions reuse the same result/error
 * envelopes:
 *
 * - main -> worker: `init`, `setup`, `callback`, `lifecycle`, and the
 *   `result`/`error`/`abort` replies to host calls the worker made;
 * - worker -> main: `invoke` host calls, `log` lines, and the
 *   `result`/`error` replies to callbacks the main thread made.
 */

/** The wire form of a thrown value; rehydrated into the original error class on the other side. */
export interface PluginWorkerSerializedError {
	name: string;
	message: string;
	category?: DomainErrorCategory | undefined;
	code?: ErrorCode | undefined;
	params?: DomainErrorParams | undefined;
	stack?: string | undefined;
}

/** One entry of the host surface: a method, a nested slot, a plain value or the logger. */
export type PluginWorkerHostEntry =
	| { kind: "method"; path: string }
	| { kind: "object"; entries: PluginWorkerHostDescription }
	| { kind: "value"; value: unknown }
	| { kind: "undefined" }
	| { kind: "logger" };

/**
 * The host shape the worker rebuilds as a proxy. It is walked from the real
 * host object, so the worker sees exactly the slots this plugin was given
 * (an undeclared capability stays `undefined`, as in process).
 */
export type PluginWorkerHostDescription = Record<string, PluginWorkerHostEntry>;

export type PluginWorkerLifecyclePhase = "enable" | "disable" | "unload";

/** A stream crosses the bridge as a pull-driven sequence of byte chunks under one id. */
export type PluginWorkerStreamMessage =
	| { type: "stream"; id: number; action: "pull" }
	| { type: "stream"; id: number; action: "chunk"; chunk: Uint8Array }
	| { type: "stream"; id: number; action: "end" }
	| { type: "stream"; id: number; action: "cancel" }
	| { type: "stream"; id: number; action: "error"; error: PluginWorkerSerializedError };

export interface PluginWorkerInitMessage {
	type: "init";
	pluginId: string;
	entryPath: string;
}

export interface PluginWorkerSetupMessage {
	type: "setup";
	host: PluginWorkerHostDescription;
}

/** Runs one plugin function the worker registered; `id` is the main thread's correlation id. */
export interface PluginWorkerCallbackMessage {
	type: "callback";
	id: number;
	handlerId: number;
	payload: unknown;
	contextId?: number | undefined;
}

export interface PluginWorkerResultMessage {
	type: "result";
	id: number;
	value: unknown;
}

export interface PluginWorkerErrorMessage {
	type: "error";
	id: number;
	error: PluginWorkerSerializedError;
}

export interface PluginWorkerAbortMessage {
	type: "abort";
	id: number;
	error?: PluginWorkerSerializedError | undefined;
}

export interface PluginWorkerLifecycleMessage {
	type: "lifecycle";
	id: number;
	phase: PluginWorkerLifecyclePhase;
}

/**
 * The levels the host logger accepts. Sent when the host is handed over and
 * again on every runtime level change, so a disabled line never crosses the
 * bridge (the worker's logger checks before it posts).
 */
export interface PluginWorkerLogLevelMessage {
	type: "log-level";
	levels: LogLevel[];
}

export type PluginWorkerCommand =
	| PluginWorkerInitMessage
	| PluginWorkerSetupMessage
	| PluginWorkerCallbackMessage
	| PluginWorkerResultMessage
	| PluginWorkerErrorMessage
	| PluginWorkerAbortMessage
	| PluginWorkerLifecycleMessage
	| PluginWorkerLogLevelMessage
	| PluginWorkerStreamMessage;

/** One host call the plugin made: `method` is the dotted host path, `id` the worker's correlation id. */
export interface PluginWorkerInvokeMessage {
	type: "invoke";
	id: number;
	method: string;
	args: unknown[];
	/** The callback this call ran under, so an abort can stop its follow-ups. */
	parentId?: number | undefined;
	/** Request context of that callback, for the host's async-local request binding. */
	contextId?: number | undefined;
}

/**
 * A function the main thread handed the worker as an argument (an operation's
 * `next`, an analyzer context's logger method): the worker calls it back by
 * reference, and the main thread answers with the same result/error envelopes.
 */
export interface PluginWorkerHostCallbackInvokeMessage {
	type: "host-callback";
	id: number;
	callbackId: number;
	args: unknown[];
	/** The callback this call ran under, so an abort can stop its follow-ups. */
	parentId?: number | undefined;
	contextId?: number | undefined;
}

export interface PluginWorkerLoadedMessage {
	type: "loaded";
	/** The plugin's config field specs (plain data) so the main thread can rebuild its definition. */
	configFields?: unknown;
}

export interface PluginWorkerLoadFailedMessage {
	type: "load-failed";
	error: PluginWorkerSerializedError;
}

export interface PluginWorkerSetupCompleteMessage {
	type: "setup-complete";
}

export interface PluginWorkerSetupFailedMessage {
	type: "setup-failed";
	error: PluginWorkerSerializedError;
}

/** One log line the worker forwards to the host logger. */
export interface PluginWorkerLogEntry {
	level: LogLevel;
	message: string;
	meta?: LogMeta | undefined;
	error?: PluginWorkerSerializedError | undefined;
}

/**
 * Fire-and-forget batch of log lines; it never blocks plugin code and is never
 * awaited. Batched because one crossed message (with its structured clone) is
 * the cost, not the line.
 */
export interface PluginWorkerLogMessage {
	type: "log";
	entries: PluginWorkerLogEntry[];
}

export interface PluginWorkerLifecycleCompleteMessage {
	type: "lifecycle-complete";
	id: number;
}

export interface PluginWorkerLifecycleFailedMessage {
	type: "lifecycle-failed";
	id: number;
	error: PluginWorkerSerializedError;
}

export type PluginWorkerEvent =
	| PluginWorkerInvokeMessage
	| PluginWorkerHostCallbackInvokeMessage
	| PluginWorkerLoadedMessage
	| PluginWorkerLoadFailedMessage
	| PluginWorkerSetupCompleteMessage
	| PluginWorkerSetupFailedMessage
	| PluginWorkerResultMessage
	| PluginWorkerErrorMessage
	| PluginWorkerLogMessage
	| PluginWorkerLifecycleCompleteMessage
	| PluginWorkerLifecycleFailedMessage
	| PluginWorkerStreamMessage;

/** Either direction of the wire; the transport is one port in each thread. */
export type PluginWorkerMessage = PluginWorkerCommand | PluginWorkerEvent;
