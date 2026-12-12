import { expect, test } from "bun:test";
import { Value } from "@sinclair/typebox/value";
import { watchlistResponseSchema } from "./watchlist.schema";

interface CleanedPage {
	data: Array<Record<string, unknown>>;
}

const PAGE_FIELDS = { page: 1, limit: 20, total: 1, totalPages: 1, hasMore: false } as const;

test("projected items without hydration still validate", () => {
	const page = {
		...PAGE_FIELDS,
		data: [{ id: "watch-1", metadataId: "metadata-1", createdAt: "2026-01-01T00:00:00.000Z" }],
	};

	expect(Value.Check(watchlistResponseSchema, page)).toBe(true);

	const cleaned = Value.Clean(watchlistResponseSchema, page) as CleanedPage;
	expect(cleaned.data[0]?.metadata).toBeUndefined();
	expect(cleaned.data[0]?.id).toBe("watch-1");
});

test("a projected card on a hydrated item survives cleaning with the row intact", () => {
	const page = {
		...PAGE_FIELDS,
		data: [
			{
				id: "watch-1",
				profileId: "profile-1",
				metadataId: "metadata-1",
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
				metadata: { id: "metadata-1", title: "Title metadata-1" },
			},
		],
	};

	expect(Value.Check(watchlistResponseSchema, page)).toBe(true);

	const cleaned = Value.Clean(watchlistResponseSchema, page) as CleanedPage;
	expect(cleaned.data[0]?.metadata).toEqual({ id: "metadata-1", title: "Title metadata-1" });
	expect(cleaned.data[0]?.profileId).toBe("profile-1");
	expect(cleaned.data[0]?.metadataId).toBe("metadata-1");
	expect(cleaned.data[0]?.updatedAt).toBe("2026-01-01T00:00:00.000Z");
});
