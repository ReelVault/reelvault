import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdminUpdateRelease } from "@reelvault/sdk/common";
import { serverConfig } from "@/config/server/server.config";
import type { ArchiveFetcher } from "@/plugins/catalog/plugin-package/download.fetcher";
import { createLogger } from "@/utils/logging/logger.utils";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { cleanupDownload, downloadVerifiedArchive } from "./install.runner";
import type { UpdateInstallState } from "./update-install.types";

const ARCHIVE_BYTES = new TextEncoder().encode("fixture-archive-bytes-for-rv49");
const ARCHIVE_NAME = "reelvault-web-9.9.9.zip";
const ARCHIVE_URL = `https://example.test/web/${ARCHIVE_NAME}`;
const SUMS_URL = "https://example.test/web/SHA256SUMS.txt";
// sha256 of the fixture bytes above, as published in a real SHA256SUMS.txt.
const VALID_LISTING = `a289a4d1da34e1bb09cd674e3395fd494fff6005c08c6a89cfe903c387bfb386  ${ARCHIVE_NAME}\n`;

function release(): AdminUpdateRelease {
	return {
		version: "9.9.9",
		name: "ReelVault Web 9.9.9",
		url: "",
		publishedAt: null,
		notes: null,
		minServerVersion: null,
		assets: [
			{ name: ARCHIVE_NAME, url: ARCHIVE_URL, size: ARCHIVE_BYTES.byteLength },
			{ name: "SHA256SUMS.txt", url: SUMS_URL, size: 128 },
		],
	};
}

function state(archiveFetcher: ArchiveFetcher): UpdateInstallState {
	return {
		logger: createLogger("install-runner-test"),
		restartScheduler: { scheduleRestart: () => undefined, scheduleRollbackRestart: () => undefined },
		archiveFetcher,
		countActiveStreams: () => 0,
		root: join(tmpdir(), "rv-install-runner-test"),
		installType: "archive",
		flavor: "default",
		job: null,
		cancelController: null,
		lastServerError: null,
		lastWebError: null,
	};
}

function archiveResponse(): Response {
	return new Response(new Blob([ARCHIVE_BYTES]), {
		headers: { "content-length": String(ARCHIVE_BYTES.byteLength) },
	});
}

/** A promise the test settles by hand, to hold a fetcher at a known point. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
	let settle!: () => void;
	const promise = new Promise<void>((resolve) => {
		settle = resolve;
	});

	return { promise, resolve: settle };
}

function packageTempDirs(): string[] {
	try {
		return readdirSync(join(serverConfig.paths.tasks, "plugin-packages")).toSorted();
	} catch {
		return [];
	}
}

describe("verified archive download", () => {
	test("starts the checksum listing fetch while the archive is still downloading", async () => {
		const gate = deferred();
		const calls: string[] = [];
		const fetcher: ArchiveFetcher = async (url) => {
			if (url === SUMS_URL) {
				calls.push("sums");

				return new Response(VALID_LISTING);
			}
			calls.push("archive");
			await gate.promise;

			return archiveResponse();
		};

		const pending = downloadVerifiedArchive(state(fetcher), "web", release());
		await waitFor(() => calls.includes("archive"));
		// The archive download is gated and has not finished, yet the listing fetch already started.
		expect(calls).toEqual(["sums", "archive"]);

		gate.resolve();
		const download = await pending;
		expect(download.checksum).toBe("sha256-a289a4d1da34e1bb09cd674e3395fd494fff6005c08c6a89cfe903c387bfb386");
		expect(download.size).toBe(30);

		await cleanupDownload(state(fetcher), "web", download);
		expect(existsSync(download.directory)).toBe(false);
	});

	test("a failed archive download surfaces its own error when the listing also fails", async () => {
		const gate = deferred();
		const calls: string[] = [];
		const fetcher: ArchiveFetcher = async (url) => {
			if (url === SUMS_URL) {
				calls.push("sums");
				throw new Error("sums boom");
			}
			calls.push("archive");
			await gate.promise;

			return new Response("server error", { status: 500 });
		};

		const pending = downloadVerifiedArchive(state(fetcher), "web", release());
		await waitFor(() => calls.includes("archive"));
		gate.resolve();

		await expect(pending).rejects.toMatchObject({
			category: "validation",
			code: "plugin.download_failed_http",
			params: { status: 500 },
		});
	});

	test("a failed archive download surfaces without waiting for a pending listing", async () => {
		const gate = deferred();
		const fetcher: ArchiveFetcher = (url) => {
			if (url === SUMS_URL) return gate.promise.then(() => archiveResponse());
			throw new Error("archive boom");
		};

		await expect(downloadVerifiedArchive(state(fetcher), "web", release())).rejects.toMatchObject({
			category: "validation",
			code: "plugin.download_failed",
		});
	});

	test("a listing failure surfaces when the archive download succeeded", async () => {
		const fetcher: ArchiveFetcher = async (url) => (url === SUMS_URL ? new Response("not found", { status: 404 }) : archiveResponse());

		await expect(downloadVerifiedArchive(state(fetcher), "web", release())).rejects.toMatchObject({
			category: "validation",
			code: "update.checksums_missing",
		});
	});

	test("a listing fetch error surfaces by identity when the archive download succeeded", async () => {
		const sumsError = new Error("sums boom");
		const fetcher: ArchiveFetcher = (url) => {
			if (url === SUMS_URL) throw sumsError;

			return Promise.resolve(archiveResponse());
		};

		await expect(downloadVerifiedArchive(state(fetcher), "web", release())).rejects.toBe(sumsError);
	});

	test("a mismatched checksum refuses the download and removes its directory", async () => {
		const before = packageTempDirs();
		const fetcher: ArchiveFetcher = async (url) =>
			url === SUMS_URL ? new Response(`${"0".repeat(64)}  ${ARCHIVE_NAME}\n`) : archiveResponse();

		await expect(downloadVerifiedArchive(state(fetcher), "web", release())).rejects.toMatchObject({
			category: "validation",
			code: "update.checksum_mismatch",
		});
		expect(packageTempDirs()).toEqual(before);
	});
});
