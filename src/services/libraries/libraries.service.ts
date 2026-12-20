import { createLibrary, deleteLibrary, getAllLibraries, getLibraryById, reorderLibraries, updateLibrary } from "./crud.service";
import { getLibraryHealth, getLibraryHealthForLibrary, getLibraryHealthPaths } from "./health.service";
import { getLibraryIcon, removeLibraryIcon, uploadLibraryIcon } from "./icon.service";
import { removeLibraryImage, uploadLibraryImage } from "./image.service";
import { cancelLibraryScans, getScanProgress, scanAllLibraries, scanLibrary, scanLibraryPath } from "./scans/scans.service";

/** The library use cases: the library records, their scans, and the health checks of their paths. */
export const librariesService = {
	getAll: getAllLibraries,
	getById: getLibraryById,
	create: createLibrary,
	update: updateLibrary,
	reorder: reorderLibraries,
	delete: deleteLibrary,
	uploadImage: uploadLibraryImage,
	removeImage: removeLibraryImage,
	uploadIcon: uploadLibraryIcon,
	removeIcon: removeLibraryIcon,
	getIcon: getLibraryIcon,
	scan: scanLibrary,
	scanAll: scanAllLibraries,
	cancelScans: cancelLibraryScans,
	scanPath: scanLibraryPath,
	getScanProgress,
	getHealth: getLibraryHealth,
	getHealthForLibrary: getLibraryHealthForLibrary,
	getHealthPaths: getLibraryHealthPaths,
};
