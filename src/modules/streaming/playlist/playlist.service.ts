import { serverConfig } from "@/config/server/server.config";
import { streamingManager as streamingRuntimeService } from "@/modules/streaming/runtime/streaming.manager";
import { PLAYLIST_FILE_NAME } from "@/modules/streaming/utils/segment-name.utils";
import { DomainError, errorMessage, isMissingFile } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { type PlaylistFileCache, playlistFileCache } from "./playlist.cache";

interface ServiceDependencies {
	runtime: Pick<typeof streamingRuntimeService, "keepAlive" | "waitForPlaylist" | "getFilePath" | "getSessionState">;
	fileCache: Pick<PlaylistFileCache, "read">;
}

const defaultDependencies: ServiceDependencies = {
	runtime: streamingRuntimeService,
	fileCache: playlistFileCache,
};

export class PlaylistService {
	readonly serviceName = "PlaylistService";
	readonly logger = createLogger("PlaylistService");

	private readonly dependencies: ServiceDependencies;

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async get(sessionId: string, signal?: AbortSignal): Promise<Blob> {
		const { runtime, fileCache } = this.dependencies;
		runtime.keepAlive(sessionId);

		try {
			await runtime.waitForPlaylist(sessionId, undefined, signal);
		} catch (error) {
			// A client that disconnected mid-wait is not a server failure: rethrow
			// the abort so the HTTP layer answers 499 instead of logging a 500.
			if (signal?.aborted || signal?.reason === error) throw error;
			if (error instanceof DomainError) throw error;

			throw new DomainError("internal", errorMessage(error), { cause: error, code: "stream.playlist_unavailable" });
		}

		const playlistPath = runtime.getFilePath(sessionId, PLAYLIST_FILE_NAME);
		// The generation is the playlist revision: an ffmpeg restart reuses segment
		// names with new bytes, so the URLs must change with it (see playlist.cache).
		const generation = runtime.getSessionState(sessionId)?.generation;
		const result = await fileCache.read(sessionId, playlistPath, serverConfig.stream.hlsSegmentDurationSeconds, generation);
		if (!result.ok) {
			if (isMissingFile(result.error)) {
				throw new DomainError("timeout", "Playlist is being rebuilt (seek in progress) — retry shortly", {
					code: "stream.playlist_rebuilding",
				});
			}

			throw result.error;
		}

		return result.playlist;
	}
}

export const playlistService = new PlaylistService();
