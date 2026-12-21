import { beforeEach, describe, expect, test } from "bun:test";

import { notificationCoalescer } from "@/services/notifications/coalescer/notification-coalescer.service";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertUsers, selectNotifications } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { libraryChangeNotificationService } from "./library-change-notification.service";
import { notificationsService } from "./notifications.service";

const db = useTestDatabase();

beforeEach(async () => {
	notificationCoalescer.clear();
	await insertUsers(db.client(), [
		{ id: "admin-1", name: "Admin", email: "admin@example.com", emailVerified: true, role: "admin" },
		{ id: "admin-2", name: "Second admin", email: "second@example.com", emailVerified: true, role: "admin" },
	]);
});

describe("libraryChangeNotificationService", () => {
	test("turns one hundred scan additions into one digest notification per administrator", async () => {
		const libraryId = `library-${crypto.randomUUID()}`;
		const newFilePaths = Array.from({ length: 100 }, (_, index) => `/media/title-${index}.mkv`);

		await libraryChangeNotificationService.notifyChanges({ libraryId, newFilePaths, changedMediaFileIds: [] });

		const rows = await selectNotifications(db.client());
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({
			type: "library_added_digest",
			title: "notification.library_added_digest",
			link: "/admin/libraries",
			data: {
				code: "notification.library_added_digest",
				libraryId,
				count: 100,
				counts: { added: 100 },
				sample: ["/media/title-0.mkv", "/media/title-1.mkv", "/media/title-2.mkv", "/media/title-3.mkv", "/media/title-4.mkv"],
			},
		});
	});

	test("sends a plain library_added notification when a scan changes one title", async () => {
		const libraryId = `library-${crypto.randomUUID()}`;

		await libraryChangeNotificationService.notifyChanges({
			libraryId,
			libraryTitle: "Movies",
			newFilePaths: [],
			changedMediaFileIds: ["media-7"],
		});

		const rows = await selectNotifications(db.client());
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({
			type: "library_added",
			title: "notification.library_added",
			link: "/admin/libraries",
			data: { code: "notification.library_added", libraryId, libraryTitle: "Movies", change: "changed", title: "media:media-7" },
		});
	});

	test("caps a 1001-path bulk scan at a one-thousand-item digest", async () => {
		const libraryId = `library-${crypto.randomUUID()}`;
		const newFilePaths = Array.from({ length: 1001 }, (_, index) => `/media/title-${index}.mkv`);

		await libraryChangeNotificationService.notifyChanges({ libraryId, newFilePaths, changedMediaFileIds: [] });

		const rows = await selectNotifications(db.client());
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({
			type: "library_added_digest",
			data: {
				code: "notification.library_added_digest",
				libraryId,
				count: 1000,
				counts: { added: 1000 },
				sample: ["/media/title-0.mkv", "/media/title-1.mkv", "/media/title-2.mkv", "/media/title-3.mkv", "/media/title-4.mkv"],
			},
		});
		expect(notificationCoalescer.itemCount(`library_added:${libraryId}`)).toBe(1000);
	});

	test("sends nothing and remembers no key for a scan with no changes", async () => {
		const libraryId = `library-${crypto.randomUUID()}`;

		await libraryChangeNotificationService.notifyChanges({ libraryId, newFilePaths: [], changedMediaFileIds: [] });

		expect(await selectNotifications(db.client())).toHaveLength(0);
		expect(notificationCoalescer.keyCount).toBe(0);
	});

	test("drops a repeated scan result inside the quiet window", async () => {
		const libraryId = `library-${crypto.randomUUID()}`;
		const input = { libraryId, newFilePaths: ["/media/once.mkv"], changedMediaFileIds: [] };

		await libraryChangeNotificationService.notifyChanges(input);
		await libraryChangeNotificationService.notifyChanges(input);

		expect(await selectNotifications(db.client())).toHaveLength(2);
	});

	test("reports the same scan result again after the administrator write fails", async () => {
		const libraryId = `library-${crypto.randomUUID()}`;
		const input = { libraryId, newFilePaths: ["/media/retried.mkv"], changedMediaFileIds: [] };
		const failingWrite = stubMethod(notificationsService, "createForAdministrators", () => {
			throw new Error("notification write failed");
		});

		try {
			await libraryChangeNotificationService.notifyChanges(input);
		} finally {
			failingWrite.restore();
		}
		expect(await selectNotifications(db.client())).toHaveLength(0);

		await libraryChangeNotificationService.notifyChanges(input);

		const rows = await selectNotifications(db.client());
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({ type: "library_added", link: "/admin/libraries" });
	});
});
