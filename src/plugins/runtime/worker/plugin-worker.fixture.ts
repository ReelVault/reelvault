import { afterEach } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Logger, LogLevel, LogMeta } from "@reelvault/sdk/common/logger";

import { removeTree } from "@/utils/filesystem/directory.utils";

/** One logger call as the recording logger saw it. */
export interface RecordedLogEntry {
	level: LogLevel;
	message: string;
	meta?: LogMeta | undefined;
	error?: unknown;
}

/**
 * A logger that records instead of writing: the parity harness compares what
 * the plugin logged in both isolation modes, and the bridge tests read the
 * worker's forwarded lines from the same place.
 */
export function createRecordingLogger(context: LogMeta = {}): { logger: Logger; entries: RecordedLogEntry[] } {
	const entries: RecordedLogEntry[] = [];
	const make = (bound: LogMeta): Logger => {
		const record = (level: LogLevel, message: string, meta?: LogMeta, error?: unknown): void => {
			const merged = { ...bound, ...meta };
			entries.push({
				level,
				message,
				...(Object.keys(merged).length === 0 ? {} : { meta: merged }),
				...(error === undefined ? {} : { error }),
			});
		};

		return {
			trace: (message, meta) => record("trace", message, meta),
			debug: (message, meta) => record("debug", message, meta),
			info: (message, meta) => record("info", message, meta),
			warn: (message, meta) => record("warn", message, meta),
			error: (message, error, meta) => record("error", message, meta, error),
			fatal: (message, error, meta) => record("fatal", message, meta, error),
			child: (childContext) => make({ ...bound, ...childContext }),
			time: (label, meta) => (finishLabel, finishMeta) => record("info", finishLabel, { ...meta, ...finishMeta, label }),
		};
	};

	return { logger: make(context), entries };
}

/**
 * One temporary plugins root per call, removed after the test: worker fixtures
 * are real package directories the Worker imports from a stable path.
 */
export function usePluginFixtureDirectories(): { createDirectory: () => Promise<string> } {
	const directories: string[] = [];

	afterEach(async () => {
		for (const directory of directories.splice(0).toReversed()) await removeTree(directory);
	});

	return {
		createDirectory: async () => {
			const directory = await mkdtemp(join(tmpdir(), "reelvault-plugin-worker-"));
			directories.push(directory);

			return directory;
		},
	};
}

/** Writes one plugin package's files under `directory/plugin` and returns that package directory. */
export async function writePluginPackage(directory: string, files: Record<string, string>): Promise<string> {
	const pluginDirectory = join(directory, "plugin");
	for (const [name, contents] of Object.entries(files)) {
		const target = join(pluginDirectory, name);
		// awaits: sequential - the parent directory exists before the file is written
		await mkdir(join(target, ".."), { recursive: true });
		await writeFile(target, contents);
	}

	return pluginDirectory;
}
