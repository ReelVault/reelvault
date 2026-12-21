import { MAX_SESSION_SUBSCRIPTIONS_PER_CONNECTION } from "@/modules/realtime/realtime.constants";

import type { ClientConnection } from "./client.connection";

export class ConnectionRegistry {
	private readonly clients = new Map<string, ClientConnection>();
	private readonly clientsByUser = new Map<string, Set<string>>();
	/** connectionIds of every admin socket: `isAdmin` is fixed at construction, so this index never goes stale. */
	private readonly clientsByAdmin = new Set<string>();
	private readonly clientsByProfile = new Map<string, Set<string>>();
	/** authSessionId -> connectionId */
	private readonly clientsByAuthSession = new Map<string, Set<string>>();
	/** apiKeyId -> connectionId */
	private readonly clientsByApiKey = new Map<string, Set<string>>();
	/** playbackSessionId -> connectionId */
	private readonly clientsByPlaybackSession = new Map<string, Set<string>>();
	/** connectionId -> Set<playbackSessionId> */
	private readonly sessionSubscriptions = new Map<string, Set<string>>();

	add(client: ClientConnection): void {
		this.clients.set(client.connectionId, client);
		this.index(this.clientsByUser, client.userId, client.connectionId);
		if (client.isAdmin) this.clientsByAdmin.add(client.connectionId);
		if (client.profileId) this.index(this.clientsByProfile, client.profileId, client.connectionId);

		if (client.sessionId) this.index(this.clientsByAuthSession, client.sessionId, client.connectionId);
		if (client.apiKeyId) this.index(this.clientsByApiKey, client.apiKeyId, client.connectionId);
	}

	remove(connectionId: string): ClientConnection | undefined {
		const client = this.clients.get(connectionId);
		if (!client) return undefined;

		this.clients.delete(connectionId);
		this.removeIndex(this.clientsByUser, client.userId, connectionId);
		if (client.isAdmin) this.clientsByAdmin.delete(connectionId);
		if (client.profileId) this.removeIndex(this.clientsByProfile, client.profileId, connectionId);

		if (client.sessionId) this.removeIndex(this.clientsByAuthSession, client.sessionId, connectionId);
		if (client.apiKeyId) this.removeIndex(this.clientsByApiKey, client.apiKeyId, connectionId);

		const subs = this.sessionSubscriptions.get(connectionId);
		if (subs) {
			this.sessionSubscriptions.delete(connectionId);
			for (const sessionId of subs) {
				this.removeIndex(this.clientsByPlaybackSession, sessionId, connectionId);
			}
		}

		return client;
	}

	get(connectionId: string): ClientConnection | undefined {
		return this.clients.get(connectionId);
	}

	getAll(): IterableIterator<ClientConnection> {
		return this.clients.values();
	}

	count(): number {
		return this.clients.size;
	}

	subscribePlaybackSession(connectionId: string, playbackSessionId: string): boolean {
		if (!this.clients.has(connectionId)) return false;

		let subs = this.sessionSubscriptions.get(connectionId);
		if (!subs) {
			subs = new Set();
			this.sessionSubscriptions.set(connectionId, subs);
		}

		if (!subs.has(playbackSessionId) && subs.size >= MAX_SESSION_SUBSCRIPTIONS_PER_CONNECTION) {
			return false;
		}

		subs.add(playbackSessionId);
		this.index(this.clientsByPlaybackSession, playbackSessionId, connectionId);

		return true;
	}

	unsubscribePlaybackSession(connectionId: string, playbackSessionId: string): void {
		this.sessionSubscriptions.get(connectionId)?.delete(playbackSessionId);
		this.removeIndex(this.clientsByPlaybackSession, playbackSessionId, connectionId);
	}

	dropPlaybackSession(playbackSessionId: string): void {
		const connIds = this.clientsByPlaybackSession.get(playbackSessionId);
		if (!connIds) return;

		this.clientsByPlaybackSession.delete(playbackSessionId);
		for (const connId of connIds) {
			this.sessionSubscriptions.get(connId)?.delete(playbackSessionId);
		}
	}

	isSubscribed(connectionId: string, playbackSessionId: string): boolean {
		return this.sessionSubscriptions.get(connectionId)?.has(playbackSessionId) ?? false;
	}

	/** Playback sessions this connection subscribed to — replay must honor them like live fan-out. */
	getPlaybackSessionIds(connectionId: string): readonly string[] {
		const subscriptions = this.sessionSubscriptions.get(connectionId);
		if (!subscriptions) return [];

		return [...subscriptions];
	}

	findConnectionsByUser(userId: string): ClientConnection[] {
		return this.collect(this.clientsByUser.get(userId));
	}

	/**
	 * Yields a user's connections without materializing an array. The fan-out
	 * path over many users uses this so one send allocates no per-member array.
	 */
	*iterateConnectionsByUser(userId: string): IterableIterator<ClientConnection> {
		const ids = this.clientsByUser.get(userId);
		if (!ids) return;
		for (const id of ids) {
			const connection = this.clients.get(id);
			if (connection) yield connection;
		}
	}

	countByUser(userId: string): number {
		return this.clientsByUser.get(userId)?.size ?? 0;
	}

	findAdminConnections(): ClientConnection[] {
		return this.collect(this.clientsByAdmin);
	}

	isUserOnline(userId: string): boolean {
		return (this.clientsByUser.get(userId)?.size ?? 0) > 0;
	}

	findConnectionsByProfile(profileId: string): ClientConnection[] {
		return this.collect(this.clientsByProfile.get(profileId));
	}

	findConnectionsByAuthSession(sessionId: string): ClientConnection[] {
		return this.collect(this.clientsByAuthSession.get(sessionId));
	}

	findConnectionsByApiKey(apiKeyId: string): ClientConnection[] {
		return this.collect(this.clientsByApiKey.get(apiKeyId));
	}

	findConnectionsByPlaybackSession(sessionId: string): ClientConnection[] {
		return this.collect(this.clientsByPlaybackSession.get(sessionId));
	}

	/** Connections tied to a session id through either index, for general event fan-out. */
	findConnectionsBySession(sessionId: string): Iterable<ClientConnection> {
		const authIds = this.clientsByAuthSession.get(sessionId);
		const playbackIds = this.clientsByPlaybackSession.get(sessionId);

		if (authIds?.size && playbackIds?.size) {
			return [...this.collect(authIds), ...this.collect(playbackIds, authIds)];
		}

		return this.collect(authIds?.size ? authIds : playbackIds);
	}

	getStats() {
		return {
			totalConnections: this.clients.size,
			uniqueUsers: this.clientsByUser.size,
			uniqueProfiles: this.clientsByProfile.size,
			uniquePlaybackSessions: this.clientsByPlaybackSession.size,
		};
	}

	private collect(ids?: Set<string>, exclude?: Set<string>): ClientConnection[] {
		if (!ids || ids.size === 0) return [];

		const result: ClientConnection[] = [];
		for (const id of ids) {
			if (exclude?.has(id)) continue;
			const conn = this.clients.get(id);
			if (conn) result.push(conn);
		}

		return result;
	}

	private index(map: Map<string, Set<string>>, key: string, connectionId: string): void {
		let set = map.get(key);
		if (!set) {
			set = new Set();
			map.set(key, set);
		}

		set.add(connectionId);
	}

	private removeIndex(map: Map<string, Set<string>>, key: string, connectionId: string): void {
		const set = map.get(key);
		if (!set) return;

		set.delete(connectionId);
		if (set.size === 0) map.delete(key);
	}
}
