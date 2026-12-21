import { zipLogEntries } from "@/services/admin/admin-logs/log-bundle.runner";
import { archiveTimestamp, toOwnedBytes } from "@/services/admin/filesystem/admin-files.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

import {
	DIAGNOSTICS_BUNDLE_VERSION,
	DIAGNOSTICS_ERROR_ENTRIES,
	DIAGNOSTICS_FILENAME_PREFIX,
	DIAGNOSTICS_LOG_LINES,
	DIAGNOSTICS_MAX_LINE_CHARS,
	DIAGNOSTICS_MAX_UNCOMPRESSED_BYTES,
	DIAGNOSTICS_MAX_VALUE_CHARS,
	DIAGNOSTICS_MAX_ZIP_BYTES,
} from "./diagnostics.constants";
import type { DiagnosticsBundle, DiagnosticsInput, DiagnosticsManifest } from "./diagnostics.types";
import { redactText, redactValue } from "./redaction.utils";

interface BundleFile {
	name: string;
	bytes: Uint8Array;
}

function encode(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

function truncate(text: string, maxChars: number): string {
	return text.length <= maxChars ? text : `${text.slice(0, maxChars)} [truncated]`;
}

function projectErrors(entries: readonly unknown[]): Array<Record<string, unknown>> {
	return entries.slice(0, DIAGNOSTICS_ERROR_ENTRIES).map((entry) => {
		if (!isRecord(entry)) return { message: truncate(redactText(String(entry)), DIAGNOSTICS_MAX_VALUE_CHARS) };

		return {
			timestamp: typeof entry.timestamp === "string" ? entry.timestamp : null,
			level: typeof entry.levelName === "string" ? entry.levelName : null,
			module: typeof entry.module === "string" ? entry.module : null,
			message: typeof entry.msg === "string" ? truncate(entry.msg, DIAGNOSTICS_MAX_VALUE_CHARS) : null,
		};
	});
}

function readmeText(input: DiagnosticsInput, logLines: number, errors: number): string {
	return [
		"ReelVault diagnostic bundle",
		`Generated: ${input.generatedAt}`,
		`Bundle version: ${DIAGNOSTICS_BUNDLE_VERSION}`,
		"",
		"Contents:",
		"- manifest.json: entry sizes and counts",
		"- system.json: version, runtime, redacted environment, hardware and resource snapshot",
		"- ffmpeg.json: FFmpeg capabilities and hardware acceleration",
		"- activity.json: active stream and worker job counts",
		"- storage-health.json: degraded storage roots and blocked file counts",
		`- logs/server-tail.log: last ${logLines} lines of the active server log`,
		`- logs/recent-errors.json: last ${errors} warn/error/fatal log entries`,
		"",
		"Redaction: tokens, secrets, cookies, credentials and user home paths are replaced",
		"with placeholders. The database, media files and full log files are not included.",
		"",
	].join("\n");
}

function buildManifest(input: DiagnosticsInput, files: BundleFile[], logLines: number, errors: number): DiagnosticsManifest {
	return {
		bundleVersion: DIAGNOSTICS_BUNDLE_VERSION,
		generatedAt: input.generatedAt,
		redaction: "secrets, tokens, cookies, credentials and user home paths are redacted",
		counts: {
			entries: files.length + 2,
			logLines,
			errorEntries: errors,
			uncompressedBytes: files.reduce((total, file) => total + file.bytes.byteLength, 0),
		},
		files: files.map((file) => ({ name: file.name, bytes: file.bytes.byteLength })),
	};
}

/** Serializes and zips the gathered data into a bounded, redacted support bundle. Compression runs on the log-bundle worker so the deflate pass never holds the request thread. */
export async function buildDiagnosticsBundle(input: DiagnosticsInput, signal?: AbortSignal): Promise<DiagnosticsBundle> {
	const addJson = (files: BundleFile[], name: string, value: unknown): void => {
		files.push({ name, bytes: encode(JSON.stringify(redactValue(value), null, 2)) });
	};

	const lines = input.logLines.slice(-DIAGNOSTICS_LOG_LINES).map((line) => redactText(truncate(line, DIAGNOSTICS_MAX_LINE_CHARS)));
	const errors = projectErrors(input.errorEntries);
	const files: BundleFile[] = [];
	const system = isRecord(input.system) ? input.system : {};

	addJson(files, "system.json", input.system);
	addJson(files, "ffmpeg.json", input.ffmpeg);
	addJson(files, "activity.json", input.activity);
	addJson(files, "storage-health.json", system.storageHealth ?? null);
	files.push({ name: "logs/server-tail.log", bytes: encode(lines.join("\n")) });
	addJson(files, "logs/recent-errors.json", errors);

	const manifest = buildManifest(input, files, lines.length, errors.length);
	files.push({ name: "README.txt", bytes: encode(readmeText(input, lines.length, errors.length)) });
	files.push({ name: "manifest.json", bytes: encode(JSON.stringify(manifest, null, 2)) });

	const uncompressedBytes = files.reduce((total, file) => total + file.bytes.byteLength, 0);
	if (uncompressedBytes > DIAGNOSTICS_MAX_UNCOMPRESSED_BYTES) {
		throw new DomainError("internal", "Diagnostic bundle exceeded its size limit", {
			cause: new Error(`${uncompressedBytes} bytes exceed ${DIAGNOSTICS_MAX_UNCOMPRESSED_BYTES}`),
			code: "admin.diagnostics.build_failed",
		});
	}

	const entries: Record<string, Uint8Array> = {};
	for (const file of files) entries[file.name] = file.bytes;
	const data = toOwnedBytes(await zipLogEntries(entries, signal));
	if (data.byteLength > DIAGNOSTICS_MAX_ZIP_BYTES) {
		throw new DomainError("internal", "Diagnostic archive exceeded its size limit", {
			cause: new Error(`${data.byteLength} bytes exceed ${DIAGNOSTICS_MAX_ZIP_BYTES}`),
			code: "admin.diagnostics.build_failed",
		});
	}

	return {
		data,
		filename: `${DIAGNOSTICS_FILENAME_PREFIX}-${archiveTimestamp(new Date(input.generatedAt))}.zip`,
		manifest: { ...manifest, counts: { ...manifest.counts, uncompressedBytes } },
	};
}
