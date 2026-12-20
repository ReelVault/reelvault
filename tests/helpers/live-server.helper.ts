import { createHttpApp } from "@/api/http-app.factory";
import { MAX_BACKUP_UPLOAD_MAX_BYTES, MAX_REQUEST_BODY_BYTES } from "@/config/server/server.constants";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { usersRepository } from "@/repositories/users/users.repository";

/** A port the kernel just handed out and the test released, so the booted server can bind it. */
export async function freePort(): Promise<number> {
	const server = Bun.serve({ port: 0, fetch: () => new Response("") });
	const port = server.port;
	await server.stop(true);
	if (port === undefined) throw new Error("Bun.serve did not report its port");

	return port;
}

/**
 * Polls `url` until something answers. A separately booted process comes up
 * asynchronously, so this wait cannot be replaced by a listen callback.
 * Returns the first response; the caller asserts its content.
 */
export async function waitForHttp(url: string, timeoutMs: number): Promise<Response> {
	const deadline = Date.now() + timeoutMs;
	let lastError: unknown;
	for (;;) {
		try {
			return await fetch(url);
		} catch (error) {
			lastError = error;
		}
		if (Date.now() > deadline) throw new Error(`No answer from ${url} within ${timeoutMs} ms (last error: ${String(lastError)})`);
		await Bun.sleep(100);
	}
}

export interface LiveTestServer {
	readonly baseUrl: string;
	readonly webSocketUrl: string;
	stop(): Promise<void>;
}

/** Boots the real HTTP app on a random loopback port; stop it in a `finally`. */
export async function startLiveServer(): Promise<LiveTestServer> {
	const port = await freePort();
	const app = createHttpApp();
	await new Promise<void>((resolve) => {
		app.listen(
			{ port, hostname: "127.0.0.1", maxRequestBodySize: Math.max(MAX_REQUEST_BODY_BYTES, MAX_BACKUP_UPLOAD_MAX_BYTES), idleTimeout: 30 },
			resolve,
		);
	});

	return {
		baseUrl: `http://127.0.0.1:${port}`,
		webSocketUrl: `ws://127.0.0.1:${port}`,
		stop: () => app.stop(true),
	};
}

/** The `Cookie` header a browser would send after `response`: every cookie the server set, joined. */
export function cookieHeaderFrom(response: Response): string {
	return response.headers
		.getSetCookie()
		.map((setCookie) => setCookie.split(";")[0]?.trim() ?? "")
		.filter((pair) => pair.length > 0)
		.join("; ");
}

export interface LiveAccount {
	readonly email: string;
	readonly userId: string;
	/** The `Cookie` header of the session Better Auth opened at sign-up. */
	readonly cookie: string;
}

/** Creates a real account and session through Better Auth against the shared test database. */
export async function createLiveAccount(): Promise<LiveAccount> {
	const email = `live-${crypto.randomUUID()}@example.com`;
	const signUp = await betterAuthApi.signUpEmail({ name: "Live Server", email, password: "live-server-password" });
	if (!signUp.ok) throw new Error(`Sign-up answered ${signUp.status}`);
	const cookie = cookieHeaderFrom(signUp);
	if (cookie.length === 0) throw new Error("Better Auth set no session cookie");
	const user = await usersRepository.findByEmail(email);
	if (!user) throw new Error("The signed-up account was not stored");

	return { email, userId: user.id, cookie };
}
