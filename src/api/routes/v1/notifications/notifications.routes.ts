import {
	NotificationSchema,
	NotificationTypesResponseSchema,
	NotificationUnreadCountSchema,
	PageResponseSchema,
	PushDeviceListResponseSchema,
	PushDeviceRegistrationSchema,
	RegisterPushDeviceRequestSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { cached } from "@/api/middleware/cache/response-cache.middleware";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, PaginationSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { IdParams } from "@/api/schemas/common/route-params.schema";
import { notificationsService } from "@/services/notifications/core/notifications.service";
import { pushDevicesService } from "@/services/notifications/push/push-devices.service";

const deletedCountResponse = t.Object({ deleted: t.Integer({ minimum: 0 }) });

export const notificationsRoutes = new Elysia({ prefix: "/me/notifications", tags: ["Notifications"] })
	.use(commonModel)
	.use(authMiddleware)
	.model({
		"notifications.bulk-update.body": t.Object({
			ids: t.Optional(t.Array(t.String(), { maxItems: 500 })),
			all: t.Optional(t.Boolean()),
			type: t.Optional(t.String({ maxLength: 64 })),
			patch: t.Object({ read: t.Boolean() }),
		}),
	})
	.guard({ auth: true })
	.get(
		"/",
		async ({ query, user, profile }) =>
			await notificationsService.getPage({ ...query, unreadOnly: query.read === false }, user?.id, profile?.id),
		{
			query: t.Composite([
				PaginationSchema,
				t.Object({
					read: t.Optional(t.BooleanString()),
					type: t.Optional(t.String({ maxLength: 64 })),
				}),
			]),
			response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: PageResponseSchema(NotificationSchema) },
			detail: {
				operationId: "listMeNotifications",
				summary: "List notifications",
				description:
					"One page of the caller's notifications, newest first. `read=false` lists only unread ones, and `total` of that page is the unread count. `type` filters by notification type.",
			},
		},
	)
	.get("/unread-count", async ({ user, profile }) => await notificationsService.getUnreadCount(user?.id, profile?.id), {
		response: { ...ROUTE_ERRORS.AUTH, 200: NotificationUnreadCountSchema },
		detail: {
			operationId: "getUnreadNotificationCount",
			summary: "Count unread notifications",
			description:
				"The caller's unread notification count, scoped to the active profile like the notification list. One cached count instead of paging the list.",
		},
	})
	.get("/types", async ({ user, profile }) => await notificationsService.getTypes(user?.id, profile?.id), {
		...cached({ maxAge: 10, private: true }),
		response: { ...ROUTE_ERRORS.AUTH, 200: NotificationTypesResponseSchema },
		detail: {
			operationId: "listMeNotificationTypes",
			summary: "List notification types",
			description:
				"The distinct types of the caller's notifications, sorted, scoped to the caller like the notification list. One read instead of paging the list to collect the types.",
		},
	})
	.post(
		"/bulk-update",
		async ({ body, user, profile }) =>
			await notificationsService.updateStatus(
				{ ids: body.ids, all: body.all, type: body.type, read: body.patch.read },
				user?.id,
				profile?.id,
			),
		{
			rateLimit: routeLimit("notifications-status-update", 60),
			body: "notifications.bulk-update.body",
			response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: "success.response" },
			detail: {
				operationId: "bulkUpdateMeNotifications",
				summary: "Update several notifications",
				description:
					"Sets `patch.read` on the notifications named in `ids`, or on every notification (`all`), optionally only those of one `type`.",
			},
		},
	)
	.patch(
		"/:id",
		async ({ params, body, user, profile, set }) => {
			await notificationsService.markRead(params.id, user?.id, profile?.id, body?.read ?? true);
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("notification-update", 120),
			params: IdParams,
			body: t.Optional(t.Object({ read: t.Optional(t.Boolean()) })),
			response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 403: "error.response", 204: t.Null() },
			detail: {
				operationId: "updateMeNotification",
				summary: "Set a notification's read state (defaults to read)",
				description: "Set a notification's read state (defaults to read).",
			},
		},
	)
	.delete("/:id", async ({ params, user, profile }) => await notificationsService.deleteNotifications([params.id], user?.id, profile?.id), {
		rateLimit: routeLimit("notification-delete", 120),
		params: IdParams,
		response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: deletedCountResponse },
		detail: {
			operationId: "deleteMeNotification",
			summary: "Remove one notification from the caller's list",
			description: "Remove one notification from the caller's list.",
		},
	})
	.post(
		"/bulk-delete",
		async ({ body, user, profile }) => await notificationsService.deleteNotifications(body.ids, user?.id, profile?.id),
		{
			rateLimit: routeLimit("notifications-bulk-delete", 30),
			body: t.Object({ ids: t.Array(t.String({ minLength: 1, maxLength: 128 }), { minItems: 1, maxItems: 200 }) }),
			response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: deletedCountResponse },
			detail: {
				operationId: "bulkDeleteMeNotifications",
				summary: "Remove up to 200 notifications from the caller's list in one request",
				description: "Remove up to 200 notifications from the caller's list in one request.",
			},
		},
	);

/** The caller's push devices. */
export const pushDevicesRoutes = new Elysia({ prefix: "/me/push-devices", tags: ["Notifications"] })
	.use(commonModel)
	.use(authMiddleware)
	.guard({ auth: true })
	.post("/", async ({ body, user, session: authSession }) => await pushDevicesService.register(user?.id, body, authSession?.id), {
		rateLimit: routeLimit("notification-device-register", 10),
		body: RegisterPushDeviceRequestSchema,
		response: {
			...ROUTE_ERRORS.VALIDATED,
			403: "error.response",
			409: "error.response",
			200: PushDeviceRegistrationSchema,
		},
		detail: {
			operationId: "createMePushDevice",
			summary: "Register this phone's Expo push token for the caller",
			description:
				"Register this phone's Expo push token for the caller. A token the caller already registered updates that device; a token registered by another account is refused with a conflict. The device receives profile-scoped notifications for the given profile, or account-level ones when no profile is given.",
		},
	})
	.get("/", async ({ user }) => await pushDevicesService.list(user?.id), {
		response: { ...ROUTE_ERRORS.AUTH, 200: PushDeviceListResponseSchema },
		detail: {
			operationId: "listMePushDevices",
			summary: "List the caller's push devices",
			description: "The caller's registered push devices. Push tokens are never returned.",
		},
	})
	.delete(
		"/:id",
		async ({ params, user, set }) => {
			await pushDevicesService.unregister(user?.id, params.id);
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("notification-device-remove", 10),
			params: IdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "deleteMePushDevice",
				summary: "Remove one of the caller's push devices so it stops receiving pushes",
				description: "Remove one of the caller's push devices so it stops receiving pushes.",
			},
		},
	);
