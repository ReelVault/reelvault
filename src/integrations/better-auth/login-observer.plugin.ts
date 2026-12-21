import { createAuthMiddleware } from "better-auth/api";

import { authSession } from "./better-auth.ports";

/** The slice of Better Auth's hook context the observer reads. */
export interface CompletedLoginContext {
	context: { newSession?: { user: { id: string } } | null | undefined };
	path?: string | undefined;
	headers?: Headers | undefined;
}

/**
 * Announces a login only once Better Auth has kept its session. A password
 * sign-in that still needs a second factor creates a temporary session and the
 * two-factor plugin deletes it again; its after-hook resets `newSession` to
 * null, so this observer (registered after that plugin) sees no login for an
 * unfinished challenge and exactly one for a completed sign-in.
 */
export async function notifyCompletedLogin(ctx: CompletedLoginContext): Promise<void> {
	const session = ctx.context.newSession;
	if (!session) return;

	await authSession().onLoginCompleted({ userId: session.user.id, path: ctx.path, headers: ctx.headers });
}

/** Runs at the end of every auth endpoint; the application decides which paths count as a login. */
export const loginObserverPlugin = {
	id: "reelvault-login-observer",
	hooks: {
		after: [
			{
				matcher: () => true,
				handler: createAuthMiddleware(async (ctx) => await notifyCompletedLogin(ctx)),
			},
		],
	},
};
