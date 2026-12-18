import type { ClientConnection } from "./client.connection";

/**
 * Closes the given connections and removes each from its owner in the same
 * step, so a later fan-out or revalidation round cannot reach a closed socket.
 * `remove` is the owner's unregister (it drops the indexes and logs); returns
 * how many were closed.
 */
export function disconnectConnections(
	connections: readonly ClientConnection[],
	remove: (connectionId: string) => void,
	reason: string,
	code = 4001,
): number {
	let closed = 0;
	for (const connection of connections) {
		connection.close(code, reason);
		remove(connection.connectionId);
		closed++;
	}

	return closed;
}
