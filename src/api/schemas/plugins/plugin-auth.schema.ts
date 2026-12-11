import { t } from "elysia";

/** Public flow descriptor — plugin config, credentials and mapping keys never reach this DTO. */
export const PluginAuthMethodSchema = t.Object({
	id: t.String(),
	displayName: t.String(),
	type: t.Union([t.Literal("password"), t.Literal("redirect"), t.Literal("device")]),
});

/**
 * Public provider descriptor. `methods` is additive to the original
 * id/display-name shape so existing discovery consumers keep working.
 */
export const PluginAuthProviderSchema = t.Object({
	id: t.String(),
	displayName: t.String(),
	methods: t.Optional(t.Array(PluginAuthMethodSchema)),
});

export const PluginAuthProvidersResponseSchema = t.Array(PluginAuthProviderSchema);

export const PluginLoginBodySchema = t.Object({
	username: t.String({ minLength: 1, maxLength: 255 }),
	password: t.String({ minLength: 1, maxLength: 1024 }),
});

export const PluginAuthBeginBodySchema = t.Object({
	methodId: t.String({ minLength: 1, maxLength: 64 }),
	redirectUri: t.Optional(t.String({ maxLength: 2048 })),
});

export const PluginAuthRedirectChallengeSchema = t.Object({
	type: t.Literal("redirect"),
	url: t.String(),
	state: t.String(),
	expiresIn: t.Optional(t.Number()),
});

export const PluginAuthDeviceChallengeSchema = t.Object({
	type: t.Literal("device"),
	deviceCode: t.String(),
	verificationUrl: t.String(),
	expiresIn: t.Number(),
	userCode: t.Optional(t.String()),
	interval: t.Optional(t.Number()),
});

export const PluginAuthBeginResponseSchema = t.Union([PluginAuthRedirectChallengeSchema, PluginAuthDeviceChallengeSchema]);

export const PluginAuthCompleteBodySchema = t.Object({
	methodId: t.String({ minLength: 1, maxLength: 64 }),
	/** Echoed by the external provider; validated against the single-use host state. */
	state: t.Optional(t.String({ maxLength: 512 })),
	/** Optional echo of the host-built redirect target from begin; validated against the stored flow. */
	redirectUri: t.Optional(t.String({ maxLength: 2048 })),
	code: t.Optional(t.String({ maxLength: 4096 })),
	deviceCode: t.Optional(t.String({ maxLength: 512 })),
	params: t.Optional(t.Record(t.String(), t.String())),
});
