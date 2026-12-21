import { describe, expect, test } from "bun:test";

import { type ScanAndEnqueueOptions, scanAndEnqueueTask } from "./scan-and-enqueue.service";

interface TestItem {
	imageId: string;
}

function baseInput(overrides: Partial<ScanAndEnqueueOptions<string, TestItem>> = {}): ScanAndEnqueueOptions<string, TestItem> {
	return {
		context: {},
		label: "Test items queued",
		findIds: () => Promise.resolve([]),
		toData: (imageId) => ({ imageId }),
		enqueueItem: () => Promise.resolve(undefined),
		...overrides,
	};
}

describe("scanAndEnqueueTask", () => {
	test("enqueues one task per id through the per-item path", async () => {
		const enqueued: Array<{ data: TestItem; operationId?: string | undefined; dependsOnTaskIds?: string[] | undefined }> = [];
		const result = await scanAndEnqueueTask(
			baseInput({
				context: { operationId: "operation-1", taskId: "task-1" },
				findIds: () => Promise.resolve(["id-1", "id-2", "id-3"]),
				enqueueItem: (data, options) => {
					enqueued.push({ data, operationId: options.operationId, dependsOnTaskIds: options.dependsOnTaskIds });

					return Promise.resolve(undefined);
				},
			}),
		);

		expect(result).toEqual({ requested: 3, queued: 3 });
		expect(enqueued.map((item) => item.data.imageId).toSorted()).toEqual(["id-1", "id-2", "id-3"]);
		for (const item of enqueued) {
			expect(item.operationId).toBe("operation-1");
			expect(item.dependsOnTaskIds).toEqual(["task-1"]);
		}
	});

	test("passes the scan signal to findIds", async () => {
		const controller = new AbortController();
		let received: AbortSignal | undefined;
		await scanAndEnqueueTask(
			baseInput({
				context: { signal: controller.signal },
				findIds: (signal) => {
					received = signal;

					return Promise.resolve([]);
				},
			}),
		);

		expect(received).toBe(controller.signal);
	});

	test("prefers the batched path and maps ids to data objects", async () => {
		const batches: TestItem[][] = [];
		const perItem: string[] = [];
		const result = await scanAndEnqueueTask(
			baseInput({
				findIds: () => Promise.resolve(["id-1", "id-2", "id-3"]),
				enqueueItem: (_data, _options) => {
					perItem.push("called");

					return Promise.resolve(undefined);
				},
				enqueueMany: (items) => {
					batches.push(items);

					return Promise.resolve(undefined);
				},
			}),
		);

		expect(result).toEqual({ requested: 3, queued: 3 });
		expect(batches).toEqual([[{ imageId: "id-1" }, { imageId: "id-2" }, { imageId: "id-3" }]]);
		expect(perItem).toEqual([]);
	});

	test("streams pages through the batched path without materializing every id", async () => {
		const batches: TestItem[][] = [];
		const pages: string[][] = [["id-1", "id-2"], ["id-3"]];
		const result = await scanAndEnqueueTask(
			baseInput({
				findIds: undefined,
				scanPages: async (onPage) => {
					for (const page of pages) await onPage(page);

					return 3;
				},
				enqueueMany: (items) => {
					batches.push(items);

					return Promise.resolve(undefined);
				},
			}),
		);

		expect(result).toEqual({ requested: 3, queued: 3 });
		expect(batches).toEqual([[{ imageId: "id-1" }, { imageId: "id-2" }], [{ imageId: "id-3" }]]);
	});

	test("lets queued work run between pages of a bulk scan", async () => {
		let otherWorkRan = false;
		const timer = setTimeout(() => {
			otherWorkRan = true;
		}, 0);

		try {
			await scanAndEnqueueTask(
				baseInput({
					findIds: undefined,
					scanPages: async (onPage) => {
						for (const page of [["id-1"], ["id-2"], ["id-3"]]) await onPage(page);
						return 3;
					},
				}),
			);
		} finally {
			clearTimeout(timer);
		}

		expect(otherWorkRan).toBe(true);
	});
});
