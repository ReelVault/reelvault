import { reassign } from "./maintenance/reassign.service";
import { refresh, refreshAll, refreshMany, update } from "./maintenance/refresh.service";
import { relocate, remove as removeForPlugin } from "./maintenance/relocate.service";
import { deleteMany, deleteOne } from "./maintenance/remove.service";
import { deleteMarkers, exportMarkers, importMarkers, setMarkers } from "./markers.service";
import {
	getAll,
	getArtifact,
	getById,
	getFirstPageByMetadataId,
	getMediaFileActionCounts,
	getMediaFileActionCountsByMetadataIds,
	getPlaybackContext,
	listAllMarkers,
	listArtifacts,
	listArtifactsByMediaFileIds,
	listChapters,
	listChaptersByMediaFileIds,
	listMarkers,
} from "./queries.reader";
import { scan } from "./scan.service";

/**
 * The media file use cases, grouped by concern in this folder: reads, markers,
 * maintenance (refresh, reassign, remove) and the health scan.
 */
export const mediaService = {
	getAll,
	getFirstPageByMetadataId,
	getById,
	getMediaFileActionCounts,
	getMediaFileActionCountsByMetadataIds,
	getPlaybackContext,
	listArtifacts,
	listArtifactsByMediaFileIds,
	getArtifact,
	listMarkers,
	listChapters,
	listChaptersByMediaFileIds,
	listAllMarkers,
	exportMarkers,
	importMarkers,
	setMarkers,
	deleteMarkers,
	update,
	refresh,
	refreshMany,
	refreshAll,
	scan,
	reassign,
	deleteMany,
	delete: deleteOne,
	/** Host-authorized move/rename and plugin delete, with library confinement. */
	relocate,
	removeForPlugin,
};
