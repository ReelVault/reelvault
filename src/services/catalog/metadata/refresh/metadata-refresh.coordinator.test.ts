import { expect, test } from "bun:test";

import { sleep } from "bun";

import { type MetadataRefreshScope, RefreshCoordinator } from "./metadata-refresh.coordinator";

function gatedExecute(runs: string[]) {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const execute = async (scope: MetadataRefreshScope) => {
		runs.push(`start:${scope}`);
		await gate;
		runs.push(`end:${scope}`);

		return scope;
	};

	return { execute, release: () => release() };
}

test("concurrent images and all requests coalesce into one all run", async () => {
	const coordinator = new RefreshCoordinator();
	const runs: string[] = [];
	const { execute, release } = gatedExecute(runs);

	const images = coordinator.request("m1", "images", execute, "refresh");
	const all = coordinator.request("m1", "all", execute, "refresh");
	await Promise.resolve();

	expect(runs).toEqual(["start:all"]);
	release();
	await expect(images).resolves.toBe("all");
	await expect(all).resolves.toBe("all");
	expect(runs).toEqual(["start:all", "end:all"]);
});

test("a request made during a run trails as its own rerun instead of being dropped", async () => {
	const coordinator = new RefreshCoordinator();
	const runs: string[] = [];
	const { execute, release } = gatedExecute(runs);

	const first = coordinator.request("m1", "all", execute, "refresh");
	await Promise.resolve();
	const trailing = coordinator.request("m1", "images", execute, "refresh");
	release();

	await expect(first).resolves.toBe("all");
	await expect(trailing).resolves.toBe("images");
	expect(runs).toEqual(["start:all", "end:all", "start:images", "end:images"]);
});

test("two concurrent refreshes for one title never overlap", async () => {
	const coordinator = new RefreshCoordinator();
	const runs: string[] = [];
	let run = 0;
	const execute = async (scope: MetadataRefreshScope) => {
		run += 1;
		const current = run;
		runs.push(`start:${current}`);
		await Promise.resolve();
		await Promise.resolve();
		runs.push(`end:${current}`);

		return scope;
	};

	const first = coordinator.request("m1", "all", execute, "refresh");
	await Promise.resolve();
	const second = coordinator.request("m1", "all", execute, "refresh");

	await expect(first).resolves.toBe("all");
	await expect(second).resolves.toBe("all");
	expect(runs).toEqual(["start:1", "end:1", "start:2", "end:2"]);
});

test("an all scope primed behind a queued job upgrades that job's images run instead of dropping the wider scope", async () => {
	const coordinator = new RefreshCoordinator();
	const runs: string[] = [];
	const { execute, release } = gatedExecute(runs);

	coordinator.prime("m1", "all", execute, "refresh");
	const pending = coordinator.request("m1", "images", execute, "refresh");
	await Promise.resolve();

	expect(runs).toEqual(["start:all"]);
	release();
	await expect(pending).resolves.toBe("all");
	expect(runs).toEqual(["start:all", "end:all"]);
});

test("a parked primed batch does not run when another lane requests the same title", async () => {
	const coordinator = new RefreshCoordinator();
	const runs: string[] = [];
	coordinator.prime(
		"m1",
		"all",
		(scope) => {
			runs.push(`primed:${scope}`);
			return Promise.resolve();
		},
		"refresh",
	);

	const images = coordinator.request("m1", "images", (scope) => {
		runs.push(`images:${scope}`);
		return Promise.resolve(scope);
	});

	await expect(images).resolves.toBe("images");
	expect(runs).toEqual(["images:images"]);
});

test("a request claims a primed batch parked ahead of another lane's run and unions its scope", async () => {
	const coordinator = new RefreshCoordinator();
	const runs: string[] = [];
	coordinator.prime(
		"m1",
		"all",
		(scope) => {
			runs.push(`primed:${scope}`);
			return Promise.resolve();
		},
		"refresh",
	);
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const other = coordinator.request("m1", "images", async (scope) => {
		runs.push(`other:start:${scope}`);
		await gate;
		runs.push(`other:end:${scope}`);

		return scope;
	});
	await Promise.resolve();
	expect(runs).toEqual(["other:start:images"]);

	const refresh = coordinator.request(
		"m1",
		"images",
		(scope) => {
			runs.push(`refresh:${scope}`);
			return Promise.resolve(scope);
		},
		"refresh",
	);
	release();

	await expect(other).resolves.toBe("images");
	await expect(refresh).resolves.toBe("all");
	await sleep(0);
	expect(runs).toEqual(["other:start:images", "other:end:images", "refresh:all"]);

	const fresh = coordinator.request(
		"m1",
		"images",
		(scope) => {
			runs.push(`fresh:${scope}`);
			return Promise.resolve(scope);
		},
		"refresh",
	);
	await expect(fresh).resolves.toBe("images");
	expect(runs).toEqual(["other:start:images", "other:end:images", "refresh:all", "fresh:images"]);
});

test("unprime drops the batch primed behind a cancelled job so a later request starts fresh", async () => {
	const coordinator = new RefreshCoordinator();
	const runs: string[] = [];
	coordinator.prime(
		"m1",
		"all",
		(scope) => {
			runs.push(`primed:${scope}`);
			return Promise.resolve();
		},
		"refresh",
	);

	coordinator.unprime("m1", "refresh");
	const refresh = coordinator.request(
		"m1",
		"images",
		(scope) => {
			runs.push(`refresh:${scope}`);
			return Promise.resolve(scope);
		},
		"refresh",
	);

	await expect(refresh).resolves.toBe("images");
	expect(runs).toEqual(["refresh:images"]);
});

test("an images scope primed during a run still runs after that run finishes", async () => {
	const coordinator = new RefreshCoordinator();
	const runs: string[] = [];
	const { execute, release } = gatedExecute(runs);

	const first = coordinator.request("m1", "all", execute, "refresh");
	await Promise.resolve();
	coordinator.prime("m1", "images", execute, "refresh");
	release();

	await expect(first).resolves.toBe("all");
	await sleep(0);
	expect(runs).toEqual(["start:all", "end:all", "start:images", "end:images"]);
});

test("unpriming during a run does not make the running batch execute a second time", async () => {
	const coordinator = new RefreshCoordinator();
	const runs: string[] = [];
	coordinator.prime("m1", "all", () => Promise.resolve(), "refresh");
	const { execute, release } = gatedExecute(runs);
	const running = coordinator.request("m1", "images", execute);
	await Promise.resolve();
	expect(runs).toEqual(["start:images"]);

	// The cancelled job drops its parked batch, replacing the stored queue array
	// while the drain is awaiting the running batch.
	coordinator.unprime("m1", "refresh");
	release();

	await expect(running).resolves.toBe("images");
	await sleep(0);
	expect(runs).toEqual(["start:images", "end:images"]);
});
