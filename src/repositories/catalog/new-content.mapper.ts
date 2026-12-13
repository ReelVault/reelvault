import type { MetadataWithRelation, SelectFields } from "@reelvault/sdk/common";
import { applyFields, includesField, type ParsedFieldsConfig } from "@/integrations/drizzle-orm/query/parsing/fields.parser";

export type NewContentBadge = "title" | "episodes";

/**
 * A newly added title and its first media can be stamped seconds apart by the
 * scanner. Within this tolerance they count as one event and the title is
 * marked `"title"` instead of looking like an update to an existing title.
 */
export const NEW_CONTENT_CREATED_AT_TOLERANCE_MS = 60_000;

const MS_PER_DAY = 86_400_000;

/** Fields added to the SDK metadata DTO until the shared contract ships them. */
export interface MetadataNewContentFields {
	/** ISO timestamp of the newest media file, or null when the title has no media. */
	latestMediaCreatedAt: string | null;
	/** Null when no badge applies; optional in the SDK contract for older clients. */
	newContent: NewContentBadge | null;
}

/** The two column values the badge needs, read from the already-fetched row. */
export interface NewContentSource {
	type: string;
	createdAt: Date;
	latestMediaCreatedAt: Date | null;
}

/**
 * `"title"` when the title itself is new (always for movies), `"episodes"` when
 * media was added to an existing series (a new season or episode), null when
 * the title has no media, the window is disabled (`0`) or the newest media is
 * older than the configured window.
 *
 * "Existed before" means `latestMediaCreatedAt` is more than
 * NEW_CONTENT_CREATED_AT_TOLERANCE_MS after `createdAt`; a first scan where
 * both timestamps are close is deliberately reported as `"title"`.
 */
export function newContentBadge(source: NewContentSource, windowDays: number, nowMs: number): NewContentBadge | null {
	if (windowDays <= 0 || !source.latestMediaCreatedAt) return null;

	const latestMediaMs = source.latestMediaCreatedAt.getTime();
	if (latestMediaMs > nowMs || nowMs - latestMediaMs >= windowDays * MS_PER_DAY) return null;

	if (source.type !== "tv_show") return "title";

	return latestMediaMs - source.createdAt.getTime() > NEW_CONTENT_CREATED_AT_TOLERANCE_MS ? "episodes" : "title";
}

/**
 * Badge selection for a card already projected by `hydrateRows`: the card
 * carries both badge keys appended after the projected fields, so a caller
 * that requested a narrower list only has to drop the unselected badges
 * instead of running `applyFields` over the whole card a second time.
 */
interface ProjectedNewContentSelection {
	keepLatestMediaCreatedAt: boolean;
	keepNewContent: boolean;
	/**
	 * `newContent` was requested before a later top-level field. The card
	 * carries it appended last, but the mask orders it by its requested
	 * position, so `applyFields` must still order it for byte-identical keys.
	 */
	newContentNeedsMaskOrder: boolean;
}

/** Badge fields one page must compute; resolved once per page, never per row. Passed only by callers that project away every badge outside the selection. */
export interface NewContentFieldSelection {
	keepLatestMediaCreatedAt: boolean;
	keepNewContent: boolean;
}

/** Resolves which badge fields a fields config keeps; an absent or empty config keeps both. */
export function newContentFieldSelection(config?: ParsedFieldsConfig): NewContentFieldSelection {
	return {
		keepLatestMediaCreatedAt: includesField(config, "latestMediaCreatedAt"),
		keepNewContent: includesField(config, "newContent"),
	};
}

/** Resolves the badge selection for one parsed fields config; an absent selection keeps both badges. */
function projectedNewContentSelection(config: ParsedFieldsConfig | undefined): ProjectedNewContentSelection {
	if (!config?.fields.length) {
		return { keepLatestMediaCreatedAt: true, keepNewContent: true, newContentNeedsMaskOrder: false };
	}

	const { keepLatestMediaCreatedAt, keepNewContent } = newContentFieldSelection(config);

	// The mask orders keys by first occurrence, so a top-level field after
	// `newContent` (by any path) puts the appended-last badge out of order.
	const seen = new Set<string>();
	let sawNewContent = false;
	let sawTopLevelAfterNewContent = false;
	for (const field of config.fields) {
		const dotIndex = field.indexOf(".");
		const topLevel = dotIndex === -1 ? field : field.slice(0, dotIndex);
		if (seen.has(topLevel)) continue;
		seen.add(topLevel);
		if (sawNewContent) sawTopLevelAfterNewContent = true;
		if (topLevel === "newContent") sawNewContent = true;
	}

	return {
		keepLatestMediaCreatedAt,
		keepNewContent,
		newContentNeedsMaskOrder: keepNewContent && (!sawNewContent || sawTopLevelAfterNewContent),
	};
}

/**
 * Returns the card without the badge keys the selection does not keep. The
 * card was already projected by the same fields config that `F` names
 * (`hydrateRows` applies it before appending the badges), so the returned
 * card satisfies that projection.
 */
function stripUnselectedNewContentFields<F extends string>(
	card: MetadataWithRelation & Partial<MetadataNewContentFields>,
	selection: ProjectedNewContentSelection,
): SelectFields<MetadataWithRelation, F>;
function stripUnselectedNewContentFields(
	card: MetadataWithRelation & Partial<MetadataNewContentFields>,
	selection: ProjectedNewContentSelection,
): unknown {
	if (!(selection.keepLatestMediaCreatedAt || selection.keepNewContent)) {
		const { latestMediaCreatedAt: _latestMediaCreatedAt, newContent: _newContent, ...rest } = card;

		return rest;
	}
	if (!selection.keepLatestMediaCreatedAt) {
		const { latestMediaCreatedAt: _latestMediaCreatedAt, ...rest } = card;

		return rest;
	}
	if (!selection.keepNewContent) {
		const { newContent: _newContent, ...rest } = card;

		return rest;
	}

	return card;
}

/**
 * Maps already-projected cards by id for one page. Cards arrive projected by
 * `config` except the appended badges: unselected badges are stripped once
 * per unique card instead of running `applyFields` over the whole card a
 * second time, and when `newContent` was requested before a later top-level
 * field the mask order is applied instead so key order stays identical.
 */
export function projectedCardsById<F extends string>(
	cards: readonly MetadataWithRelation[],
	config: ParsedFieldsConfig<F>,
): Map<string, SelectFields<MetadataWithRelation, F>> {
	const selection = projectedNewContentSelection(config);
	const byId = new Map<string, SelectFields<MetadataWithRelation, F>>();

	for (const card of cards) {
		const projected = selection.newContentNeedsMaskOrder ? applyFields(card, config) : stripUnselectedNewContentFields<F>(card, selection);
		byId.set(card.id, projected);
	}

	return byId;
}

/** Decorates one projected row from its source columns without another query. */
export function withNewContentFields<TRow extends object>(
	row: TRow,
	source: NewContentSource,
	windowDays: number,
	nowMs?: number,
): TRow & MetadataNewContentFields;
export function withNewContentFields<TRow extends object>(
	row: TRow,
	source: NewContentSource,
	windowDays: number,
	nowMs: number,
	selection: NewContentFieldSelection,
): TRow & Partial<MetadataNewContentFields>;
export function withNewContentFields<TRow extends object>(
	row: TRow,
	source: NewContentSource,
	windowDays: number,
	nowMs: number = Date.now(),
	selection?: NewContentFieldSelection,
): TRow & Partial<MetadataNewContentFields> {
	const result: TRow & Partial<MetadataNewContentFields> = { ...row };

	if (selection?.keepLatestMediaCreatedAt ?? true) {
		result.latestMediaCreatedAt = source.latestMediaCreatedAt?.toISOString() ?? null;
	} else {
		Reflect.deleteProperty(result, "latestMediaCreatedAt");
	}
	if (selection?.keepNewContent ?? true) {
		result.newContent = newContentBadge(source, windowDays, nowMs);
	} else {
		Reflect.deleteProperty(result, "newContent");
	}

	return result;
}
