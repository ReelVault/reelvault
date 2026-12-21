import { notificationCoalescer } from "@/services/notifications/coalescer/notification-coalescer.service";
import type { CoalesceItem } from "@/services/notifications/coalescer/notification-coalescer.types";
import { createLogger } from "@/utils/logging/logger.utils";

import { notificationsService } from "./notifications.service";

export interface LibraryChangeInput {
	libraryId: string;
	libraryTitle?: string | undefined;
	newFilePaths: readonly string[];
	changedMediaFileIds: readonly string[];
}

const logger = createLogger("LibraryChangeNotificationService");

/** Yields the scan diff lazily; the coalescer stops pulling once its per-key cap is reached. */
function* libraryChangeItems(input: LibraryChangeInput): Generator<CoalesceItem> {
	for (const filePath of input.newFilePaths) {
		yield { itemKey: `new:${filePath}`, label: filePath, group: "added" };
	}
	for (const id of input.changedMediaFileIds) {
		yield { itemKey: `changed:${id}`, label: `media:${id}`, group: "changed" };
	}
}

/**
 * Ops notification for one library scan. The whole disk diff is reported through
 * the coalescer: one digest for a bulk scan, one plain notification when a single
 * title changed, and nothing when the same scan result repeats inside the window.
 */
async function notifyChanges(input: LibraryChangeInput): Promise<void> {
	if (input.newFilePaths.length === 0 && input.changedMediaFileIds.length === 0) return;

	const outcome = notificationCoalescer.coalesce(`library_added:${input.libraryId}`, libraryChangeItems(input));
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
		logger.info("Notified administrators about library changes", {
			libraryId: input.libraryId,
			status: outcome.status,
			recipients,
		});
	} catch (error) {
		// The write failed, so the items were never reported: forget them, or the
		// coalescer suppresses the same scan result for the rest of the window.
		notificationCoalescer.forgetOutcome(`library_added:${input.libraryId}`, outcome);
		logger.warn("Could not notify administrators about library changes", { libraryId: input.libraryId, error });
	}
}

export const libraryChangeNotificationService = { notifyChanges };
