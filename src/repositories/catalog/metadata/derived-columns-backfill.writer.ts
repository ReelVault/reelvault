import { SERVER_VERSION } from "@/config/version.constants";
import { systemSettingsRepository } from "@/repositories/admin/system-settings.repository";
import { backfillDefaultVideoHeight } from "@/repositories/media/media-files/default-video-height.writer";

import { backfillCastOrder } from "./cast-order.writer";
import { backfillFolderPath } from "./folder-path.writer";
import { backfillLatestMediaCreatedAt } from "./media-presence.writer";
import { backfillHasPoster } from "./poster-presence.writer";
import { backfillRatingValue } from "./rating-value.writer";
import { backfillRuntimeSeconds } from "./runtime-seconds.writer";
import { backfillSortTitleKey, backfillTitleKey } from "./sort-key.writer";

/**
 * Internal `system_settings` key (not a defined, admin-facing setting) holding
 * the server version whose boot backfills completed. The settings service
 * ignores keys it does not define, so the marker never surfaces in the UI.
 */
const DERIVED_COLUMNS_BACKFILLED_KEY = "system.derivedColumnsBackfilledAtVersion";

/** The boot backfills, in their established order. */
const DERIVED_COLUMN_BACKFILLS: ReadonlyArray<() => Promise<void>> = [
	backfillLatestMediaCreatedAt,
	backfillRuntimeSeconds,
	backfillFolderPath,
	backfillCastOrder,
	backfillHasPoster,
	backfillRatingValue,
	backfillTitleKey,
	backfillSortTitleKey,
	backfillDefaultVideoHeight,
];

/**
 * Fills the denormalized metadata columns for databases that predate them.
 * Each backfill probes for drift with a full metadata scan, so a boot whose
 * marker already names the running server version skips the probes entirely;
 * the marker is rewritten only after every backfill succeeded, so an
 * interrupted or failed boot probes again on the next start.
 */
export async function backfillDerivedColumns(backfills: ReadonlyArray<() => Promise<void>> = DERIVED_COLUMN_BACKFILLS): Promise<void> {
	const marker = await systemSettingsRepository.findByKey(DERIVED_COLUMNS_BACKFILLED_KEY);
	if (marker?.value === SERVER_VERSION) return;

	for (const backfill of backfills) await backfill();

	await systemSettingsRepository.setMany([{ key: DERIVED_COLUMNS_BACKFILLED_KEY, value: SERVER_VERSION }]);
}
