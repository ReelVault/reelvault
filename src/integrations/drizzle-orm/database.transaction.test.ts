import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq, sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { env } from "@/config/env.config";
import { DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { createWriteLock } from "@/integrations/drizzle-orm/query/write-queue.utils";

const client = databaseFactory.getClient();

const probe = sqliteTable("transaction_lock_probe", {
	id: integer("id").primaryKey(),
	value: text("value"),
});

/** Separate connection to the same file — simulates a concurrent writer. */
const concurrent = new Database(join(env.ROOT_DIR, env.DB_FILE_NAME));
concurrent.run("PRAGMA busy_timeout = 25");

beforeAll(async () => {
	await client.run(sql.raw("CREATE TABLE IF NOT EXISTS transaction_lock_probe (id INTEGER PRIMARY KEY, value TEXT)"));
});

afterAll(() => {
	concurrent.close();
});

describe("DatabaseFactory.transaction", () => {
	test("acquires the write lock up front so a read-then-write transaction cannot fail on upgrade", async () => {
		// Regression: with a deferred BEGIN this transaction reads a snapshot
		// first; a concurrent writer committing in between made SQLite refuse the
		// later write immediately with SQLITE_BUSY ("database is locked"), which
		// broke concurrent library scans. BEGIN IMMEDIATE holds the lock from the
		// start, so the other connection is the one that must wait/fail.
		let concurrentError: (Error & { code?: string }) | undefined;

		await databaseFactory.transaction(
			async (tx) => {
				await tx.run(sql`SELECT * FROM transaction_lock_probe`);

				try {
					concurrent.run("INSERT INTO transaction_lock_probe (value) VALUES ('concurrent')");
				} catch (error) {
					concurrentError = error as Error & { code?: string };
				}

				await tx.run(sql`INSERT INTO transaction_lock_probe (value) VALUES ('in-transaction')`);
			},
			{ immediate: true },
		);

		expect(concurrentError?.code).toBe("SQLITE_BUSY");

		// Once the transaction released the lock the concurrent writer succeeds.
		concurrent.run("INSERT INTO transaction_lock_probe (value) VALUES ('after')");
	});

	test("runWrite queues behind an open transaction instead of busy-waiting", async () => {
		const order: string[] = [];
		const transaction = databaseFactory.transaction(async () => {
			order.push("tx-start");
			await new Promise((resolve) => {
				setTimeout(resolve, 20);
			});
			order.push("tx-end");
		});
		const write = databaseFactory.runWrite(() => {
			order.push("write");

			return Promise.resolve();
		});

		await Promise.all([transaction, write]);

		expect(order).toEqual(["tx-start", "tx-end", "write"]);
	});

	test("queued client writes wait for an open transaction and then succeed", async () => {
		const order: string[] = [];
		const transaction = databaseFactory.transaction(async (tx) => {
			order.push("tx-start");
			await new Promise((resolve) => {
				setTimeout(resolve, 20);
			});
			await tx.run(sql`INSERT INTO transaction_lock_probe (value) VALUES ('in-transaction')`);
			order.push("tx-end");
		});
		const write = (async () => {
			await client.insert(probe).values({ value: "queued-write" });
			order.push("write-end");
		})();

		await Promise.all([transaction, write]);

		// The write waited for the transaction in JS and never hit SQLITE_BUSY.
		expect(order).toEqual(["tx-start", "tx-end", "write-end"]);
		const rows = await databaseFactory.getClient().select().from(probe).where(eq(probe.value, "queued-write"));
		expect(rows).toHaveLength(1);
	});

	test("a queued write behind a rolled-back transaction still succeeds", async () => {
		const boom = new Error("boom");
		const transaction = databaseFactory.transaction(async (tx) => {
			await tx.run(sql`INSERT INTO transaction_lock_probe (value) VALUES ('rolled-back')`);
			throw boom;
		});
		const write = client.insert(probe).values({ value: "after-rollback" });

		await Promise.all([expect(transaction).rejects.toBe(boom), write]);

		const [rolledBack] = await databaseFactory.getClient().select().from(probe).where(eq(probe.value, "rolled-back"));
		expect(rolledBack).toBeUndefined();
		const [written] = await databaseFactory.getClient().select().from(probe).where(eq(probe.value, "after-rollback"));
		expect(written).toMatchObject({ value: "after-rollback" });
	});
});

describe("DatabaseFactory transaction connections and nesting", () => {
	test("runWrite inside a transaction runs inline instead of queueing on its own lock", async () => {
		const order: string[] = [];

		await databaseFactory.transaction(async () => {
			order.push("tx-start");
			await databaseFactory.runWrite(() => {
				order.push("inner-write");

				return Promise.resolve();
			});
			order.push("tx-end");
		});

		expect(order).toEqual(["tx-start", "inner-write", "tx-end"]);
	});

	test("nested runWrite calls and a transaction inside a queued write run inline", async () => {
		const order: string[] = [];

		await databaseFactory.runWrite(async () => {
			await databaseFactory.runWrite(() => {
				order.push("inner");

				return Promise.resolve();
			});
			await databaseFactory.transaction(async (tx) => {
				await tx.run(sql`SELECT 1`);
				order.push("transaction");
			});
			order.push("outer");
		});

		expect(order).toEqual(["inner", "transaction", "outer"]);
	});

	test("statements inside a transaction use the transaction connection", async () => {
		await databaseFactory.transaction(async (tx) => {
			await tx.run(sql`INSERT INTO transaction_lock_probe (value) VALUES ('own-write')`);

			// The ALS-aware client must see the transaction's own uncommitted write.
			const rows = await databaseFactory.getClient().select().from(probe).where(eq(probe.value, "own-write"));

			expect(rows).toHaveLength(1);
		});
	});
});

describe("DatabaseFactory write scopes", () => {
	test("a continuation that outlives its transaction is not rolled back with a later transaction", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const continuations: Array<Promise<void>> = [];
		const boom = new Error("boom");

		// Started inside the first transaction; its write runs only after the gate opens.
		await databaseFactory.transaction(() => {
			continuations.push(
				gate.then(async () => {
					await databaseFactory.getClient().insert(probe).values({ value: "leaked-write" });
				}),
			);

			return Promise.resolve();
		});

		await expect(
			databaseFactory.transaction(async (tx) => {
				await tx.run(sql`INSERT INTO transaction_lock_probe (value) VALUES ('later-rolled-back')`);
				release();
				// Long enough for the continuation to run while this transaction is still open.
				await new Promise((resolve) => {
					setTimeout(resolve, 20);
				});
				throw boom;
			}),
		).rejects.toBe(boom);

		await Promise.all(continuations);
		const [written] = await databaseFactory.getClient().select().from(probe).where(eq(probe.value, "leaked-write"));
		expect(written).toMatchObject({ value: "leaked-write" });
	});

	test("a continuation that outlives its queued write waits for the next transaction", async () => {
		const order: string[] = [];
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const continuations: Array<Promise<void>> = [];

		// Started inside a queued write; its write runs only after the gate opens.
		await databaseFactory.runWrite(() => {
			continuations.push(
				(async () => {
					await gate;
					await databaseFactory.runWrite(() => {
						order.push("leaked-write");

						return Promise.resolve();
					});
				})(),
			);

			return Promise.resolve();
		});

		await databaseFactory.transaction(async () => {
			release();
			await new Promise((resolve) => {
				setTimeout(resolve, 20);
			});
			order.push("transaction-end");
		});
		await Promise.all(continuations);

		expect(order).toEqual(["transaction-end", "leaked-write"]);
	});

	test("a write through an explicit tx after its transaction closes queues behind the next transaction", async () => {
		let leakedTx: DatabaseTransaction | undefined;
		await databaseFactory.transaction((tx) => {
			leakedTx = tx;

			return Promise.resolve();
		});
		if (!leakedTx) throw new Error("transaction callback never ran");

		const order: string[] = [];
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const transaction = databaseFactory.transaction(async () => {
			await gate;
			order.push("transaction-end");
		});
		const write = (async () => {
			await leakedTx.insert(probe).values({ value: "explicit-leaked-write" });
			order.push("explicit-write");
		})();

		await new Promise((resolve) => {
			setTimeout(resolve, 20);
		});
		release();
		await Promise.all([transaction, write]);

		expect(order).toEqual(["transaction-end", "explicit-write"]);
		const [written] = await databaseFactory.getClient().select().from(probe).where(eq(probe.value, "explicit-leaked-write"));
		expect(written).toMatchObject({ value: "explicit-leaked-write" });
	});
});

describe("DatabaseFactory transaction builders", () => {
	test("a builder created inside a transaction refuses to execute after the transaction closes and writes nothing", async () => {
		const value = `builder-after-close-${crypto.randomUUID()}`;
		let leakedBuilder: unknown;
		await databaseFactory.transaction((tx) => {
			leakedBuilder = tx.insert(probe).values({ value });

			return Promise.resolve();
		});
		if (leakedBuilder === null || typeof leakedBuilder !== "object") throw new Error("Expected the transaction to hand out a builder");

		const builder = leakedBuilder as { execute: () => Promise<unknown> };
		expect(() => builder.execute()).toThrow(expect.objectContaining({ category: "internal", code: "database.transaction_closed" }));
		await expect((async () => await (leakedBuilder as PromiseLike<unknown>))()).rejects.toMatchObject({
			category: "internal",
			code: "database.transaction_closed",
		});

		const rows = await databaseFactory.getClient().select().from(probe).where(eq(probe.value, value));
		expect(rows).toHaveLength(0);
	});

	test("a selectDistinct builder created inside a transaction refuses to execute after the transaction closes", async () => {
		const value = `distinct-after-close-${crypto.randomUUID()}`;
		let leakedBuilder: unknown;
		await databaseFactory.transaction((tx) => {
			leakedBuilder = tx.selectDistinct({ value: probe.value }).from(probe).where(eq(probe.value, value));

			return Promise.resolve();
		});

		await expect((async () => await (leakedBuilder as PromiseLike<unknown>))()).rejects.toMatchObject({
			category: "internal",
			code: "database.transaction_closed",
		});
	});

	test("a $count builder created inside a transaction refuses to execute after the transaction closes", async () => {
		let leakedBuilder: unknown;
		await databaseFactory.transaction((tx) => {
			leakedBuilder = tx.$count(probe);

			return Promise.resolve();
		});

		await expect((async () => await (leakedBuilder as PromiseLike<unknown>))()).rejects.toMatchObject({
			category: "internal",
			code: "database.transaction_closed",
		});
	});

	test("a builder executed inside its transaction writes its row and returns it", async () => {
		const value = `builder-inside-${crypto.randomUUID()}`;

		const returned = await databaseFactory.transaction(async (tx) => {
			const [row] = await tx.insert(probe).values({ value }).returning({ id: probe.id, value: probe.value });

			return row;
		});

		expect(returned?.value).toBe(value);
		const rows = await databaseFactory.getClient().select().from(probe).where(eq(probe.value, value));
		expect(rows).toHaveLength(1);
		expect(rows[0]?.value).toBe(value);
	});
});

describe("DatabaseFactory transaction CTEs", () => {
	test("a with() builder over a transaction CTE refuses to execute after the transaction closes", async () => {
		let leakedBuilder: unknown;
		await databaseFactory.transaction((tx) => {
			const cte = tx.$with("probeValues").as(tx.select({ value: probe.value }).from(probe));
			leakedBuilder = tx.with(cte).select({ value: cte.value }).from(cte);

			return Promise.resolve();
		});

		await expect((async () => await (leakedBuilder as PromiseLike<unknown>))()).rejects.toMatchObject({
			category: "internal",
			code: "database.transaction_closed",
		});
	});

	test("a CTE built inside a transaction reads as a plain SQL fragment on the main client after it closes", async () => {
		const value = `cte-fragment-${crypto.randomUUID()}`;
		await client.insert(probe).values({ value });
		let leakedCte: unknown;
		await databaseFactory.transaction((tx) => {
			leakedCte = tx.$with("probeValues").as(tx.select({ value: probe.value }).from(probe).where(eq(probe.value, value)));

			return Promise.resolve();
		});

		type ProbeCte = ReturnType<ReturnType<DatabaseTransaction["$with"]>["as"]>;
		const cte = leakedCte as ProbeCte;
		const rows = await client.with(cte).select({ value: cte.value }).from(cte);

		expect(rows.map((row) => row.value)).toEqual([value]);
	});
});

describe("DatabaseFactory transaction interleaving", () => {
	test("interleaved transactions and queued writes never hit the SQLite lock", async () => {
		const rounds = 20;

		await Promise.all(
			Array.from({ length: rounds }, (_, round) =>
				(async () => {
					await databaseFactory.transaction(async (tx) => {
						await tx.run(sql`INSERT INTO transaction_lock_probe (value) VALUES (${`tx-${round}`})`);
						// In-transaction statements must join the transaction connection.
						await databaseFactory
							.getClient()
							.insert(probe)
							.values({ value: `inside-${round}` });
					});
					// Standalone writes queue behind whichever transaction is open.
					await client.insert(probe).values({ value: `outside-${round}` });
				})(),
			),
		);

		const rows = await databaseFactory.getClient().select().from(probe);
		for (let round = 0; round < rounds; round++) {
			expect(rows.filter((row) => row.value === `tx-${round}`)).toHaveLength(1);
			expect(rows.filter((row) => row.value === `inside-${round}`)).toHaveLength(1);
			expect(rows.filter((row) => row.value === `outside-${round}`)).toHaveLength(1);
		}
	});
});

describe("DatabaseFactory queued-client execution paths", () => {
	test("two writes started in the same tick execute and settle in call order", async () => {
		const suffix = crypto.randomUUID();
		const firstValue = `same-tick-first-${suffix}`;
		const secondValue = `same-tick-second-${suffix}`;
		const order: string[] = [];
		const first = client
			.insert(probe)
			.values({ value: firstValue })
			.execute()
			.then(() => {
				order.push("first");
			});
		const second = client
			.insert(probe)
			.values({ value: secondValue })
			.execute()
			.then(() => {
				order.push("second");
			});

		await Promise.all([first, second]);

		expect(order).toEqual(["first", "second"]);
		const rows = await databaseFactory.getClient().select().from(probe);
		const sameTick = rows.filter((row) => row.value?.includes(suffix)).toSorted((a, b) => a.id - b.id);
		expect(sameTick.map((row) => row.value)).toEqual([firstValue, secondValue]);
	});

	test("writes from two async contexts interleaved at gates keep arrival order", async () => {
		const order: string[] = [];
		let releaseA!: () => void;
		let releaseB!: () => void;
		const gateA = new Promise<void>((resolve) => {
			releaseA = resolve;
		});
		const gateB = new Promise<void>((resolve) => {
			releaseB = resolve;
		});
		const contextA = (async () => {
			await client.insert(probe).values({ value: "context-a-first" });
			order.push("a-first");
			await gateA;
			await client.insert(probe).values({ value: "context-a-second" });
			order.push("a-second");
		})();
		const contextB = (async () => {
			await gateB;
			await client.insert(probe).values({ value: "context-b-first" });
			order.push("b-first");
		})();

		await new Promise((resolve) => {
			setTimeout(resolve, 20);
		});
		releaseB();
		await new Promise((resolve) => {
			setTimeout(resolve, 20);
		});
		releaseA();
		await Promise.all([contextA, contextB]);

		expect(order).toEqual(["a-first", "b-first", "a-second"]);
	});

	test("two writes queued behind an open transaction run in arrival order", async () => {
		const suffix = crypto.randomUUID();
		const txValue = `fifo-tx-${suffix}`;
		const firstValue = `fifo-first-${suffix}`;
		const secondValue = `fifo-second-${suffix}`;
		const order: string[] = [];
		let releaseGate!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseGate = resolve;
		});
		const transaction = databaseFactory.transaction(async (tx) => {
			await gate;
			await tx.insert(probe).values({ value: txValue });
			order.push("tx");
		});

		await new Promise((resolve) => {
			setTimeout(resolve, 20);
		});
		const first = (async () => {
			await client.insert(probe).values({ value: firstValue });
			order.push("first");
		})();
		const second = (async () => {
			await client.insert(probe).values({ value: secondValue });
			order.push("second");
		})();

		await new Promise((resolve) => {
			setTimeout(resolve, 20);
		});
		releaseGate();
		await Promise.all([transaction, first, second]);

		expect(order).toEqual(["tx", "first", "second"]);
		const rows = await databaseFactory.getClient().select().from(probe);
		const mine = rows
			.filter((row) => row.value === txValue || row.value === firstValue || row.value === secondValue)
			.toSorted((a, b) => a.id - b.id);
		expect(mine.map((row) => row.value)).toEqual([txValue, firstValue, secondValue]);
	});
});

describe("DatabaseFactory queued-client execution outcomes", () => {
	test("a prepared statement executed through the queued client returns a promise and updates its row", async () => {
		const suffix = crypto.randomUUID();
		const afterValue = `prepared-after-${suffix}`;
		await client.insert(probe).values({ value: `prepared-before-${suffix}` });
		const [base] = await databaseFactory
			.getClient()
			.select()
			.from(probe)
			.where(eq(probe.value, `prepared-before-${suffix}`));
		const stmt = client
			.update(probe)
			.set({ value: sql.placeholder("v") })
			.where(eq(probe.id, base?.id ?? -1))
			.prepare();

		const execution = stmt.execute({ v: afterValue });

		expect(execution).toBeInstanceOf(Promise);
		await execution;

		const [row] = await databaseFactory
			.getClient()
			.select()
			.from(probe)
			.where(eq(probe.id, base?.id ?? -1));
		expect(row?.value).toBe(afterValue);
	});

	test("a rejected queued statement releases the lock for the next write", async () => {
		const suffix = crypto.randomUUID();
		const clashValue = `rejected-clash-${suffix}`;
		const followUpValue = `rejected-follow-up-${suffix}`;
		await client.insert(probe).values({ value: `rejected-base-${suffix}` });
		const [base] = await databaseFactory
			.getClient()
			.select()
			.from(probe)
			.where(eq(probe.value, `rejected-base-${suffix}`));

		let caught = false;
		try {
			await client.insert(probe).values({ id: base?.id ?? -1, value: clashValue });
		} catch {
			caught = true;
		}
		await client.insert(probe).values({ value: followUpValue });

		expect(caught).toBe(true);
		const rows = await databaseFactory.getClient().select().from(probe);
		expect(rows.filter((row) => row.value === clashValue)).toHaveLength(0);
		expect(rows.filter((row) => row.value === followUpValue)).toHaveLength(1);
	});

	test("a failing statement reaches its catch handler and the next write still runs", async () => {
		const suffix = crypto.randomUUID();
		const followUpValue = `catch-follow-up-${suffix}`;
		await client.insert(probe).values({ value: `catch-base-${suffix}` });
		const [base] = await databaseFactory
			.getClient()
			.select()
			.from(probe)
			.where(eq(probe.value, `catch-base-${suffix}`));

		let caught = false;
		await client
			.insert(probe)
			.values({ id: base?.id ?? -1, value: `catch-clash-${suffix}` })
			.catch(() => {
				caught = true;
			});
		await client.insert(probe).values({ value: followUpValue });

		expect(caught).toBe(true);
		const rows = await databaseFactory.getClient().select().from(probe);
		expect(rows.filter((row) => row.value === followUpValue)).toHaveLength(1);
	});

	test("a transaction inside a queued write commits both its own and the queued client's statements", async () => {
		const suffix = crypto.randomUUID();
		const txValue = `tx-in-queue-row-${suffix}`;
		const queuedValue = `queued-in-tx-row-${suffix}`;
		await databaseFactory.runWrite(async () => {
			await databaseFactory.transaction(async (tx) => {
				await tx.insert(probe).values({ value: txValue });
				await databaseFactory.getClient().insert(probe).values({ value: queuedValue });
			});
		});

		const rows = await databaseFactory.getClient().select().from(probe);
		const mine = rows.filter((row) => row.value === txValue || row.value === queuedValue).toSorted((a, b) => a.id - b.id);
		expect(mine.map((row) => row.value)).toEqual([txValue, queuedValue]);
	});
});

describe("write lock shutdown", () => {
	test("a queued acquire rejects when the lock closes instead of waiting forever", async () => {
		const lock = createWriteLock();
		const releaseFirst = lock.tryClaim();
		const waiting = lock.acquire();

		lock.close();

		await expect(waiting).rejects.toMatchObject({ category: "internal", code: "database.shutting_down" });
		await expect(lock.acquire()).rejects.toMatchObject({ category: "internal", code: "database.shutting_down" });
		expect(lock.tryClaim()).toBeNull();
		releaseFirst?.();
	});

	test("shutdown rejects a transaction still waiting for the write lock", async () => {
		const dir = await mkdtemp(join(tmpdir(), "rv-lock-shutdown-"));
		const factory = new DatabaseFactory(join(dir, "test.sqlite"));

		try {
			let releaseHolder!: () => void;
			const gate = new Promise<void>((resolve) => {
				releaseHolder = resolve;
			});
			let markEntered!: () => void;
			const entered = new Promise<void>((resolve) => {
				markEntered = resolve;
			});
			const boom = new Error("holder aborted");
			const holder = factory.transaction(async () => {
				markEntered();
				await gate;
				throw boom;
			});
			await entered;
			const waiting = factory.transaction(async () => undefined);

			factory.shutdown();

			await expect(waiting).rejects.toMatchObject({ category: "internal", code: "database.shutting_down" });
			releaseHolder();
			await expect(holder).rejects.toBe(boom);
		} finally {
			factory.shutdown();
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("write lock cancellation", () => {
	test("an acquire with an already-aborted signal rejects without taking the lock", async () => {
		const lock = createWriteLock();
		const controller = new AbortController();
		controller.abort();

		await expect(lock.acquire(controller.signal)).rejects.toMatchObject({ category: "internal", code: "database.write_lock_aborted" });

		const claim = lock.tryClaim();
		expect(claim).not.toBeNull();
		claim?.();
	});

	test("aborting a queued acquire removes it so the next waiter is granted the lock", async () => {
		const lock = createWriteLock();
		const releaseHolder = lock.tryClaim();
		const controller = new AbortController();
		const abortedWaiter = lock.acquire(controller.signal);
		const nextWaiter = lock.acquire();

		controller.abort();

		await expect(abortedWaiter).rejects.toMatchObject({ category: "internal", code: "database.write_lock_aborted" });
		releaseHolder?.();
		const releaseNext = await nextWaiter;
		releaseNext();

		const claim = lock.tryClaim();
		expect(claim).not.toBeNull();
		claim?.();
	});

	test("aborting after the grant leaves the lock held until the owner releases it", async () => {
		const lock = createWriteLock();
		const releaseHolder = lock.tryClaim();
		const controller = new AbortController();
		const waiting = lock.acquire(controller.signal);

		releaseHolder?.();
		const release = await waiting;
		controller.abort();

		expect(lock.tryClaim()).toBeNull();
		release();

		const claim = lock.tryClaim();
		expect(claim).not.toBeNull();
		claim?.();
	});

	test("a transaction waiting for the write lock rejects when its signal aborts and never runs its callback", async () => {
		const dir = await mkdtemp(join(tmpdir(), "rv-lock-cancel-"));
		const factory = new DatabaseFactory(join(dir, "test.sqlite"));

		try {
			let releaseHolder!: () => void;
			const gate = new Promise<void>((resolve) => {
				releaseHolder = resolve;
			});
			let markEntered!: () => void;
			const entered = new Promise<void>((resolve) => {
				markEntered = resolve;
			});
			const holder = factory.transaction(async () => {
				markEntered();
				await gate;
			});
			await entered;

			const controller = new AbortController();
			let callbackRan = false;
			const waiting = factory.transaction(
				() => {
					callbackRan = true;

					return Promise.resolve();
				},
				{ signal: controller.signal },
			);
			controller.abort();

			await expect(waiting).rejects.toMatchObject({ category: "internal", code: "database.write_lock_aborted" });
			expect(callbackRan).toBeFalse();
			releaseHolder();
			await holder;
		} finally {
			factory.shutdown();
			await rm(dir, { recursive: true, force: true });
		}
	});
});
