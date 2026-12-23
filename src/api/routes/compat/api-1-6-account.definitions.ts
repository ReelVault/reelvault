import {
	backupCodesStatusReply,
	bodyField,
	deletedOneReply,
	enc,
	notificationsQuery,
	param,
	pinStatusReply,
	type Rewrite,
	successReply,
	verifyTotpTarget,
} from "./api-1-6.utils";

/** The 1.6 routes of the account: sessions, notifications, push devices, profiles and account security. */
export const ACCOUNT_REWRITES: readonly Rewrite[] = [
	// Sessions moved from /auth to /me.
	{ method: "GET", from: "/auth/sessions", to: (p) => ({ method: "GET", path: "/me/sessions", rawQuery: p.rawQuery }) },
	{
		method: "DELETE",
		from: "/auth/sessions/:sessionId",
		to: (p) => ({ method: "DELETE", path: `/me/sessions/${enc(param(p, "sessionId"))}` }),
		reply: successReply,
	},
	{
		method: "DELETE",
		from: "/auth/sessions",
		to: () => ({ method: "POST", path: "/me/sessions/revoke-others" }),
		reply: successReply,
	},
	// Notifications moved under /me; the inbox is one Page.
	{
		method: "GET",
		from: "/notifications/page",
		to: (p) => ({ method: "GET", path: "/me/notifications", query: notificationsQuery(p.query) }),
	},
	{
		method: "GET",
		from: "/notifications/unread-count",
		// The /me count route answers `{ count }` already in the 1.6 shape.
		to: () => ({ method: "GET", path: "/me/notifications/unread-count" }),
	},
	{
		method: "PATCH",
		from: "/notifications/:notificationId",
		to: (p) => ({ method: "PATCH", path: `/me/notifications/${enc(param(p, "notificationId"))}`, body: { read: true } }),
		reply: successReply,
	},
	{
		method: "PATCH",
		from: "/notifications",
		to: (p) => ({
			method: "POST",
			path: "/me/notifications/bulk-update",
			body: { all: true, type: bodyField(p.body, "type"), patch: { read: true } },
		}),
		reply: successReply,
	},
	{
		method: "DELETE",
		from: "/notifications/:notificationId",
		to: (p) => ({ method: "DELETE", path: `/me/notifications/${enc(param(p, "notificationId"))}` }),
		reply: deletedOneReply,
	},
	{
		method: "POST",
		from: "/notifications/delete",
		to: () => ({ method: "POST", path: "/me/notifications/bulk-delete", passthrough: true }),
	},
	// Push devices are a /me collection.
	{ method: "POST", from: "/notifications/devices", to: () => ({ method: "POST", path: "/me/push-devices", passthrough: true }) },
	{
		method: "DELETE",
		from: "/notifications/devices/:deviceId",
		to: (p) => ({ method: "DELETE", path: `/me/push-devices/${enc(param(p, "deviceId"))}` }),
		reply: successReply,
	},
	// Profiles are caller-owned, so they live under /me.
	{
		method: "DELETE",
		from: "/profiles/:profileId",
		to: (p) => ({ method: "DELETE", path: `/me/profiles/${enc(param(p, "profileId"))}` }),
		reply: successReply,
	},
	{
		method: "POST",
		from: "/profiles",
		to: (p) => ({ method: "POST", path: "/me/profiles", rawQuery: p.rawQuery, passthrough: true }),
	},
	{
		method: "PATCH",
		from: "/profiles/:profileId",
		to: (p) => ({ method: "PATCH", path: `/me/profiles/${enc(param(p, "profileId"))}`, rawQuery: p.rawQuery, passthrough: true }),
	},
	{
		method: "GET",
		from: "/profiles/policies",
		to: () => ({ method: "GET", path: "/profile-policies" }),
	},
	{
		method: "GET",
		from: "/profiles/:profileId/pin",
		to: (p) => ({ method: "GET", path: `/me/profiles/${enc(param(p, "profileId"))}` }),
		reply: pinStatusReply,
	},
	{
		method: "POST",
		from: "/profiles/switch",
		to: () => ({ method: "PATCH", path: "/me/sessions/current", passthrough: true }),
	},
	{
		method: "GET",
		from: "/profiles/:profileId/preferences",
		to: (p) => ({ method: "GET", path: `/me/profiles/${enc(param(p, "profileId"))}/preferences` }),
	},
	{
		method: "PATCH",
		from: "/profiles/:profileId/preferences",
		to: (p) => ({ method: "PATCH", path: `/me/profiles/${enc(param(p, "profileId"))}/preferences`, passthrough: true }),
	},
	{
		method: "POST",
		from: "/profiles/:profileId/avatar",
		to: (p) => ({ method: "PUT", path: `/me/profiles/${enc(param(p, "profileId"))}/avatar`, raw: true }),
	},
	// Account security moved under /me; the password and two-factor answers keep their shapes.
	{ method: "POST", from: "/auth/change-password", to: () => ({ method: "PUT", path: "/me/password", passthrough: true }) },
	{ method: "POST", from: "/auth/two-factor/enable", to: () => ({ method: "POST", path: "/me/two-factor", passthrough: true }) },
	{ method: "POST", from: "/auth/two-factor/disable", to: () => ({ method: "POST", path: "/me/two-factor/disable", passthrough: true }) },
	{
		method: "POST",
		from: "/auth/two-factor/generate-backup-codes",
		to: () => ({ method: "POST", path: "/me/two-factor/backup-codes", passthrough: true }),
	},
	{ method: "POST", from: "/auth/two-factor/verify-totp", to: verifyTotpTarget },
	// Profile preference resets and copies.
	{
		method: "DELETE",
		from: "/profiles/:profileId/preferences",
		to: (p) => ({ method: "DELETE", path: `/me/profiles/${enc(param(p, "profileId"))}/preferences` }),
	},
	{
		method: "POST",
		from: "/profiles/:profileId/preferences/copy",
		to: (p) => ({ method: "POST", path: `/me/profiles/${enc(param(p, "profileId"))}/preferences/copy`, passthrough: true }),
	},
	// Account security.
	{
		method: "GET",
		from: "/auth/two-factor/backup-codes",
		to: () => ({ method: "GET", path: "/me/two-factor" }),
		reply: backupCodesStatusReply,
	},
	{
		method: "POST",
		from: "/auth/two-factor/verify-backup-code",
		to: (p) => ({ method: "POST", path: "/auth/two-factor/verify", body: { method: "backupCode", code: bodyField(p.body, "code") } }),
	},
];
