import { CreatePlaybackSessionSchema } from "@reelvault/sdk/common";
import { t } from "elysia";
import { SessionQueueResponseSchema } from "./episode-navigation.schema";
import { SessionSegmentModesSchema } from "./segment-decision.schema";

/**
 * Additive per-device SDR hint. `hdrTransfers` already carries HDR support —
 * empty means the device has no HDR render path — but a capable device also
 * needs a way to ask for SDR on this session only.
 */
export const CreatePlaybackSessionWithHdrSchema = t.Object({
	...CreatePlaybackSessionSchema.properties,
	forceSdr: t.Optional(t.Boolean()),
});

/** Reported on the created session so the player can label an SDR rendition. */
export const HdrStatusSchema = t.Union([t.Literal("toneMapped"), t.Literal("direct"), t.Literal("unsupportedDevice")]);

export const SessionHdrStatusSchema = t.Object({ hdrStatus: HdrStatusSchema });

/**
 * In-session switch: only the fields the player can change mid-viewing.
 * `subtitleId: null` turns subtitles off; a missing field keeps the current value.
 */
export const SwitchPlaybackSessionBodySchema = t.Object({
	qualityProfile: t.Optional(t.Union([t.Literal("lan"), t.Literal("wan")])),
	maxBitrateKbps: t.Optional(t.Integer({ minimum: 1 })),
	audioStreamIndex: t.Optional(t.Integer({ minimum: 0 })),
	subtitleId: t.Optional(t.Nullable(t.String({ minLength: 1 }))),
});

/** Optional idempotency key; without one the request body itself is the key. */
export const SwitchPlaybackSessionHeadersSchema = t.Object({
	"idempotency-key": t.Optional(t.String({ minLength: 1 })),
});

/** The replacement session plus the URL and position the player needs to reload HLS. */
export const SwitchPlaybackSessionResponseSchema = t.Composite([
	SessionQueueResponseSchema,
	SessionSegmentModesSchema,
	SessionHdrStatusSchema,
	t.Object({
		playlistUrl: t.String(),
		positionSeconds: t.Number({ minimum: 0 }),
		replacedSessionId: t.String(),
	}),
]);

/** The extra audio filters present on the running transcode, and why they were applied. */
export const AudioFilterReasonSchema = t.Union([
	t.Literal("none"),
	t.Literal("center_weighted_downmix"),
	t.Literal("loudnorm"),
	t.Literal("center_weighted_downmix+loudnorm"),
]);
