import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { strFromU8, strToU8, unzipSync } from "fflate";

import { serverConfig } from "@/config/server/server.config";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import {
	buildSessionLogArchive,
	isSessionOperationLog,
	readSessionLogFiles,
	sessionLogArchiveName,
	type SessionLogFile,
	sessionLogSegments,
	summarizeFfmpegLog,
} from "./live-session-log.utils";

const LOG_TEXT = [
	"=== FFmpeg operation started ===",
	"operationId: sess-1",
	"mode: transcode",
	"input: /media/a.mkv",
	"output: /tmp/out.m3u8",
	"command: 'ffmpeg' '-i' '/media/a.mkv'",
	"startedAt: 2026-10-09T18:01:51.000Z",
	"processId: 4242",
	"[stderr] frame=1 error: not a failure of the run",
	"[progress] out_time=00:00:02",
	"exitCode: 1",
	"signalCode: null",
	"finishedAt: 2026-10-09T18:02:10.000Z",
	"durationMs: 19000",
	"error: ffmpeg exited with status 1",
	"=== FFmpeg operation finished ===",
].join("\n");

/** One stderr line of a real transcode; repeated, it makes a log file that takes several yield slices to summarize. */
const STDERR_LINE = "[stderr] frame=  123 fps= 30 q=28.0 size=    1024kB time=00:00:34.10 bitrate= 245.9kbits/s speed=1.01x\n";
const LARGE_LOG_FILE_BYTES = 4 * 1024 * 1024;
const LARGE_LOG_FILE_COUNT = 8;

function largeSessionFiles(): SessionLogFile[] {
	const body = STDERR_LINE.repeat(Math.ceil(LARGE_LOG_FILE_BYTES / STDERR_LINE.length));

	return Array.from({ length: LARGE_LOG_FILE_COUNT }, (_, index) => ({
		name: `2026-10-09/run-${index}.log`,
		bytes: strToU8(`${LOG_TEXT}\n${body}`),
	}));
}

afterEach(() => restoreModuleMocks());

describe("isSessionOperationLog", () => {
	test("matches the operation id that follows the start time", () => {
		expect(isSessionOperationLog("FFmpeg.Transcode-2026-10-09_18-01-51_sess-1.log", ["sess-1"])).toBe(true);
	});

	test("does not match an id that only ends the same way", () => {
		expect(isSessionOperationLog("FFmpeg.Transcode-2026-10-09_18-01-51_other_sess-1.log", ["sess-1"])).toBe(false);
	});

	test("ignores files that are not operation logs", () => {
		expect(isSessionOperationLog("reelvault-2026-10-09.log", ["reelvault-2026-10-09"])).toBe(false);
	});
});

describe("readSessionLogFiles", () => {
	test("reads a log file's size and bytes through one BunFile", async () => {
		const dayDirectory = join(serverConfig.paths.logs, "ffmpeg", "2026-10-09");
		mkdirSync(dayDirectory, { recursive: true });
		const logPath = join(dayDirectory, "FFmpeg.Transcode-2026-10-09_18-01-51_sess-1.log");
		writeFileSync(logPath, "mode: transcode\n");
		const prototype = Object.getPrototypeOf(Bun.file(logPath));
		const realStat = prototype.stat;
		const realBytes = prototype.bytes;
		const statReceivers: unknown[] = [];
		const bytesReceivers: unknown[] = [];
		const statSpy = spyOn(prototype, "stat").mockImplementation(function (this: unknown, ...args: unknown[]) {
			statReceivers.push(this);
			return realStat.apply(this, args);
		});
		const bytesSpy = spyOn(prototype, "bytes").mockImplementation(function (this: unknown, ...args: unknown[]) {
			bytesReceivers.push(this);
			return realBytes.apply(this, args);
		});
		try {
			const { files } = await readSessionLogFiles(["sess-1"]);

			expect(files.map((entry) => entry.name)).toEqual(["2026-10-09/FFmpeg.Transcode-2026-10-09_18-01-51_sess-1.log"]);
			expect(statReceivers.length).toBe(1);
			expect(bytesReceivers.length).toBe(1);
			expect(statReceivers[0]).toBe(bytesReceivers[0]);
		} finally {
			statSpy.mockRestore();
			bytesSpy.mockRestore();
			rmSync(dayDirectory, { recursive: true, force: true });
		}
	});
});

describe("summarizeFfmpegLog", () => {
	test("summarizes one run from its header and footer lines", () => {
		expect(summarizeFfmpegLog("2026-10-09/run.log", LOG_TEXT)).toEqual({
			file: "2026-10-09/run.log",
			mode: "transcode",
			startedAt: "2026-10-09T18:01:51.000Z",
			finishedAt: "2026-10-09T18:02:10.000Z",
			durationMs: 19000,
			processId: 4242,
			exitCode: "1",
			signalCode: null,
			error: "ffmpeg exited with status 1",
		});
	});
});

describe("buildSessionLogArchive", () => {
	test("zips the logs with a timeline ordered by start time", async () => {
		const later = LOG_TEXT.replace("2026-10-09T18:01:51.000Z", "2026-10-09T19:00:00.000Z");
		const archive = await buildSessionLogArchive(
			"sess-1",
			[
				{ name: "2026-10-09/later.log", bytes: strToU8(later) },
				{ name: "2026-10-09/first.log", bytes: strToU8(LOG_TEXT) },
			],
			true,
		);

		const entries = unzipSync(archive);
		expect(Object.keys(entries).toSorted()).toEqual(["ffmpeg/2026-10-09/first.log", "ffmpeg/2026-10-09/later.log", "timeline.json"]);
		expect(strFromU8(entries["ffmpeg/2026-10-09/first.log"] ?? new Uint8Array())).toBe(LOG_TEXT);
		expect(strFromU8(entries["ffmpeg/2026-10-09/later.log"] ?? new Uint8Array())).toBe(later);

		const timeline = JSON.parse(strFromU8(entries["timeline.json"] ?? new Uint8Array()));
		expect(timeline).toMatchObject({ sessionId: "sess-1", truncated: true });
		expect(timeline.runs).toEqual([
			{
				file: "2026-10-09/first.log",
				mode: "transcode",
				startedAt: "2026-10-09T18:01:51.000Z",
				finishedAt: "2026-10-09T18:02:10.000Z",
				durationMs: 19000,
				processId: 4242,
				exitCode: "1",
				signalCode: null,
				error: "ffmpeg exited with status 1",
			},
			{
				file: "2026-10-09/later.log",
				mode: "transcode",
				startedAt: "2026-10-09T19:00:00.000Z",
				finishedAt: "2026-10-09T18:02:10.000Z",
				durationMs: 19000,
				processId: 4242,
				exitCode: "1",
				signalCode: null,
				error: "ffmpeg exited with status 1",
			},
		]);
	});

	test("writes the timeline as UTF-8 bytes", async () => {
		const archive = await buildSessionLogArchive("sess-ü", [], false);

		const timeline = unzipSync(archive)["timeline.json"] ?? new Uint8Array();
		expect(new TextDecoder().decode(timeline)).toBe('{\n  "sessionId": "sess-ü",\n  "truncated": false,\n  "runs": []\n}');
	});

	test("rejects when the caller has already aborted", async () => {
		const controller = new AbortController();
		controller.abort();

		await expect(
			buildSessionLogArchive("sess-1", [{ name: "2026-10-09/first.log", bytes: strToU8(LOG_TEXT) }], false, controller.signal),
		).rejects.toMatchObject({ name: "CancellationError" });
	});

	test("lets queued work run between log files instead of summarizing the whole archive in one block", async () => {
		let timerRan = false;
		let timerRanWhenZipped: boolean | undefined;
		mockModuleWithRealExports("@/services/admin/admin-logs/log-bundle.runner", {
			zipLogEntries: () => {
				timerRanWhenZipped = timerRan;

				return new Uint8Array();
			},
		});
		setTimeout(() => {
			timerRan = true;
		}, 0);

		await buildSessionLogArchive("sess-1", largeSessionFiles(), false);

		expect(timerRanWhenZipped).toBe(true);
	});
});

describe("session log names", () => {
	test("keeps only the characters a log name keeps in the archive name", () => {
		expect(sessionLogArchiveName("sess/1", new Date("2026-10-09T18:01:51.000Z"))).toBe(
			"reelvault-session-sess_1-2026-10-09T18-01-51-000Z.zip",
		);
	});

	test("names a session's logs after its id and, once attached, its operation id", () => {
		expect(sessionLogSegments("sess-1", "op.2")).toEqual(["sess-1", "op_2"]);
		expect(sessionLogSegments("sess-1", undefined)).toEqual(["sess-1"]);
	});
});
