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
