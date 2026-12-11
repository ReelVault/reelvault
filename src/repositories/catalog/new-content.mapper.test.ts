import { expect, test } from "bun:test";
import { newContentBadge, withNewContentFields } from "./new-content.mapper";

const NOW = Date.parse("2026-06-01T00:00:00.000Z");
const DAY = 86_400_000;

function row(createdAt: string, latestMediaCreatedAt: string | null, type = "tv_show") {
	return {
		type,
		createdAt: new Date(createdAt),
		latestMediaCreatedAt: latestMediaCreatedAt ? new Date(latestMediaCreatedAt) : null,
	};
}

test("a title without media gets no badge and a null media timestamp", () => {
	const result = withNewContentFields({ id: "m-1" }, row("2026-01-01T00:00:00.000Z", null), 14, NOW);

	expect(result).toEqual({ id: "m-1", latestMediaCreatedAt: null, newContent: null });
});

test("a zero-day window suppresses badges even for media added now", () => {
	const result = newContentBadge(row("2026-01-01T00:00:00.000Z", "2026-05-31T23:00:00.000Z"), 0, NOW);

	expect(result).toBeNull();
});

test("new media on a movie that existed long before stays a title badge", () => {
	const result = newContentBadge(row("2025-11-02T00:00:00.000Z", "2026-05-30T00:00:00.000Z", "movie"), 14, NOW);

	expect(result).toBe("title");
});

test("a series added long ago with a new episode gets the episodes badge", () => {
	const result = newContentBadge(row("2024-03-10T00:00:00.000Z", "2026-05-31T00:00:00.000Z"), 14, NOW);

	expect(result).toBe("episodes");
});

test("a title whose first media arrived with it gets the title badge", () => {
	const result = newContentBadge(row("2026-05-31T12:00:00.000Z", "2026-05-31T12:00:30.000Z"), 14, NOW);

	expect(result).toBe("title");
});

test("the createdAt tolerance decides between a first scan and an update", () => {
	const within = newContentBadge(row("2026-05-31T12:00:00.000Z", "2026-05-31T12:01:00.000Z"), 14, NOW);
	const beyond = newContentBadge(row("2026-05-31T12:00:00.000Z", "2026-05-31T12:01:01.000Z"), 14, NOW);

	expect(within).toBe("title");
	expect(beyond).toBe("episodes");
});

test("media added exactly at the window boundary gets no badge", () => {
	const result = newContentBadge(row("2026-01-01T00:00:00.000Z", new Date(NOW - 14 * DAY).toISOString()), 14, NOW);

	expect(result).toBeNull();
});

test("media one millisecond inside the window keeps its badge", () => {
	const result = newContentBadge(row("2026-01-01T00:00:00.000Z", new Date(NOW - 14 * DAY + 1).toISOString()), 14, NOW);

	expect(result).toBe("episodes");
});

test("the mapper decorates a page from one row at a time with ISO timestamps", () => {
	const rows = [
		{ id: "movie-1", ...row("2026-01-01T00:00:00.000Z", "2026-05-31T00:00:00.000Z", "movie") },
		{ id: "show-1", ...row("2026-05-31T12:00:00.000Z", "2026-05-31T12:00:00.000Z") },
	];
	const result = rows.map((item) => withNewContentFields({ id: item.id }, item, 14, NOW));

	expect(result).toEqual([
		{ id: "movie-1", latestMediaCreatedAt: "2026-05-31T00:00:00.000Z", newContent: "title" },
		{ id: "show-1", latestMediaCreatedAt: "2026-05-31T12:00:00.000Z", newContent: "title" },
	]);
});
