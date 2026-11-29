import { t } from "elysia";

/** Server-local response schema: the SDK's playback contracts are unchanged. */
export const MediaChapterSchema = t.Object({
	id: t.String(),
	title: t.Nullable(t.String()),
	startSeconds: t.Number({ minimum: 0 }),
	endSeconds: t.Number({ minimum: 0 }),
	index: t.Integer({ minimum: 0 }),
});

/** The field is absent when a file has no chapters, so clients can treat empty as "no chapter list". */
export const MediaChaptersResponseSchema = t.Object({
	chapters: t.Optional(t.Array(MediaChapterSchema, { maxItems: 500 })),
});
