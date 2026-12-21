import { afterEach, describe, expect, test } from "bun:test";

import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { DomainError } from "@/utils/errors/domain.errors";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { adminLiveSessionsService } from "./admin-live-sessions.service";

useTestDatabase();

const stubs: Array<{ restore(): void }> = [];

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

describe("AdminLiveSessionsService.terminateSessions", () => {
	test("terminates each session on its own and reports one outcome per session", async () => {
		// Live sessions are FFmpeg-backed process state: the streaming manager's access lookup and teardown are stubbed at that boundary.
		stubs.push(
			stubMethod(streamingManager, "getSessionAccess", () => ({ mediaFileId: "media-1", profileId: undefined })),
			stubMethod(streamingManager, "releaseSession", (sessionId: string) => {
				if (sessionId === "s-2")
					return Promise.reject(new DomainError("conflict", "Session is busy", { code: "stream.session_not_active" }));

				return Promise.resolve("released");
			}),
		);

		const result = await adminLiveSessionsService.terminateSessions({ ids: ["s-1", "s-2", "s-1", "s-3"], reason: "maintenance" });

		expect(result).toEqual({
			dryRun: false,
			summary: { ok: 2, failed: 1, skipped: 0 },
			results: [
				{ id: "s-1", status: "ok" },
				{ id: "s-2", status: "error", code: "stream.session_not_active" },
				{ id: "s-3", status: "ok" },
			],
		});
	});
});
