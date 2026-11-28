import { expect, test } from "bun:test";
import { HydratedWatchlistItemSchema } from "@reelvault/sdk/common";
import { Value } from "@sinclair/typebox/value";
import { watchlistResponseSchema } from "./watchlist.schema";

interface CleanedPage {
	data: Array<Record<string, unknown>>;
}

const PAGE_FIELDS = { page: 1, limit: 20, total: 1, totalPages: 1, hasMore: false } as const;

test("hydrated items keep their metadata card through response normalization", () => {
	const item = Value.Create(HydratedWatchlistItemSchema);
	const page = {
		...PAGE_FIELDS,
		data: [{ ...item, id: "watch-1", metadata: { ...item.metadata, id: "metadata-card-1" } }],
	};

	const cleaned = Value.Clean(watchlistResponseSchema, page) as CleanedPage;

	expect(cleaned.data[0]).toMatchObject({ id: "watch-1", metadata: { id: "metadata-card-1" } });
});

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
