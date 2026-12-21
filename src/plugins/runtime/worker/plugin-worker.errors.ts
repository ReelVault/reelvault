import { isErrorCode } from "@reelvault/sdk/common";
import { PluginHookRejection, PluginOperationRejection } from "@reelvault/sdk/plugin";

import { CancellationError } from "@/utils/async/cancellation.utils";
import { DomainError, type DomainErrorCategory } from "@/utils/errors/domain.errors";

import type { PluginWorkerSerializedError } from "./plugin-worker.types";

/** Every category the SDK's error envelope defines; anything else rehydrates as `internal`. */
const DOMAIN_ERROR_CATEGORIES: ReadonlySet<string> = new Set([
	"validation",
	"unauthorized",
	"forbidden",
	"not_found",
	"conflict",
	"payload_too_large",
	"timeout",
	"too_many_requests",
	"internal",
]);

function isDomainErrorCategory(value: unknown): value is DomainErrorCategory {
	return typeof value === "string" && DOMAIN_ERROR_CATEGORIES.has(value);
}

/**
 * The wire form of a thrown value. Domain errors keep category, code and
 * params so the far side raises the same error the near side did; the SDK's
 * hook/operation rejections and cancellation keep their class identity. Any
 * other error keeps only its name and message.
 */
export function serializePluginWorkerError(error: unknown): PluginWorkerSerializedError {
	if (error instanceof DomainError) {
		return {
			name: error.name,
			message: error.message,
			category: error.category,
			code: error.code,
			...(error.params === undefined ? {} : { params: error.params }),
			...(error.stack === undefined ? {} : { stack: error.stack }),
		};
	}

	if (error instanceof Error) {
		return {
			name: error.name,
			message: error.message,
			...(error.stack === undefined ? {} : { stack: error.stack }),
		};
	}

	return { name: "Error", message: String(error) };
}

/**
 * Rebuilds the error a serialized value described. A code outside the SDK
 * catalogue is dropped (the category becomes the code) instead of letting
 * the DomainError constructor refuse an untrusted worker value.
 */
export function rehydratePluginWorkerError(serialized: PluginWorkerSerializedError): Error {
	const error = createRehydratedError(serialized);
	if (serialized.stack !== undefined) error.stack = serialized.stack;

	return error;
}

function createRehydratedError(serialized: PluginWorkerSerializedError): Error {
	switch (serialized.name) {
		case "DomainError": {
			const category = isDomainErrorCategory(serialized.category) ? serialized.category : "internal";
			const code = serialized.code !== undefined && isErrorCode(serialized.code) ? serialized.code : undefined;
			const params = serialized.params;

			return new DomainError(category, serialized.message, {
				...(code === undefined ? {} : { code }),
				...(params === undefined ? {} : { params }),
			});
		}
		case "PluginHookRejection":
			return new PluginHookRejection(serialized.message);
		case "PluginOperationRejection":
			return new PluginOperationRejection(serialized.message);
		case "CancellationError":
			return new CancellationError(serialized.message);
		default: {
			const error = new Error(serialized.message);
			error.name = serialized.name;

			return error;
		}
	}
}

/** The worker for a plugin is gone; every pending call fails with this. */
export function pluginWorkerUnavailableError(pluginId: string): DomainError {
	return new DomainError("internal", `Plugin worker is not running: ${pluginId}`, {
		code: "plugin.lifecycle_unavailable",
		params: { pluginId },
	});
}

/** One bridged call did not settle before its deadline. */
export function pluginWorkerTimeoutError(pluginId: string, operation: string, timeoutMs: number): DomainError {
	return new DomainError("timeout", `Plugin worker call timed out: ${operation}`, {
		code: "plugin.lifecycle_timeout",
		params: { pluginId, operation, timeoutMs },
	});
}

/** The worker crashed or was terminated while a call was pending. */
export function pluginWorkerCrashedError(pluginId: string, cause?: unknown): DomainError {
	return new DomainError("internal", `Plugin worker crashed: ${pluginId}`, {
		code: "plugin.lifecycle_failed",
		...(cause === undefined ? {} : { cause }),
		params: { pluginId },
	});
}

/** A host callback the worker called after the call that owned it settled, or one it never received. */
export function pluginWorkerCallbackReleasedError(pluginId: string, callbackId: number): DomainError {
	return new DomainError("internal", `Plugin worker host callback is no longer available: ${callbackId}`, {
		code: "plugin.lifecycle_unavailable",
		params: { pluginId, callbackId },
	});
}

/** A host surface the worker bridge cannot carry yet; failing loudly beats a silent no-op. */
export function pluginWorkerUnsupportedError(pluginId: string, surface: string): DomainError {
	return new DomainError("validation", `Plugin worker cannot bridge '${surface}' yet: ${pluginId}`, {
		code: "plugin.isolation_unsupported",
		params: { pluginId, isolation: "worker", surface },
	});
}

/** A callback was aborted by its caller; later host calls under it are refused with this. */
export function pluginWorkerAbortedError(): CancellationError {
	return new CancellationError("Plugin worker call was aborted");
}
