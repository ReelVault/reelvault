import { t } from "elysia";

/** Optional idempotency key; without one the request body itself is the key. */
export const SwitchPlaybackSessionHeadersSchema = t.Object({
	"idempotency-key": t.Optional(t.String({ minLength: 1 })),
});
