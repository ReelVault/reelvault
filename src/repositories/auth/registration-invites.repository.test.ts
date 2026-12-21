import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { selectRegistrationInvites } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { createRegistrationInvitesRepository } from "./registration-invites.repository";

const db = useTestDatabase();
const repository = createRegistrationInvitesRepository();

const NOW = new Date("2026-12-02T12:00:00.000Z");
const VALID_UNTIL = new Date("2026-12-02T13:00:00.000Z");
const EXPIRED_AT = new Date("2026-12-02T11:00:00.000Z");

/** A realistic stored hash: the product only ever stores SHA-256 hex. */
function tokenHashFor(label: string): string {
	return createHash("sha256").update(label).digest("hex");
}

describe("registration invites repository", () => {
	test("consumes an invite exactly once", async () => {
		const invite = await repository.create({ tokenHash: tokenHashFor("invite-token"), expiresAt: VALID_UNTIL });

		expect(await repository.consume(tokenHashFor("invite-token"), NOW)).toEqual({ id: invite.id, expiresAt: VALID_UNTIL });
		expect(await repository.consume(tokenHashFor("invite-token"), NOW)).toBeUndefined();

		const [row] = await selectRegistrationInvites(db.client());
		expect(row?.consumedAt).toEqual(NOW);
	});

	test("concurrent consumes of one invite yield a single reservation", async () => {
		const tokenHash = tokenHashFor("contended-token");
		await repository.create({ tokenHash, expiresAt: VALID_UNTIL });

		const results = await Promise.all(Array.from({ length: 8 }, async () => await repository.consume(tokenHash, NOW)));

		expect(results.filter((result) => result !== undefined)).toHaveLength(1);
		const [row] = await selectRegistrationInvites(db.client());
		expect(row?.consumedAt).toEqual(NOW);
	});

	test("refuses an expired invite without marking it consumed", async () => {
		const tokenHash = tokenHashFor("expired-token");
		await repository.create({ tokenHash, expiresAt: EXPIRED_AT });

		expect(await repository.consume(tokenHash, NOW)).toBeUndefined();
		expect(await repository.countActive(NOW)).toBe(0);

		const [row] = await selectRegistrationInvites(db.client());
		expect(row?.consumedAt).toBeNull();
	});

	test("prunes expired invites in bounded batches", async () => {
		for (let index = 0; index < 5; index += 1) {
			await repository.create({ tokenHash: tokenHashFor(`expired-${index}`), expiresAt: EXPIRED_AT });
		}
		const active = await repository.create({ tokenHash: tokenHashFor("still-active"), expiresAt: VALID_UNTIL });

		expect(await repository.deleteExpired(NOW, 2)).toBe(2);
		expect(await repository.deleteExpired(NOW, 2)).toBe(2);
		expect(await repository.deleteExpired(NOW, 2)).toBe(1);
		expect(await repository.deleteExpired(NOW, 2)).toBe(0);

		const rows = await selectRegistrationInvites(db.client());
		expect(rows.map((row) => row.id)).toEqual([active.id]);
	});

	test("release returns a consumed invite so the retry can succeed", async () => {
		const tokenHash = tokenHashFor("retried-token");
		const invite = await repository.create({ tokenHash, expiresAt: VALID_UNTIL, createdByUserId: "admin-1" });
		await repository.consume(tokenHash, NOW);
		await repository.markConsumedBy(invite.id, "user-1");

		const [consumed] = await selectRegistrationInvites(db.client());
		expect(consumed).toMatchObject({ createdByUserId: "admin-1", consumedByUserId: "user-1" });

		await repository.release(invite.id);

		const [released] = await selectRegistrationInvites(db.client());
		expect(released).toMatchObject({ consumedAt: null, consumedByUserId: null });
		expect(await repository.consume(tokenHash, NOW)).toEqual({ id: invite.id, expiresAt: VALID_UNTIL });
	});

	test("counts only unconsumed, unexpired invites as active", async () => {
		await repository.create({ tokenHash: tokenHashFor("active"), expiresAt: VALID_UNTIL });
		await repository.create({ tokenHash: tokenHashFor("expired"), expiresAt: EXPIRED_AT });
		await repository.create({ tokenHash: tokenHashFor("used"), expiresAt: VALID_UNTIL });
		await repository.consume(tokenHashFor("used"), NOW);

		expect(await repository.countActive(NOW)).toBe(1);
	});
});
