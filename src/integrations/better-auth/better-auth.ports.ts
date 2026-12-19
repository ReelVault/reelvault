import { DomainError } from "@/utils/errors/domain.errors";

/** Runs after Better Auth creates a user. The app registers the implementation at startup. */
export interface AuthUserCreatedPort {
	onUserCreated(user: { id: string; name: string }): Promise<void>;
}

let userCreatedPort: AuthUserCreatedPort | undefined;

export function wireAuthUserCreated(port: AuthUserCreatedPort): void {
	userCreatedPort = port;
}

export function authUserCreated(): AuthUserCreatedPort {
	if (!userCreatedPort) {
		throw new DomainError("internal", "Auth user-created port is not wired", { code: "auth.user_created_port_not_wired" });
	}

	return userCreatedPort;
}

/** A session Better Auth is about to create (`onSessionCreating`) or has created. `path` and `headers` come from the endpoint, when a request made it. */
export interface AuthSessionCreation {
	userId: string;
	path: string | undefined;
	headers: Headers | undefined;
	/** Set on the after-create hook: the stored row's id and whether it already carries client metadata. */
	sessionId?: string | undefined;
	ipAddress?: string | null | undefined;
	userAgent?: string | null | undefined;
}

/** Runs around every session Better Auth creates. The app registers the implementation at startup. */
export interface AuthSessionPort {
	onSessionCreating(session: AuthSessionCreation): Promise<void>;
	onSessionCreated(session: AuthSessionCreation): Promise<void>;
	/** Runs once a login's session survived the whole endpoint (a discarded two-factor challenge is not a login). */
	onLoginCompleted(login: { userId: string; path: string | undefined; headers: Headers | undefined }): void | Promise<void>;
}

let sessionPort: AuthSessionPort | undefined;

export function wireAuthSession(port: AuthSessionPort): void {
	sessionPort = port;
}

export function authSession(): AuthSessionPort {
	if (!sessionPort) {
		throw new DomainError("internal", "Auth session port is not wired", { code: "auth.session_port_not_wired" });
	}

	return sessionPort;
}
