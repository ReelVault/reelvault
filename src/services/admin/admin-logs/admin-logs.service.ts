import { getLogBundle } from "./bundle.service";
import { deleteLogFile, getLogFileDownloadContent, listLogFiles } from "./files.service";
import { compressOldLogArchives, purgeOldLogs } from "./purge.service";
import { getLogs } from "./query.service";

/** The admin log viewer: the log files, their filtered tail, downloads, the support bundle and the retention purge. */
export const adminLogsService = {
	listLogFiles,
	/** Returns a streaming file handle for log downloads instead of buffering the file in memory. */
	getLogFileDownloadContent,
	deleteLogFile,
	compressOldLogArchives,
	purgeOldLogs,
	getLogs,
	getLogBundle,
};
