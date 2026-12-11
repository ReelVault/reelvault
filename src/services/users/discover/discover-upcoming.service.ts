import { DAY } from "@/config/server/server.constants";
import type { DiscoverCardRow } from "@/repositories/users/discover/discover-card.reader";
import { findUpcoming } from "@/repositories/users/discover/discover-upcoming.reader";
import { contentRatingPolicyForProfile } from "@/services/users/ratings/content-rating.service";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { formatDateOnly, parseDateRangeBound } from "@/utils/time/time.utils";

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
	const candidates = { from, to, libraryId: query.libraryId, type: query.type };

	// A restricted policy filters both union branches in SQL, so the window
	// total and the requested page are computed after the ceiling.
	const contentRatingPolicy = await contentRatingPolicyForProfile(profileId);
	const result = findUpcoming(
		{
			...candidates,
			page,
			limit,
			...(contentRatingPolicy ? { contentRatingPolicy } : {}),
		},
		signal,
	);

	return upcomingPage(result, page, limit);
}

function upcomingPage(result: { items: DiscoverCardRow[]; total: number }, page: number, limit: number) {
	const totalPages = Math.ceil(result.total / limit);

	return {
		data: result.items,
		page,
		limit,
		total: result.total,
		totalPages,
		hasMore: page < totalPages,
	};
}
