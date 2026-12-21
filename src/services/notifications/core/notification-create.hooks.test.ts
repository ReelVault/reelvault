import { describe, expect, spyOn, test } from "bun:test";

import { pluginHookBus } from "@/system/extensions/plugin.hooks";

import { runBeforeNotificationCreate } from "./notification-create.hooks";

describe("runBeforeNotificationCreate with no hook registered", () => {
	test("returns the normalised draft without running the hook bus when no hook is registered", async () => {
		// The bus must not run at all: the fast path is the invariant.
		const run = spyOn(pluginHookBus, "run").mockImplementation(() => {
			throw new Error("hook bus ran without handlers");
		});
		try {
			const result = await runBeforeNotificationCreate({
				userId: "user-1",
				profileId: "profile-1",
				type: "notice",
				title: "Hello",
				message: "Body",
				data: { k: 1 },
			});

			expect(result).toEqual({
				userId: "user-1",
				profileId: "profile-1",
				type: "notice",
				title: "Hello",
				message: "Body",
				data: { k: 1 },
			});
			expect(run).not.toHaveBeenCalled();
		} finally {
			run.mockRestore();
		}
	});

	test("fills a null profile and message and empty data on a minimal draft when no hook is registered", async () => {
		const result = await runBeforeNotificationCreate({ userId: "user-2", type: "update", title: "T2" });

		expect(result).toEqual({
			userId: "user-2",
			profileId: null,
			type: "update",
			title: "T2",
			message: null,
			data: {},
		});
	});
});
