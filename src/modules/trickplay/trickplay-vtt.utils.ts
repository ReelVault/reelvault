interface TrickplaySpriteRef {
	readonly url: string;
}

interface TrickplayVttLayout {
	readonly tileWidth: number;
	readonly tileHeight: number;
	readonly columns: number;
	readonly tilesPerSprite: number;
}

interface TrickplayCueParams {
	readonly layout: TrickplayVttLayout;
	readonly frameCount: number;
	readonly durationSeconds: number;
	readonly effectiveInterval: number;
}

interface TrickplayCue {
	readonly startSeconds: number;
	readonly endSeconds: number;
	readonly x: number;
	readonly y: number;
	readonly spriteUrl: string;
}

/** Cue timeline spans the whole duration; each cue points at its tile inside its sprite. */
export function buildTrickplayCues(params: TrickplayCueParams, sprites: readonly TrickplaySpriteRef[]): TrickplayCue[] {
	const { layout, frameCount, durationSeconds, effectiveInterval } = params;
	const cues: TrickplayCue[] = [];
	for (let index = 0; index < frameCount; index++) {
		const spriteIndex = Math.floor(index / layout.tilesPerSprite);
		const positionInSprite = index % layout.tilesPerSprite;
		cues.push({
			startSeconds: index * effectiveInterval,
			endSeconds: Math.min((index + 1) * effectiveInterval, durationSeconds),
			x: (positionInSprite % layout.columns) * layout.tileWidth,
			y: Math.floor(positionInSprite / layout.columns) * layout.tileHeight,
			spriteUrl: sprites[spriteIndex]?.url ?? sprites[0]?.url ?? "",
		});
	}

	return cues;
}

function vttTimestamp(seconds: number): string {
	// Round to whole milliseconds first, then split — `secs.toFixed(3)` alone
	// could emit `00:00:60.000` for values within half a millisecond of a minute.
	const totalMs = Math.max(0, Math.round(seconds * 1000));
	const hours = Math.floor(totalMs / 3_600_000);
	const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
	const secs = Math.floor((totalMs % 60_000) / 1000);
	const millis = totalMs % 1000;

	return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}

/** WebVTT with `#xywh=` sprite payloads — the exact format `use-player-trickplay` parses. */
export function buildTrickplayVtt(cues: readonly TrickplayCue[], tileWidth: number, tileHeight: number): string {
	const blocks = cues.map((cue) => {
		const payload = `${cue.spriteUrl}#xywh=${cue.x},${cue.y},${tileWidth},${tileHeight}`;

		return `${vttTimestamp(cue.startSeconds)} --> ${vttTimestamp(cue.endSeconds)}\n${payload}`;
	});

	return `WEBVTT\n\n${blocks.join("\n\n")}\n`;
}
