import { CreatePlaybackSessionSchema } from "@reelvault/sdk/common";
import { t } from "elysia";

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

/** The extra audio filters present on the running transcode, and why they were applied. */
export const AudioFilterReasonSchema = t.Union([
	t.Literal("none"),
	t.Literal("center_weighted_downmix"),
	t.Literal("loudnorm"),
	t.Literal("center_weighted_downmix+loudnorm"),
]);
