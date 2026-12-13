/** One title/episode inside a bulk operation. `itemKey` is its stable identity for dedupe. */
export interface CoalesceItem {
	itemKey: string;
	label: string;
	group?: string | undefined;
}

export type CoalesceOutcome =
	| { status: "suppressed" }
	| { status: "single"; item: CoalesceItem }
	| { status: "digest"; count: number; counts: Record<string, number>; sample: string[]; itemKeys: string[] };
