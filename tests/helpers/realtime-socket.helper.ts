import { realtimeService } from "@/modules/realtime/realtime.service";

/** What one socket observes: the event types its client was sent, and whether the server closed the socket. */
export interface SocketProbe {
	readonly eventTypes: string[];
	readonly closed: boolean;
}

const registeredConnectionIds: string[] = [];

/**
 * Registers a socket double for one auth session (and optionally one profile) and returns what its
 * client observes. Call {@link unregisterSocketDoubles} in an `afterEach` so the connections do not
 * outlive the test.
 */
export function connectSocketDouble(connectionId: string, userId: string, sessionId: string, profileId?: string): SocketProbe {
	const messages: string[] = [];
	let closed = false;
	realtimeService.register({
		connectionId,
		userId,
		sessionId,
		profileId,
		socket: {
			send(message) {
				messages.push(message);

				return 1;
			},
			close() {
				closed = true;
			},
		},
	});
	registeredConnectionIds.push(connectionId);

	return {
		get eventTypes() {
			return messages.map((message) => JSON.parse(message).type);
		},
		get closed() {
			return closed;
		},
	};
}

/** Unregisters every socket double connected since the last call. */
export function unregisterSocketDoubles(): void {
	for (const connectionId of registeredConnectionIds.splice(0)) realtimeService.unregister(connectionId);
}
