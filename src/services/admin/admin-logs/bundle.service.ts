import { archiveTimestamp, LOG_ARCHIVE_MAX_BYTES, toOwnedBytes } from "@/services/admin/filesystem/admin-files.utils";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { MIB } from "@/utils/bytes/bytes.utils";

import { getLogFileDownloadContent, listLogFiles } from "./files.service";
import { zipLogEntries } from "./log-bundle.runner";

/**
 * Every log file (current, rotated and the debug log) in one zip for support
 * requests. Admin-triggered and rate-limited. The bundle is capped and the
 * request signal is observed, so a client disconnect stops the reads and the
 * off-thread compression.
 */
export async function getLogBundle(
	signal?: AbortSignal,
	maxArchiveBytes: number = LOG_ARCHIVE_MAX_BYTES,
): Promise<{ data: Uint8Array<ArrayBuffer>; filename: string }> {
	const files = await listLogFiles();
	const entries: Record<string, Uint8Array> = {};
	const omitted: string[] = [];
	const truncated: string[] = [];
	let totalBytes = 0;

	for (const info of files) {
		throwIfAborted(signal);
		const remaining = maxArchiveBytes - totalBytes;
		if (remaining <= 0) {
			omitted.push(info.name);
			continue;
		}
		const { file } = await getLogFileDownloadContent(info.id);

		if (info.size > remaining) {
			const start = info.size - remaining;
			const bytes = new Uint8Array(await file.slice(start, start + remaining).bytes());
			if (bytes.byteLength > 0) {
				totalBytes += bytes.byteLength;
				entries[info.name] = bytes;
				truncated.push(`${info.name} (last ${bytes.byteLength} of ${info.size} bytes)`);
				continue;
			}
			omitted.push(info.name);
			continue;
		}

		const bytes = new Uint8Array(await file.arrayBuffer());
		totalBytes += bytes.byteLength;
		entries[info.name] = bytes;
	}

	const notes: string[] = [];
	if (truncated.length > 0) {
		notes.push(`The bundle reached its ${maxArchiveBytes / MIB} MB limit. Kept the newest tail of:\n${truncated.join("\n")}`);
	}
	if (omitted.length > 0) {
		notes.push(`Omitted files:\n${omitted.join("\n")}`);
	}
	if (notes.length > 0) {
		entries["omitted.txt"] = new TextEncoder().encode(`${notes.join("\n\n")}\n`);
	}

	const timestamp = archiveTimestamp(new Date());
	const data = toOwnedBytes(await zipLogEntries(entries, signal));

	return { data, filename: `reelvault-logs-${timestamp}.zip` };
}
