/** Admin multipliers scale the host-derived budget but never drop it below one worker. */
export function scaleTrickplayConcurrency(base: number, multiplier: number): number {
	return Math.max(1, Math.round(base * multiplier));
}
