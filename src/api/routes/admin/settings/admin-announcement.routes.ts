import { AdminCreateAnnouncementSchema, AnnouncementSchema } from "@reelvault/sdk/common";
import { t } from "elysia";

import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { announcementService } from "@/services/admin/settings/announcement.service";

// Level and link are checked by the service so an invalid one gets a stable code;
// every other field keeps the SDK create schema's bounds.
const CreateAnnouncementBodySchema = t.Object(
	{ ...AdminCreateAnnouncementSchema.properties, level: t.String(), link: t.Optional(t.Nullable(t.String())) },
	{ additionalProperties: false },
);
const UpdateAnnouncementBodySchema = t.Partial(CreateAnnouncementBodySchema);

// adminShell's adminOnly guard is the settings.manage check: the admin role owns
// that permission, and every other role is refused before the handler runs.
export const adminAnnouncementRoutes = adminShell()
	.model({
		"admin.announcement": t.Nullable(AnnouncementSchema),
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
				operationId: "getAdminAnnouncement",
				summary: "Retrieve the single announcement banner, including when it is inactive",
				description: "Retrieve the single announcement banner, including when it is inactive.",
			},
		},
	)
	.put("/announcement", async ({ body, actor }) => await announcementService.save(body, actor), {
		rateLimit: routeLimit("admin-announcement-update", 30),
		body: "admin.updateAnnouncement",
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: AnnouncementSchema },
		detail: {
			operationId: "putAdminAnnouncement",
			summary: "Create or update the announcement banner",
			description:
				"Create the announcement banner when none exists and patch it when one does: a null link clears it and an omitted field keeps its value. The server validates level and link and assigns its id and updatedAt.",
		},
	})
	.delete(
		"/announcement",
		async ({ actor, set }) => {
			await announcementService.remove(actor);

			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("admin-announcement-delete", 30),
			response: { ...ROUTE_ERRORS.ADMIN, 204: t.Null() },
			detail: {
				operationId: "deleteAdminAnnouncement",
				summary: "Remove the announcement banner; bootstrap then reports no announcement",
				description: "Remove the announcement banner; bootstrap then reports no announcement.",
			},
		},
	);
