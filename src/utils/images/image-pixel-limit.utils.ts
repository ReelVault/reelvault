import { KIB } from "@/utils/bytes/bytes.utils";
import { clamp } from "@/utils/math/math.utils";

const MIN_INPUT_PIXELS = 12_000_000;
const MAX_INPUT_PIXELS = 40_000_000;
/** One GiB of RAM buys this many decoded input pixels: 8 GiB reaches the 40 MP ceiling. */
const PIXELS_PER_GIB = 5_000_000;

/**
 * The decode ceiling for one input image. A 40 MP RGBA decode pipeline holds
 * about 160 MB per concurrent job, so the ceiling follows the installed RAM
 * between a 12 MP floor on small boxes and 40 MP from 8 GiB.
 */
export function maxInputPixelsForRam(totalKiB: number): number {
	const gib = totalKiB / (KIB * KIB);

	return clamp(Math.floor(gib * PIXELS_PER_GIB), MIN_INPUT_PIXELS, MAX_INPUT_PIXELS);
}
