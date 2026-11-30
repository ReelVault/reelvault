import { serverConfig } from "@/config/server/server.config";

export interface TrickplayLayout {
	readonly tileWidth: number;
	readonly tileHeight: number;
	readonly columns: number;
	readonly tilesPerSprite: number;
}

export function resolveTrickplayLayout(): TrickplayLayout {
	const tileWidth = serverConfig.trickplay.tileWidth;
	const columns = serverConfig.trickplay.columns;

	return {
		tileWidth,
		tileHeight: Math.round((tileWidth * 9) / 16 / 2) * 2,
		columns,
		tilesPerSprite: columns * columns,
	};
}

/**
 * xstack needs a full grid (and ≥2 inputs for its relative layout) — pad
 * the last chunk by repeating its final timestamp; unused tiles are never
 * referenced by the VTT.
 */
export function padLastChunk(chunks: number[][], tilesPerSprite: number): void {
	const lastChunk = chunks.at(-1);
	const padSource = lastChunk?.at(-1);
	if (lastChunk && padSource !== undefined) {
		while (lastChunk.length < tilesPerSprite) lastChunk.push(padSource);
	}
}
