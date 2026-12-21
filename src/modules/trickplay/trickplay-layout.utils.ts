import { dirname, join } from "node:path";

import { file } from "bun";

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
 * Copies the last frame file into the uncued slots of an incomplete grid, so
 * the tile encode sees the same full grid the duplicate timestamps produced
 * — byte-identical sprites — without re-decoding them. Runs after failed
 * frames have been replaced, so a filler slot copies a placeholder when the
 * last real frame could not be read, matching a failed duplicate decode.
 */
export async function writeFillerFrames(realFrames: ReadonlyArray<{ readonly framePath: string }>, tilesPerSprite: number): Promise<void> {
	const lastFrame = realFrames.at(-1);
	if (!lastFrame || realFrames.length >= tilesPerSprite) return;

	const framesDir = dirname(lastFrame.framePath);
	await Promise.all(
		Array.from({ length: tilesPerSprite - realFrames.length }, (_, offset) => {
			const fillerPath = join(framesDir, `frame_${String(realFrames.length + offset).padStart(4, "0")}.webp`);

			return Bun.write(fillerPath, file(lastFrame.framePath));
		}),
	);
}
