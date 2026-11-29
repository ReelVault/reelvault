import { t } from "elysia";

/** Public provider descriptor — plugin config, credentials and mapping keys never reach this DTO. */
export const PluginAuthProviderSchema = t.Object({
	id: t.String(),
	displayName: t.String(),
});

export const PluginAuthProvidersResponseSchema = t.Array(PluginAuthProviderSchema);

export const PluginLoginBodySchema = t.Object({
	username: t.String({ minLength: 1, maxLength: 255 }),
	password: t.String({ minLength: 1, maxLength: 1024 }),
});
