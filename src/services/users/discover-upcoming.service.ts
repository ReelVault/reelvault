import { DAY } from "@/config/server/server.constants";
import type { DiscoverCardRow } from "@/repositories/discover-card.reader";
import { findUpcoming } from "@/repositories/discover-upcoming.reader";
import { findCardContentRatings } from "@/repositories/metadata/kids-content.reader";
import { throwIfAborted } from "@/utils/cancellation.utils";
import { DomainError } from "@/utils/domain.errors";
import { formatDateOnly, parseDateRangeBound } from "@/utils/time.utils";
import { isRatingAllowedForKids } from "./kids-content.service";
import { resolveProfilePolicy } from "./profile-policy.service";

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

	const policy = await resolveProfilePolicy(profileId);
	if (policy.ceiling === "unrestricted" && policy.includeUnrated) {
		// Unrestricted profiles keep the original single paged read.
		return upcomingPage(findUpcoming({ ...candidates, page, limit }, signal), page, limit);
	}

	// A restricted policy must be applied to every candidate before slicing, or
	// the window total and the page offsets leak titles the profile cannot see.
	// The probe's own window count bounds the full read: there is no arbitrary
	// scan cap, and an empty range costs one query.
	const probe = findUpcoming({ ...candidates, page: 1, limit: 1 }, signal);
	throwIfAborted(signal);
	const all = probe.total <= 1 ? probe.items : findUpcoming({ ...candidates, page: 1, limit: probe.total }, signal).items;
	throwIfAborted(signal);

	// Cards do not carry a rating, so resolve them in one batched read. Episode
	// ids resolve to their parent show's rating in the reader.
	const ratings = await findCardContentRatings(all);
	const allowed = all.filter((card) => isRatingAllowedForKids(ratings.get(card.id), policy.ceiling, policy.includeUnrated));
	const offset = (page - 1) * limit;

	return upcomingPage({ items: allowed.slice(offset, offset + limit), total: allowed.length }, page, limit);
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
