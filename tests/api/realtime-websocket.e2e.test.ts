import { expect, test } from "bun:test";

import { realtimeService } from "@/modules/realtime/realtime.service";
import { isRecord } from "@/utils/types/type.utils";

import { createLiveAccount, startLiveServer } from "../helpers/live-server.helper";
import { waitFor } from "../helpers/wait.helper";
import { prepareSecuritySuite } from "../security/security.helper";

// The real socket layer: a Bun listener, a real Better Auth session and the
// Elysia `.ws()` route. The existing socket tests use doubles; this one proves
// the glue between the upgrade, the connection registry and the wire protocol.
prepareSecuritySuite();

const SOCKET_PATH = "/v1/events/ws";
const FRAME_TIMEOUT_MS = 5_000;
/**
 * Bun's WebSocket constructor accepts connection options (headers); the DOM lib
 * this repo's tsconfig loads only types the protocols form of the constructor.
 */
const BunWebSocket = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket;
/** waitFor polls every 2 ms, so this is roughly ten seconds of patience on a loaded runner. */
const STATE_ATTEMPTS = 5_000;

/** One inbound frame, parsed; a hostile or binary frame reads as an empty record. */
function nextFrame(socket: WebSocket): Promise<Record<string, unknown>> {
	const received = new Promise<Record<string, unknown>>((resolve) => {
		socket.addEventListener(
			"message",
			(event) => {
				const parsed: unknown = JSON.parse(String(event.data));
				resolve(isRecord(parsed) ? parsed : {});
			},
			{ once: true },
		);
	});
	const deadline = Bun.sleep(FRAME_TIMEOUT_MS).then((): never => {
		throw new Error(`No socket frame within ${FRAME_TIMEOUT_MS} ms`);
	});

	return Promise.race([received, deadline]);
}

async function openSocket(url: string, headers: Record<string, string>): Promise<WebSocket> {
	const socket = new BunWebSocket(url, { headers });
	await new Promise<void>((resolve, reject) => {
		socket.addEventListener("open", () => resolve(), { once: true });
		socket.addEventListener("error", () => reject(new Error(`The socket at ${url} failed to open`)), { once: true });
		socket.addEventListener("close", (event) => reject(new Error(`The socket at ${url} closed before opening: ${event.code}`)), {
			once: true,
		});
	});

	return socket;
}

test("a signed-in client exchanges a ping for a pong over the real event socket", async () => {
	const account = await createLiveAccount();
	const server = await startLiveServer();
	try {
		const socket = await openSocket(`${server.webSocketUrl}${SOCKET_PATH}`, { cookie: account.cookie });
		try {
			// The route registers the connection from its async open handler; a ping sent before that lands is dropped.
			await waitFor(() => realtimeService.isUserOnline(account.userId), STATE_ATTEMPTS);
			socket.send(JSON.stringify({ type: "ping" }));
			const frame = await nextFrame(socket);

			expect(frame.type).toBe("pong");
			expect(Date.parse(String(frame.occurredAt))).not.toBeNaN();

			socket.close(1000, "test done");
			// The close handler unregisters the connection; a leaked registration would outlive the socket.
			await waitFor(() => !realtimeService.isUserOnline(account.userId), STATE_ATTEMPTS);
		} finally {
			socket.close();
		}
	} finally {
		await server.stop();
	}
}, 30_000);
