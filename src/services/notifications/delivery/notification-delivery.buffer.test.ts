import { describe, expect, test } from "bun:test";
import {
	type BufferedNotification,
	type DigestNotification,
	MAX_DIGEST_ITEMS_PER_KEY,
	NotificationDeliveryBuffer,
} from "./notification-delivery.buffer";

const NOW = new Date(2026, 0, 1, 12, 0);
const DIGEST = { action: "digest" as const, delayMs: 60_000 };
const QUEUE = { action: "queue" as const, delayMs: 60_000 };

function item(id: string, label: string, type = "new_episode"): BufferedNotification {
	return {
		id,
		userId: "user-1",
		profileId: "profile-1",
		category: "library",
		type,
		title: label,
		message: null,
		link: "/details/meta-1",
		data: {},
		itemKey: id,
		label,
	};
}

function capture() {
	const digests: DigestNotification[] = [];
	const queued: BufferedNotification[] = [];
	const buffer = new NotificationDeliveryBuffer(
		(digest) => digests.push(digest),
		(entries) => queued.push(...entries),
	);

	return { buffer, digests, queued };
}

describe("notification delivery digest window", () => {
	test("groups buffered notifications per category with literal counts and sample", () => {
		const { buffer, digests, queued } = capture();
		buffer.enqueue(item("n1", "S01E01"), DIGEST, NOW);
		buffer.enqueue(item("n2", "S01E02"), DIGEST, NOW);
		buffer.enqueue(item("n3", "S01E03", "library_added"), DIGEST, NOW);

		buffer.flushDue(new Date(NOW.getTime() + 60_000));

		expect(digests).toEqual([
			{
				userId: "user-1",
				profileId: "profile-1",
				category: "library",
				type: "notification_digest",
				title: "notification.digest",
				link: "/details/meta-1",
				data: {
					code: "notification.digest",
					category: "library",
					count: 3,
					counts: { new_episode: 2, library_added: 1 },
					sample: ["S01E01", "S01E02", "S01E03"],
				},
			},
		]);
		expect(queued).toEqual([]);
	});

	test("suppresses a repeated item key inside the same window", () => {
		const { buffer, digests } = capture();
		buffer.enqueue(item("n1", "S01E01"), DIGEST, NOW);
		buffer.enqueue(item("n1", "S01E01"), DIGEST, NOW);
		buffer.enqueue(item("n2", "S01E02"), DIGEST, NOW);

		buffer.flushDue(new Date(NOW.getTime() + 60_000));

		expect(digests[0]?.data).toMatchObject({ count: 2, sample: ["S01E01", "S01E02"] });
	});

	test("caps one digest at the item ceiling and keeps a bounded sample", () => {
		const { buffer, digests } = capture();
		for (let index = 0; index < MAX_DIGEST_ITEMS_PER_KEY + 5; index++) {
			buffer.enqueue(item(`n${index}`, `title-${index}`), DIGEST, NOW);
		}

		buffer.flushDue(new Date(NOW.getTime() + 60_000));

		expect(digests[0]?.data).toMatchObject({
			count: 1_000,
			counts: { new_episode: 1_000 },
			sample: ["title-0", "title-1", "title-2", "title-3", "title-4"],
		});
	});

	test("bounds the number of pending recipient keys", () => {
		const { buffer } = capture();
		for (let index = 0; index < 69; index++) {
			buffer.enqueue({ ...item("n1", "S01E01"), userId: `user-${index}` }, DIGEST, NOW);
		}

		expect(buffer.size).toBe(64);
		buffer.clear();
	});

	test("keeps a queued item out of a digest window for the same recipient and category", () => {
		const { buffer, digests, queued } = capture();
		buffer.enqueue(item("d1", "DigestOne"), DIGEST, NOW);
		buffer.enqueue(item("q1", "QueuedOne"), { action: "queue", delayMs: 3_600_000 }, NOW);

		buffer.flushDue(new Date(NOW.getTime() + 60_000));

		expect(digests.map((digest) => digest.data.sample)).toEqual([["DigestOne"]]);
		expect(queued).toEqual([]);

		buffer.flushDue(new Date(NOW.getTime() + 3_600_000));

		expect(queued.map((entry) => entry.id)).toEqual(["q1"]);
		expect(digests).toHaveLength(1);
	});

	test("keeps a digest item in its own window when a queued item arrived first", () => {
		const { buffer, digests, queued } = capture();
		buffer.enqueue(item("q1", "QueuedOne"), { action: "queue", delayMs: 3_600_000 }, NOW);
		buffer.enqueue(item("d1", "DigestOne"), DIGEST, NOW);

		buffer.flushDue(new Date(NOW.getTime() + 60_000));

		expect(digests.map((digest) => digest.data.sample)).toEqual([["DigestOne"]]);
		expect(queued).toEqual([]);

		buffer.flushDue(new Date(NOW.getTime() + 3_600_000));

		expect(queued.map((entry) => entry.id)).toEqual(["q1"]);
	});

	test("delivers quiet-hours items one by one when digests are off", () => {
		const { buffer, digests, queued } = capture();
		buffer.enqueue(item("n1", "S01E01"), QUEUE, NOW);
		buffer.enqueue(item("n2", "S01E02"), QUEUE, NOW);

		buffer.flushDue(new Date(NOW.getTime() + 60_000));

		expect(queued.map((entry) => entry.id)).toEqual(["n1", "n2"]);
		expect(digests).toEqual([]);
	});
});

describe("notification delivery digest payload", () => {
	test("returns a one-item digest for a single buffered notification", () => {
		const { buffer, digests } = capture();
		buffer.enqueue(item("n1", "S01E01"), DIGEST, NOW);

		buffer.flushDue(new Date(NOW.getTime() + 60_000));

		expect(digests).toEqual([
			{
				userId: "user-1",
				profileId: "profile-1",
				category: "library",
				type: "notification_digest",
				title: "notification.digest",
				link: "/details/meta-1",
				data: {
					code: "notification.digest",
					category: "library",
					count: 1,
					counts: { new_episode: 1 },
					sample: ["S01E01"],
				},
			},
		]);
	});

	test("counts a thousand mixed-type notifications by type with the first five labels sampled", () => {
		const { buffer, digests } = capture();
		const mixedTypes = ["new_episode", "library_added", "download_failed"];
		for (let index = 0; index < 1_000; index++) {
			buffer.enqueue({ ...item(`m${index}`, `label-${index}`, mixedTypes[index % 3]), link: `/details/${index}` }, DIGEST, NOW);
		}

		buffer.flushDue(new Date(NOW.getTime() + 60_000));

		expect(digests).toEqual([
			{
				userId: "user-1",
				profileId: "profile-1",
				category: "library",
				type: "notification_digest",
				title: "notification.digest",
				link: "/details/0",
				data: {
					code: "notification.digest",
					category: "library",
					count: 1_000,
					counts: { new_episode: 334, library_added: 333, download_failed: 333 },
					sample: ["label-0", "label-1", "label-2", "label-3", "label-4"],
				},
			},
		]);
	});

	test("aggregates non-consecutive notifications of the same type under one count", () => {
		const { buffer, digests } = capture();
		buffer.enqueue(item("n1", "S01E01"), DIGEST, NOW);
		buffer.enqueue(item("n2", "NewFile", "library_added"), DIGEST, NOW);
		buffer.enqueue(item("n3", "S01E02"), DIGEST, NOW);

		buffer.flushDue(new Date(NOW.getTime() + 60_000));

		expect(digests).toEqual([
			{
				userId: "user-1",
				profileId: "profile-1",
				category: "library",
				type: "notification_digest",
				title: "notification.digest",
				link: "/details/meta-1",
				data: {
					code: "notification.digest",
					category: "library",
					count: 3,
					counts: { new_episode: 2, library_added: 1 },
					sample: ["S01E01", "NewFile", "S01E02"],
				},
			},
		]);
	});

	test("carries a missing profile and link into the digest", () => {
		const { buffer, digests } = capture();
		buffer.enqueue({ ...item("n1", "OnlyLabel"), profileId: undefined, link: null, message: null }, DIGEST, NOW);
		buffer.enqueue({ ...item("n2", "Second"), profileId: undefined, link: null, message: null }, DIGEST, NOW);

		buffer.flushDue(new Date(NOW.getTime() + 60_000));

		expect(digests).toEqual([
			{
				userId: "user-1",
				profileId: undefined,
				category: "library",
				type: "notification_digest",
				title: "notification.digest",
				link: null,
				data: {
					code: "notification.digest",
					category: "library",
					count: 2,
					counts: { new_episode: 2 },
					sample: ["OnlyLabel", "Second"],
				},
			},
		]);
	});

	test("emits no digest for an empty buffer", () => {
		const { buffer, digests, queued } = capture();

		buffer.flushAll();

		expect(digests).toEqual([]);
		expect(queued).toEqual([]);
	});
});

describe("notification delivery shutdown flush", () => {
	test("flushAll delivers windows that have not reached their deadline and leaves nothing for the timer", () => {
		const { buffer, digests, queued } = capture();
		buffer.enqueue(item("a", "A"), DIGEST, NOW);
		buffer.enqueue({ ...item("b", "B"), profileId: "profile-2" }, QUEUE, NOW);

		buffer.flushAll();

		expect(digests).toEqual([
			expect.objectContaining({ userId: "user-1", profileId: "profile-1", data: expect.objectContaining({ count: 1 }) }),
		]);
		expect(queued.map((entry) => entry.id)).toEqual(["b"]);
		expect(buffer.size).toBe(0);
		buffer.flushDue(new Date(NOW.getTime() + 3_600_000));
		expect(digests).toHaveLength(1);
	});
});
