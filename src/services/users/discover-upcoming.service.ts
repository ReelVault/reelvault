import { DAY } from "@/config/server/server.constants";
import type { DiscoverCardRow } from "@/repositories/discover-card.reader";
import { findUpcoming } from "@/repositories/discover-upcoming.reader";
import { findCardContentRatings } from "@/repositories/metadata/kids-content.reader";
import { throwIfAborted } from "@/utils/cancellation.utils";
import { DomainError } from "@/utils/domain.errors";
import { formatDateOnly, parseDateRangeBound } from "@/utils/time.utils";
import { currentKidsRatingPolicy, isKidsProfile, isRatingAllowedForKids } from "./kids-content.service";

export const UPCOMING_DEFAULT_DAYS = 30;
export const UPCOMING_MAX_DAYS = 90;
export const UPCOMING_DEFAULT_LIMIT = 20;

export interface UpcomingServiceQuery {
	from?: string | undefined;
	to?: string | undefined;
	libraryId?: string | undefined;
	type?: "movie" | "episode" | "any" | undefined;
	page?: number | undefined;
	limit?: number | undefined;
}

function dayOf(value: string, field: "from" | "to"): string {
	const date = parseDateRangeBound(value, field);
	if (Number.isNaN(date.getTime())) {
		throw new DomainError("validation", "Invalid upcoming calendar date", {
			code: "validation.invalid_date",
			params: { field },
		});
	}

	return formatDateOnly(date, "utc");
}

function addDays(day: string, days: number): string {
	return formatDateOnly(new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY), "utc");
}

export async function getUpcomingPage(query: UpcomingServiceQuery, signal?: AbortSignal, profileId?: string) {
	throwIfAborted(signal);

	const today = formatDateOnly(new Date(), "utc");
	const from = query.from === undefined ? today : dayOf(query.from, "from");
	const to = query.to === undefined ? addDays(from, UPCOMING_DEFAULT_DAYS) : dayOf(query.to, "to");
	const fromDay = Date.parse(`${from}T00:00:00.000Z`);
	const toDay = Date.parse(`${to}T00:00:00.000Z`);
	const spanDays = (toDay - fromDay) / DAY;

	if (spanDays < 0 || spanDays > UPCOMING_MAX_DAYS) {
		throw new DomainError("validation", "Invalid upcoming calendar range", {
			code: "validation.invalid_date_range",
			params: { from, to },
		});
	}

	const page = query.page ?? 1;
	const limit = query.limit ?? UPCOMING_DEFAULT_LIMIT;
	const result = findUpcoming({ from, to, libraryId: query.libraryId, type: query.type, page, limit }, signal);
	let items: DiscoverCardRow[] = result.items;
	if (await isKidsProfile(profileId)) {
		// Cards do not carry a rating, so resolve it in one batched read. Episode
		// ids resolve to their parent show's rating in the reader.
		const ratings = await findCardContentRatings(items);
		const { ceiling, includeUnrated } = currentKidsRatingPolicy();
		items = items.filter((card) => isRatingAllowedForKids(ratings.get(card.id), ceiling, includeUnrated));
	}
	const totalPages = Math.ceil(result.total / limit);

	return {
		data: items,
		page,
		limit,
		total: result.total,
		totalPages,
		hasMore: page < totalPages,
	};
}
