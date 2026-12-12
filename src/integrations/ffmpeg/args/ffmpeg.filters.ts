/**
 * The FFmpeg video filters the server builds.
 */

/**
 * Scales the source to fit inside the box and letterbox-pads it to exactly
 * `width`×`height`, so every output of a given size has the same dimensions.
 */
export function buildFitPadFilter(width: number, height: number): string {
	return `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black`;
}

/**
 * Scales the source to fit inside the box without ever upscaling it: a source
 * smaller than the box encodes at (its even-truncated) own size instead of
 * being stretched to the box. The pad targets the scaled size, so no black
 * canvas is re-added. Sources at or above the box scale down to fit it,
 * keeping their aspect ratio. The even truncation keeps the 4:2:0 encode legal
 * for odd-sized and portrait sources, whose scaled width can land odd.
 */
export function buildNoUpscaleFitPadFilter(width: number, height: number): string {
	return `scale=trunc(min(max(iw\\,ih*a)\\,min(${width}\\,${height}*a))/2)*2:trunc(min(max(iw/a\\,ih)\\,min(${width}/a\\,${height}))/2)*2,pad=iw:ih:(ow-iw)/2:(oh-ih)/2:black`;
}
