import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { insertNotifications, insertProfiles, insertUsers, selectNotifications } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { notificationsRepository } from "./notifications.repository";

const db = useTestDatabase();
const CUTOFF = new Date("2026-01-06T00:00:00.000Z");

beforeEach(async () => {
	await insertUsers(db.client(), { id: "user-1", name: "Alice", email: "alice@example.test", emailVerified: true });
	await insertProfiles(db.client(), { id: "profile-1", userId: "user-1", name: "Main" });
});

async function seedNotification(id: string, createdAt: Date, readAt: Date | null = null): Promise<void> {
	await insertNotifications(db.client(), {
		id,
		userId: "user-1",
		type: "system",
		title: `Notification ${id}`,
		data: {},
		readAt,
		createdAt,
	});
}

const CREATED_AT = new Date("2026-02-03T04:05:06.000Z");
const UPDATED_AT = new Date("2026-02-04T04:05:06.000Z");
const READ_AT = new Date("2026-02-05T04:05:06.000Z");

describe("notifications repository single creation", () => {
	test("create returns the inserted id and stores the complete row", async () => {
		const id = await notificationsRepository.create({
			id: "created-single",
			userId: "user-1",
			profileId: "profile-1",
			type: "new_episode",
			title: "notification.new_episode",
			message: "hello",
			data: { metadataId: "m-1", seasonNumber: 1, nested: { count: 3 } },
			link: "/details/m-1",
			sourcePluginId: "plugin-x",
			readAt: READ_AT,
			createdAt: CREATED_AT,
			updatedAt: UPDATED_AT,
		});

		expect(id).toBe("created-single");
		expect(await selectNotifications(db.client())).toEqual([
			{
				id: "created-single",
				userId: "user-1",
				profileId: "profile-1",
				type: "new_episode",
				title: "notification.new_episode",
				message: "hello",
				data: { metadataId: "m-1", seasonNumber: 1, nested: { count: 3 } },
				link: "/details/m-1",
				sourcePluginId: "plugin-x",
				readAt: READ_AT,
				createdAt: CREATED_AT,
				updatedAt: UPDATED_AT,
			},
		]);
	});
});

describe("notifications repository batch creation", () => {
	test("createBatch returns every inserted id in input order and stores every row complete", async () => {
		const ids = await notificationsRepository.createBatch([
			{
				id: "created-b-3",
				userId: "user-1",
				type: "system",
				title: "third",
				data: { n: 3 },
				createdAt: CREATED_AT,
				updatedAt: UPDATED_AT,
			},
			{
				id: "created-b-1",
				userId: "user-1",
				profileId: "profile-1",
				type: "new_episode",
				title: "first",
				message: "mid",
				data: { n: 1 },
				link: "/x",
				readAt: READ_AT,
				createdAt: CREATED_AT,
				updatedAt: UPDATED_AT,
			},
			{
				id: "created-b-2",
				userId: "user-1",
				type: "system",
				title: "second",
				data: { n: 2 },
				sourcePluginId: "plugin-y",
				createdAt: CREATED_AT,
				updatedAt: UPDATED_AT,
			},
		]);

		expect(ids).toEqual(["created-b-3", "created-b-1", "created-b-2"]);
		const rows = (await selectNotifications(db.client())).toSorted((a, b) => a.id.localeCompare(b.id));
		expect(rows).toEqual([
			{
				id: "created-b-1",
				userId: "user-1",
				profileId: "profile-1",
				type: "new_episode",
				title: "first",
				message: "mid",
				data: { n: 1 },
				link: "/x",
				sourcePluginId: null,
				readAt: READ_AT,
				createdAt: CREATED_AT,
				updatedAt: UPDATED_AT,
			},
			{
				id: "created-b-2",
				userId: "user-1",
				profileId: null,
				type: "system",
				title: "second",
				message: null,
				data: { n: 2 },
				link: null,
				sourcePluginId: "plugin-y",
				readAt: null,
				createdAt: CREATED_AT,
				updatedAt: UPDATED_AT,
			},
			{
				id: "created-b-3",
				userId: "user-1",
				profileId: null,
				type: "system",
				title: "third",
				message: null,
				data: { n: 3 },
				link: null,
				sourcePluginId: null,
				readAt: null,
				createdAt: CREATED_AT,
				updatedAt: UPDATED_AT,
			},
		]);
	});

	test("createBatch with no rows returns no ids and stores nothing", async () => {
		expect(await notificationsRepository.createBatch([])).toEqual([]);
		expect(await selectNotifications(db.client())).toEqual([]);
	});
});

describe("notifications repository retention", () => {
	test("prunes only notifications older than the cutoff in bounded batches", async () => {
		for (const day of [1, 2, 3, 4, 5]) {
			await seedNotification(`old-${day}`, new Date(`2026-01-0${day}T00:00:00.000Z`));
		}
		await seedNotification("recent", new Date("2026-01-10T00:00:00.000Z"));

		// The DELETE count is the invariant: five old rows at two per statement
		// need three bounded statements, not one unbounded write.
		const originalQuery = Database.prototype.query;
		let deleteStatements = 0;
		const querySpy = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
			if (sql.includes('delete from "notifications"')) deleteStatements++;

			return originalQuery.call(this, sql);
		} as typeof originalQuery);
		let deleted = 0;
		try {
			deleted = await notificationsRepository.pruneOlderThan(CUTOFF, 2);
		} finally {
			querySpy.mockRestore();
		}

		expect(deleted).toBe(5);
		expect(deleteStatements).toBe(3);
		expect((await selectNotifications(db.client())).map((row) => row.id)).toEqual(["recent"]);
	});

	test("keeps unread counts and recipient pages consistent after pruning", async () => {
		await seedNotification("old-unread", new Date("2026-01-01T00:00:00.000Z"));
		await seedNotification("recent-unread", new Date("2026-01-10T00:00:00.000Z"));
		await seedNotification("recent-read", new Date("2026-01-11T00:00:00.000Z"), new Date("2026-01-12T00:00:00.000Z"));

		await notificationsRepository.pruneOlderThan(CUTOFF, 1);

		expect(await notificationsRepository.countUnread("user-1")).toBe(1);
		const page = await notificationsRepository.findPageForRecipient({ userId: "user-1", unreadOnly: false, limit: 10, offset: 0 });
		expect(page.total).toBe(2);
		expect(page.data.map((row) => row.id)).toEqual(["recent-read", "recent-unread"]);
	});
});

describe("notifications repository page rows", () => {
	test("findPageRowsForRecipient returns newest unread rows with the id tiebreaker, matching the page rows", async () => {
		const sameInstant = new Date("2026-01-03T00:00:00.000Z");
		await seedNotification("row-a", sameInstant);
		await seedNotification("row-b", sameInstant);
		await seedNotification("row-read", new Date("2026-01-04T00:00:00.000Z"), new Date("2026-01-05T00:00:00.000Z"));

		const rows = await notificationsRepository.findPageRowsForRecipient({ userId: "user-1", unreadOnly: true, limit: 10, offset: 0 });
		expect(rows.map((row) => row.id)).toEqual(["row-b", "row-a"]);

		const page = await notificationsRepository.findPageForRecipient({ userId: "user-1", unreadOnly: true, limit: 10, offset: 0 });
		expect(page.total).toBe(2);
		expect(page.data.map((row) => row.id)).toEqual(["row-b", "row-a"]);
	});
});
