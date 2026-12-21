import { afterEach, describe, expect, test } from "bun:test";

import type { WorkerHandlerContext } from "@reelvault/sdk/common";

import { downloadsService } from "@/modules/downloads/downloads.service";

import { noopLogger } from "../../../../tests/helpers/logger.helper";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { downloadsAutoDeleteWorker } from "./downloads-auto-delete.worker";

// The sweep is stubbed at the service boundary: the handler reads the shared
// downloads service module, and the stub records each run it delegates.
useTestDatabase();

const stubs: MethodStub[] = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

function handlerContext(): WorkerHandlerContext {
	return {
		taskId: "task-1",
		workerId: "downloads-auto-delete",
		operationId: "operation-1",
		data: undefined,
		attempt: 1,
		signal: new AbortController().signal,
		updateProgress: () => Promise.resolve(),
		extendTimeout: () => undefined,
		logger: noopLogger(),
	};
}

describe("downloads-auto-delete worker handler", () => {
	test("returns the sweep result on a first run and on a repeated run", async () => {
		const sweeps: string[] = [];
		stubs.push(
			stubMethod(downloadsService, "sweepAutoDeleteWatched", () => {
				sweeps.push("sweep");

				return Promise.resolve({ removed: 2 });
			}),
		);

		expect(await downloadsAutoDeleteWorker.handler(handlerContext())).toEqual({ removed: 2 });
		expect(await downloadsAutoDeleteWorker.handler(handlerContext())).toEqual({ removed: 2 });
		expect(sweeps).toEqual(["sweep", "sweep"]);
	});

	test("returns the sweep result to concurrent runs", async () => {
		stubs.push(stubMethod(downloadsService, "sweepAutoDeleteWatched", () => Promise.resolve({ removed: 2 })));

		const results = await Promise.all([
			downloadsAutoDeleteWorker.handler(handlerContext()),
			downloadsAutoDeleteWorker.handler(handlerContext()),
		]);

		expect(results).toEqual([{ removed: 2 }, { removed: 2 }]);
	});
});
