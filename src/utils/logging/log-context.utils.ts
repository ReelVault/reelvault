import { AsyncLocalStorage } from "node:async_hooks";

/** Request fields every service log record carries while a request is being handled. */
export interface LogContext {
	requestId: string;
	userId?: string | undefined;
	profileId?: string | undefined;
}

const logContextStore = new AsyncLocalStorage<LogContext>();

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
}

/** The active request identity fields, or undefined outside a request. */
export function currentLogContextMeta(): Record<string, unknown> | undefined {
	const context = logContextStore.getStore();
	if (!context) return undefined;

	return {
		requestId: context.requestId,
		...(context.userId ? { userId: context.userId } : {}),
		...(context.profileId ? { profileId: context.profileId } : {}),
	};
}
