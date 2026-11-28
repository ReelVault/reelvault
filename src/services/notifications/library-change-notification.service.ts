import { createLogger } from "@/utils/logger.utils";
import { notificationCoalescer } from "./notification-coalescer.service";
import type { CoalesceItem } from "./notification-coalescer.types";
import { notificationsService } from "./notifications.service";

export interface LibraryChangeInput {
	libraryId: string;
	libraryTitle?: string | undefined;
	newFilePaths: readonly string[];
	changedMediaFileIds: readonly string[];
}

/**
 * Ops notification for one library scan. The whole disk diff is reported through
 * the coalescer: one digest for a bulk scan, one plain notification when a single
 * title changed, and nothing when the same scan result repeats inside the window.
 */
class LibraryChangeNotificationService {
	readonly logger = createLogger("LibraryChangeNotificationService");

	async notifyChanges(input: LibraryChangeInput): Promise<void> {
		const items: CoalesceItem[] = [
			...input.newFilePaths.map((filePath) => ({ itemKey: `new:${filePath}`, label: filePath, group: "added" })),
			...input.changedMediaFileIds.map((id) => ({ itemKey: `changed:${id}`, label: `media:${id}`, group: "changed" })),
		];
		if (items.length === 0) return;

		const outcome = notificationCoalescer.coalesce(`library_added:${input.libraryId}`, items);
		if (outcome.status === "suppressed") return;

		const notification =
			outcome.status === "single"
				? {
						type: "library_added",
						title: "notification.library_added",
						data: {
							code: "notification.library_added",
							libraryId: input.libraryId,
							libraryTitle: input.libraryTitle ?? null,
							change: outcome.item.group ?? "added",
							title: outcome.item.label,
						},
					}
				: {
						type: "library_added_digest",
						title: "notification.library_added_digest",
						data: {
							code: "notification.library_added_digest",
							libraryId: input.libraryId,
							libraryTitle: input.libraryTitle ?? null,
							count: outcome.count,
							counts: outcome.counts,
							sample: outcome.sample,
						},
					};

		try {
			const recipients = await notificationsService.createForAdministrators(
				{ ...notification, link: "/admin/libraries" },
				{ skipOwnershipCheck: true },
			);
			this.logger.info("Notified administrators about library changes", {
				libraryId: input.libraryId,
				status: outcome.status,
				recipients,
			});
		} catch (error) {
			this.logger.warn("Could not notify administrators about library changes", { libraryId: input.libraryId, error });
		}
	}
}

export const libraryChangeNotificationService = new LibraryChangeNotificationService();
