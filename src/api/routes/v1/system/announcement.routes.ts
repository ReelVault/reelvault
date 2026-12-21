import { AnnouncementSchema } from "@reelvault/sdk/common";
import { Elysia } from "elysia";

import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel } from "@/api/schemas/common/common.schema";
import { announcementService } from "@/services/admin/settings/announcement.service";
import { DomainError } from "@/utils/errors/domain.errors";

export const announcementRoutes = new Elysia({ prefix: "/announcement", tags: ["Announcement"] })
	.use(commonModel)
	.use(rateLimitMiddleware)
	.get(
		"",
		async () => {
			const announcement = await announcementService.getActive();
			if (!announcement) throw new DomainError("not_found", "No announcement is published", { code: "announcement.not_found" });

			return announcement;
		},
		{
			rateLimit: routeLimit("announcement", 120),
			response: { 404: "error.response", 429: "error.response", 200: AnnouncementSchema },
			detail: {
				security: [],
				operationId: "getAnnouncement",
				summary: "Read the active announcement",
				description:
					"Public, needs no session. Returns the banner every user sees, or `404` when none is published or the stored one is inactive. Administrators read and write the stored banner (including an inactive one) at `/admin/announcement`.",
			},
		},
	);
