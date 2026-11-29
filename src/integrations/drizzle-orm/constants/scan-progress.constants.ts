/** Lifecycle of a library scan, persisted on its worker operation. */
export const SCAN_PHASES = ["queued", "discovering", "enqueueing", "completed", "failed", "cancelled"] as const;
export type ScanPhase = (typeof SCAN_PHASES)[number];
