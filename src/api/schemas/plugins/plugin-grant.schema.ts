import { PLUGIN_CAPABILITIES } from "@reelvault/sdk/plugin";
import { t } from "elysia";

/** Date strings are ISO timestamps; a null revoke date means the grant is active. */
const isoDate = t.String({ format: "date-time" });

export const PluginGrantStoredSchema = t.Object({
	pluginId: t.String({ minLength: 1, maxLength: 128 }),
	capabilities: t.Array(t.String()),
	permissionsHash: t.String(),
	approvedAt: isoDate,
	approvedBy: t.String(),
	legacy: t.Boolean(),
	revokedAt: t.Union([isoDate, t.Null()]),
});

/** Consent view: what the manifest asks for, what is stored, and the hash of the current declarations. */
export const PluginGrantViewSchema = t.Object({
	pluginId: t.String({ minLength: 1, maxLength: 128 }),
	apiVersion: t.Union([t.Literal(1), t.Literal(2)]),
	capabilities: t.Array(t.String()),
	permissions: t.Array(
		t.Object({
			name: t.String(),
			reason: t.String(),
		}),
	),
	currentHash: t.String(),
	status: t.Union([t.Literal("granted"), t.Literal("legacy"), t.Literal("consent_required"), t.Literal("outdated"), t.Literal("revoked")]),
	grant: t.Union([PluginGrantStoredSchema, t.Null()]),
	actions: t.Object({
		approve: t.Object({ allowed: t.Boolean(), reason: t.Optional(t.String()) }),
		revoke: t.Object({ allowed: t.Boolean(), reason: t.Optional(t.String()) }),
	}),
});

/** The admin may approve every declared capability or a subset of them. */
export const ApprovePluginGrantBodySchema = t.Object({
	capabilities: t.Optional(t.Array(t.Union(PLUGIN_CAPABILITIES.map((name) => t.Literal(name))))),
});
