import { MINUTE } from "@/config/server/server.constants";

/** Skips in a short window are counted, then reported by one warning instead of one per file. */
const WARN_WINDOW_MS = 30_000;
/** A skip briefly stops batch enqueues so a full budget cannot queue thousands of doomed jobs. */
const EXHAUSTED_TTL_MS = 5 * MINUTE;

/** Owns the in-process storage-budget skip counter and its single periodic flush. */
export class StorageBudgetTracker {
	private skipped = 0;
	private exhaustedAt = 0;
	private details: Record<string, number> = {};
	private timer: ReturnType<typeof setTimeout> | null = null;
	private readonly warn: (skipped: number, details: Record<string, number>) => void;

	constructor(warn: (skipped: number, details: Record<string, number>) => void) {
		this.warn = warn;
	}

	record(details: Record<string, number> = {}): void {
		this.skipped++;
		this.exhaustedAt = Date.now();
		if (Object.keys(details).length > 0) this.details = details;
		if (this.timer) return;

		// One unref'd timer per window: it flushes after skips have had time to
		// accumulate, so a saturated pass logs one warning with a real count.
		const timer = setTimeout(() => {
			this.timer = null;
			this.flush();
		}, WARN_WINDOW_MS);
		timer.unref();
		this.timer = timer;
	}

	flush(): void {
		if (this.skipped === 0) return;

		const skipped = this.skipped;
		this.skipped = 0;
		this.warn(skipped, this.details);
	}

	isExhausted(): boolean {
		return Date.now() - this.exhaustedAt < EXHAUSTED_TTL_MS;
	}

	reset(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		this.skipped = 0;
		this.exhaustedAt = 0;
		this.details = {};
	}
}
