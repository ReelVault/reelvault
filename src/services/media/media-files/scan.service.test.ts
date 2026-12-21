import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sleep } from "bun";

import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import type { FFProbeResult } from "@/integrations/ffprobe/ffprobe.types";
import { videoParser } from "@/modules/scanner/probe/video-parser.service";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { selectMediaFiles } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { scan } from "./scan.service";

const db = useTestDatabase();
const stubs: MethodStub[] = [];

const validProbe: FFProbeResult = {
	streams: [{ codec_type: "video", index: 0, codec_name: "h264", width: 1920, height: 1080 }],
	format: { duration: "90.000" },
};

let fixtureDir = "";

beforeEach(() => {
	fixtureDir = mkdtempSync(join(tmpdir(), "rv-scan-"));
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	rmSync(fixtureDir, { recursive: true, force: true });
});

function stubProbe(impl: () => Promise<FFProbeResult | null>): void {
	stubs.push(stubMethod(videoParser, "probe", impl));
}

function stubDecode(exitCode: number): void {
	stubs.push(stubMethod(ffMpegService, "runToCompletion", () => Promise.resolve({ exitCode, stdout: new Uint8Array(0), stderr: "" })));
}

async function insertScannedFile(sizeBytes: number): Promise<string> {
	const filePath = join(fixtureDir, "movie.mkv");
	writeFileSync(filePath, "");
	truncateSync(filePath, sizeBytes);

	return await insertMovieMediaFile(db.client(), filePath);
}

test("a healthy file passes probe and decode and stays enabled", async () => {
	const mediaFileId = await insertScannedFile(1234);
	stubProbe(() => Promise.resolve(validProbe));
	stubDecode(0);

	await expect(scan(mediaFileId)).resolves.toEqual({
		exists: true,
		readable: true,
		sizeBytes: 1234,
		probeSuccess: true,
		probeErrorCode: null,
		decodeSuccess: true,
		decodeErrorCode: null,
		isEnabled: true,
	});
	expect((await selectMediaFiles(db.client())).find((row) => row.id === mediaFileId)?.isEnabled).toBe(true);
});

test("a file with no probe data fails the probe and is disabled", async () => {
	const mediaFileId = await insertScannedFile(1234);
	stubProbe(() => Promise.resolve(null));
	stubDecode(0);

	await expect(scan(mediaFileId)).resolves.toEqual({
		exists: true,
		readable: true,
		sizeBytes: 1234,
		probeSuccess: false,
		probeErrorCode: "media.probe_no_data",
		decodeSuccess: true,
		decodeErrorCode: null,
		isEnabled: false,
	});
	expect((await selectMediaFiles(db.client())).find((row) => row.id === mediaFileId)?.isEnabled).toBe(false);
});

test("a file that fails to decode is disabled with the decode code", async () => {
	const mediaFileId = await insertScannedFile(1234);
	stubProbe(() => Promise.resolve(validProbe));
	stubDecode(1);

	await expect(scan(mediaFileId)).resolves.toEqual({
		exists: true,
		readable: true,
		sizeBytes: 1234,
		probeSuccess: true,
		probeErrorCode: null,
		decodeSuccess: false,
		decodeErrorCode: "media.decode_failed",
		isEnabled: false,
	});
	expect((await selectMediaFiles(db.client())).find((row) => row.id === mediaFileId)?.isEnabled).toBe(false);
});

test("a file failing probe and decode records both codes and is disabled", async () => {
	const mediaFileId = await insertScannedFile(1234);
	stubProbe(() => Promise.resolve(null));
	stubDecode(1);

	await expect(scan(mediaFileId)).resolves.toEqual({
		exists: true,
		readable: true,
		sizeBytes: 1234,
		probeSuccess: false,
		probeErrorCode: "media.probe_no_data",
		decodeSuccess: false,
		decodeErrorCode: "media.decode_failed",
		isEnabled: false,
	});
	expect((await selectMediaFiles(db.client())).find((row) => row.id === mediaFileId)?.isEnabled).toBe(false);
});

test("a missing file answers file_missing for probe and decode without disabling the stored row", async () => {
	const mediaFileId = await insertMovieMediaFile(db.client(), join(fixtureDir, "missing.mkv"));

	await expect(scan(mediaFileId)).resolves.toEqual({
		exists: false,
		readable: false,
		sizeBytes: null,
		probeSuccess: false,
		probeErrorCode: "media.file_missing",
		decodeSuccess: false,
		decodeErrorCode: "media.file_missing",
		isEnabled: false,
	});
	// The missing-file early return reports disabled without writing the row.
	expect((await selectMediaFiles(db.client())).find((row) => row.id === mediaFileId)?.isEnabled).toBe(true);
});

test("a huge file passes probe and decode and reports its full size", async () => {
	const mediaFileId = await insertScannedFile(67_108_864);
	stubProbe(() => Promise.resolve(validProbe));
	stubDecode(0);

	await expect(scan(mediaFileId)).resolves.toEqual({
		exists: true,
		readable: true,
		sizeBytes: 67_108_864,
		probeSuccess: true,
		probeErrorCode: null,
		decodeSuccess: true,
		decodeErrorCode: null,
		isEnabled: true,
	});
});

test("the decode starts before the probe settles, so probe and decode overlap", async () => {
	const mediaFileId = await insertScannedFile(1234);
	let decodeStarted = false;
	let probeSettledBeforeDecode = false;
	let resolveProbe!: () => void;
	const probeGate = new Promise<void>((resolve) => {
		resolveProbe = resolve;
	});
	stubProbe(async () => {
		const winner = await Promise.race([probeGate.then(() => "gate" as const), sleep(500).then(() => "timeout" as const)]);
		if (winner === "timeout" && !decodeStarted) probeSettledBeforeDecode = true;

		return validProbe;
	});
	stubs.push(
		stubMethod(ffMpegService, "runToCompletion", () => {
			decodeStarted = true;
			resolveProbe();

			return Promise.resolve({ exitCode: 0, stdout: new Uint8Array(0), stderr: "" });
		}),
	);

	await expect(scan(mediaFileId)).resolves.toEqual({
		exists: true,
		readable: true,
		sizeBytes: 1234,
		probeSuccess: true,
		probeErrorCode: null,
		decodeSuccess: true,
		decodeErrorCode: null,
		isEnabled: true,
	});
	expect(probeSettledBeforeDecode).toBe(false);
});
