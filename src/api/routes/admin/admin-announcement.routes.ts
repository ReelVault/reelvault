import { AdminCreateAnnouncementSchema, AnnouncementSchema, SuccessResponseSchema } from "@reelvault/sdk/common";
import { t } from "elysia";
import { routeLimit } from "@/api/middleware/rate-limit.middleware";
import { ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { actorContext } from "@/api/utils/audit-context.utils";
import { announcementService } from "@/services/admin/announcement.service";
import { adminShell } from "./admin-shell.routes";

// Level and link are checked by the service so an invalid one gets a stable code;
// every other field keeps the SDK create schema's bounds.
const CreateAnnouncementBodySchema = t.Object(
	{ ...AdminCreateAnnouncementSchema.properties, level: t.String(), link: t.Optional(t.Nullable(t.String())) },
	{ additionalProperties: false },
);
const UpdateAnnouncementBodySchema = t.Partial(CreateAnnouncementBodySchema);

// adminShell's adminOnly guard is the settings.manage check: the admin role owns
// that permission, and every other role is refused before the handler runs.
export const adminAnnouncementRoutes = adminShell({ tags: ["Admin"] })
	.model({
		"admin.announcement": t.Nullable(AnnouncementSchema),
		"admin.createAnnouncement": CreateAnnouncementBodySchema,
		"admin.updateAnnouncement": UpdateAnnouncementBodySchema,
	})
	.get(
		"/announcement",
		async () => {
			const announcement = await announcementService.get();
			// Elysia serializes a top-level null as an empty body; send JSON null explicitly.
			return Response.json(announcement);
		},
		{
			rateLimit: routeLimit("admin-announcement-get", 60),
			response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.announcement" },
			detail: {
				description: "Retrieve the single announcement banner, including when it is inactive.",
			},
		},
	)
	.post("/announcement", async ({ body, user, request }) => await announcementService.save(body, actorContext({ user, request })), {
		rateLimit: routeLimit("admin-announcement-create", 30),
		body: "admin.createAnnouncement",
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: AnnouncementSchema },
		detail: {
			description: "Create or replace the announcement banner. The server assigns its id and updatedAt.",
		},
	})
	.put("/announcement", async ({ body, user, request }) => await announcementService.save(body, actorContext({ user, request })), {
		rateLimit: routeLimit("admin-announcement-update", 30),
		body: "admin.updateAnnouncement",
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: AnnouncementSchema },
		detail: {
			description: "Patch the announcement banner: a null link clears it and an omitted field keeps its value.",
		},
	})
	.delete(
		"/announcement",
		async ({ user, request }) => {
			await announcementService.remove(actorContext({ user, request }));

			return { success: true };
		},
		{
			rateLimit: routeLimit("admin-announcement-delete", 30),
			response: { ...ROUTE_ERRORS.ADMIN, 200: SuccessResponseSchema },
			detail: {
				description: "Remove the announcement banner; bootstrap then reports no announcement.",
			},
		},
	);
