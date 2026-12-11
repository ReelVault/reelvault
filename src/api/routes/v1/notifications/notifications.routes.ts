import {
	NotificationSchema,
	PaginatedResponseSchema,
	PushDeviceListResponseSchema,
	PushDeviceRegistrationSchema,
	RegisterPushDeviceRequestSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { cached } from "@/api/middleware/cache/response-cache.middleware";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { ClampedNumeric, commonModel, PaginationSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { IdParams } from "@/api/schemas/common/route-params.schema";
import { notificationsService } from "@/services/notifications/core/notifications.service";
import { pushDevicesService } from "@/services/notifications/push/push-devices.service";

const deletedCountResponse = t.Object({ deleted: t.Integer({ minimum: 0 }) });

export const notificationsRoutes = new Elysia({ prefix: "/notifications", tags: ["Notifications"] })
	.use(commonModel)
	.use(authMiddleware)
	.model({
		"notifications.unread-count.response": t.Object({ count: t.Integer({ minimum: 0 }) }),
		"notifications.update-status.body": t.Object({
			ids: t.Optional(t.Array(t.String(), { maxItems: 500 })),
			all: t.Optional(t.Boolean()),
			type: t.Optional(t.String({ maxLength: 64 })),
			read: t.Optional(t.Boolean()),
		}),
	})
	.guard({ auth: true })
	.get("/", async ({ query, user, profile }) => await notificationsService.getAll(user?.id, profile?.id, query.unreadOnly, query.limit), {
		query: t.Object({
			unreadOnly: t.Optional(t.BooleanString()),
			limit: t.Optional(ClampedNumeric(1, 200)),
		}),
		response: { ...ROUTE_ERRORS.AUTH, 200: t.Array(NotificationSchema) },
		...cached({ maxAge: 10, private: true }),
		detail: { description: "Retrieve notifications for authenticated account and profile. Optional limit trims the result." },
	})
	.get("/page", async ({ query, user, profile }) => await notificationsService.getPage(query, user?.id, profile?.id), {
		query: t.Composite([
			PaginationSchema,
			t.Object({
				unreadOnly: t.Optional(t.BooleanString()),
				type: t.Optional(t.String({ maxLength: 64 })),
			}),
		]),
		response: { ...ROUTE_ERRORS.AUTH, 200: PaginatedResponseSchema(NotificationSchema) },
		detail: { description: "Retrieve one page of notifications for the account and profile, filtered by read state and type." },
	})
	.get("/unread-count", async ({ user, profile }) => await notificationsService.getUnreadCount(user?.id, profile?.id), {
		response: { ...ROUTE_ERRORS.AUTH, 200: "notifications.unread-count.response" },
		detail: { description: "Count of unread notifications." },
	})
	.patch("/", async ({ body, user, profile }) => await notificationsService.updateStatus(body, user?.id, profile?.id), {
		rateLimit: routeLimit("notifications-status-update", 60),
		body: "notifications.update-status.body",
		response: { ...ROUTE_ERRORS.AUTH, 200: "success.response" },
		detail: { description: "Batch update notification read status." },
	})
	.patch(
		"/:id",
		async ({ params, body, user, profile }) => await notificationsService.markRead(params.id, user?.id, profile?.id, body?.read ?? true),
		{
			rateLimit: routeLimit("notification-update", 120),
			params: IdParams,
			body: t.Optional(t.Object({ read: t.Optional(t.Boolean()) })),
			response: { ...ROUTE_ERRORS.AUTH, 403: "error.response", 200: "success.response" },
			detail: { description: "Set a notification's read state (defaults to read)." },
		},
	)
	.delete("/:id", async ({ params, user, profile }) => await notificationsService.deleteNotifications([params.id], user?.id, profile?.id), {
		rateLimit: routeLimit("notification-delete", 120),
		params: IdParams,
		response: { ...ROUTE_ERRORS.AUTH, 200: deletedCountResponse },
		detail: { description: "Remove one notification from the caller's list." },
	})
	.post("/delete", async ({ body, user, profile }) => await notificationsService.deleteNotifications(body.ids, user?.id, profile?.id), {
		rateLimit: routeLimit("notifications-bulk-delete", 30),
		body: t.Object({ ids: t.Array(t.String({ minLength: 1, maxLength: 128 }), { minItems: 1, maxItems: 200 }) }),
		response: { ...ROUTE_ERRORS.AUTH, 200: deletedCountResponse },
		detail: { description: "Remove up to 200 notifications from the caller's list in one request." },
	})
	.post("/devices", async ({ body, user }) => await pushDevicesService.register(user?.id, body), {
		rateLimit: routeLimit("notification-device-register", 10),
		body: RegisterPushDeviceRequestSchema,
		response: {
			...ROUTE_ERRORS.VALIDATED,
			403: "error.response",
			409: "error.response",
			200: PushDeviceRegistrationSchema,
		},
		detail: {
			description:
				"Register this phone's Expo push token for the caller. A token already registered updates that device; a token registered by another account moves to the caller. The device receives profile-scoped notifications for the given profile, or account-level ones when no profile is given.",
		},
	})
	.get("/devices", async ({ user }) => await pushDevicesService.list(user?.id), {
		response: { ...ROUTE_ERRORS.AUTH, 200: PushDeviceListResponseSchema },
		detail: { description: "The caller's registered push devices. Push tokens are never returned." },
	})
	.delete("/devices/:id", async ({ params, user }) => await pushDevicesService.unregister(user?.id, params.id), {
		rateLimit: routeLimit("notification-device-remove", 10),
		params: IdParams,
		response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "success.response" },
		detail: { description: "Remove one of the caller's push devices so it stops receiving pushes." },
	});
