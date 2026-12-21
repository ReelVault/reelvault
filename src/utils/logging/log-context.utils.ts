import { AsyncLocalStorage } from "node:async_hooks";

/** Request fields every service log record carries while a request is being handled. */
export interface LogContext {
	requestId: string;
	userId?: string | undefined;
	profileId?: string | undefined;
}

const logContextStore = new AsyncLocalStorage<LogContext>();

/**
 * The record every log line inside a request carries, cached per context: the
 * context is per-request and only changes through the update functions below,
 * so a record is built once and refreshed on change instead of per line.
 */
const logContextMetas = new WeakMap<LogContext, Record<string, unknown>>();

function buildLogContextMeta(context: LogContext): Record<string, unknown> {
	return {
		requestId: context.requestId,
		...(context.userId ? { userId: context.userId } : {}),
		...(context.profileId ? { profileId: context.profileId } : {}),
	};
}

export function runWithLogContext<T>(context: LogContext, run: () => T): T {
	return logContextStore.run(context, run);
}

export function currentLogContext(): LogContext | undefined {
	return logContextStore.getStore();
}

/** Records the authenticated principal on the active request context once auth has resolved it. */
export function updateLogContextIdentity(identity: { userId?: string | null | undefined; profileId?: string | null | undefined }): void {
	const context = logContextStore.getStore();
	if (!context) return;
	if (identity.userId) context.userId = identity.userId;
	if (identity.profileId) context.profileId = identity.profileId;
	logContextMetas.delete(context);
}

/** Records the request id on the active request context (the HTTP middleware may replace a missing one). */
export function updateLogContextRequestId(requestId: string): void {
	const context = logContextStore.getStore();
	if (!context || context.requestId === requestId) return;
	context.requestId = requestId;
	logContextMetas.delete(context);
}

/** The active request identity fields, or undefined outside a request. */
export function currentLogContextMeta(): Record<string, unknown> | undefined {
	const context = logContextStore.getStore();
	if (!context) return undefined;

	const cached = logContextMetas.get(context);
	if (cached) return cached;
	const meta = buildLogContextMeta(context);
	logContextMetas.set(context, meta);

	return meta;
}
