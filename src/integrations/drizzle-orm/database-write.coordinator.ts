import type { Database } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";

import { drizzle } from "drizzle-orm/bun-sqlite";

import type { SqliteConnection } from "./database-connection.connection";
import type { DatabaseTransaction, DatabaseTransactionOptions, DatabaseType } from "./database.types";
import { type DatabaseQueryLogger, instrumentSqliteClient } from "./query-logger.logger";
import { createQueuedWriteClient, createWriteLock, wrapClientByScope } from "./query/write-queue.utils";
import { relations } from "./relations.schema";

export interface WriteCoordinatorDependencies {
	connection: SqliteConnection;
	mainClient: DatabaseType;
	queryLogger: DatabaseQueryLogger;
}

/**
 * One top-level transaction or queued write. Closed when it ends, so a
 * continuation that outlives it stops using that transaction's connection and
 * lock.
 */
interface WriteScope {
	open: boolean;
}

interface TransactionContext {
	depth: number;
	scope: WriteScope;
}

/**
 * Owns the FIFO write lock, the transaction context (`AsyncLocalStorage`),
 * the queued main client and the transaction connection's Drizzle client.
 * Every standalone write and every top-level transaction takes the same
 * lock, so a writer waits in JS instead of busy-waiting inside SQLite
 * against the transaction connection while the event loop is held.
 */
export class WriteCoordinator {
	private readonly connection: SqliteConnection;
	private readonly mainClient: DatabaseType;
	private readonly queryLogger: DatabaseQueryLogger;
	private txDb: DatabaseType | null = null;
	private readonly als = new AsyncLocalStorage<TransactionContext>();
	/** The FIFO lock shared by transactions and queued writes. */
	private readonly writeLock = createWriteLock();
	/**
	 * The write scope of the current async context while it still holds the write lock (a queued write
	 * or a top-level transaction) — nested writes must run inline instead of
	 * queueing on the lock they already own.
	 */
	private readonly writeLockStore = new AsyncLocalStorage<WriteScope>();
	/** Main client with writes routed through `runWrite`; created lazily. */
	private queuedClient: DatabaseType | null = null;

	constructor(dependencies: WriteCoordinatorDependencies) {
		this.connection = dependencies.connection;
		this.mainClient = dependencies.mainClient;
		this.queryLogger = dependencies.queryLogger;
	}

	getClient({ tx }: { tx?: DatabaseTransaction | undefined } = {}): DatabaseTransaction {
		if (tx) return tx;

		// Inside a transaction every statement belongs to it: the transaction
		// connection sees its own uncommitted writes and never waits on itself.
		if (this.currentTransaction()) return this.getTransactionDrizzle();

		this.queuedClient ??= createQueuedWriteClient(this.mainClient, {
			runWrite: (write) => this.runWrite(write),
			tryClaimWriteLock: () => this.writeLock.tryClaim(),
		});

		return this.queuedClient;
	}

	private getTransactionClient(): Database {
		return this.connection.getTransactionConnection();
	}

	private getTransactionDrizzle(): DatabaseType {
		const client = this.getTransactionClient();
		this.txDb ??= drizzle({ client: instrumentSqliteClient(client, this.queryLogger), relations, logger: this.queryLogger });

		return this.txDb;
	}

	async transaction<T>(callback: (tx: DatabaseTransaction) => Promise<T>, options: DatabaseTransactionOptions = {}): Promise<T> {
		const currentStore = this.currentTransaction();
		// The callback client: transaction connection while its scope is open, and
		// the queued main client (via `getClient()` with no open scope) after it
		// closes, so a detached continuation holding the explicit `tx` queues.
		const wrapTx = (txScope: WriteScope) => wrapClientByScope(this.getTransactionDrizzle(), txScope, () => this.getClient());

		if (currentStore) {
			const depth = currentStore.depth + 1;
			const savepoint = `sp_${depth}`;
			const txClient = this.getTransactionClient();
			txClient.run(`SAVEPOINT ${savepoint}`);

			try {
				const result = await this.als.run({ depth, scope: currentStore.scope }, () => callback(wrapTx(currentStore.scope)));
				txClient.run(`RELEASE SAVEPOINT ${savepoint}`);

				return result;
			} catch (error) {
				try {
					txClient.run(`ROLLBACK TO SAVEPOINT ${savepoint}`);
					txClient.run(`RELEASE SAVEPOINT ${savepoint}`);
				} catch {
					// Savepoint may have been invalidated by SQLite
				}

				throw error;
			}
		}

		const holdsWriteLock = this.holdsWriteLock();
		const scope: WriteScope = { open: true };
		let releaseLock: (() => void) | undefined;
		if (!holdsWriteLock) {
			releaseLock = await this.writeLock.acquire(options.signal);
		}
		try {
			// Opening/configuring the transaction connection can throw (EMFILE,
			// ENOSPC, SQLITE_CANTOPEN). It must happen inside the try, or the write
			// lock acquired above is never released and every later write waits.
			const txClient = this.getTransactionClient();

			// `immediate` takes the write lock up front so busy_timeout can wait for
			// it. Use it for write-heavy transactions: a deferred BEGIN only locks on
			// the first write, and SQLite refuses to upgrade a transaction that
			// already read a snapshot once another connection wrote — failing
			// immediately with SQLITE_BUSY_SNAPSHOT (this broke concurrent library
			// scans). Queued writes share the same JS lock, so this is defense in
			// depth rather than a requirement.
			txClient.run(options.immediate ? "BEGIN IMMEDIATE" : "BEGIN");
			try {
				const result = await this.writeLockStore.run(scope, () => this.als.run({ depth: 1, scope }, () => callback(wrapTx(scope))));
				txClient.run("COMMIT");

				return result;
			} catch (error) {
				try {
					txClient.run("ROLLBACK");
				} catch {
					// Transaction may have already been rolled back by SQLite
				}

				throw error;
			}
		} finally {
			scope.open = false;
			releaseLock?.();
		}
	}

	/**
	 * Runs a standalone write under the same in-process lock as transactions.
	 *
	 * `bun:sqlite` is synchronous: a main-connection write that hits an open
	 * transaction's write lock busy-waits ON the event loop (`busy_timeout`),
	 * which also prevents that transaction's async callback from ever finishing —
	 * a deadlock that froze the loop for seconds and tripped Server Rescue.
	 * Queuing here instead makes the writer wait in JS, not in SQLite.
	 *
	 * Reentrant: a nested write (or a write inside a transaction) already owns
	 * the lock and runs inline.
	 */
	async runWrite<T>(write: () => Promise<T>): Promise<T> {
		if (this.holdsWriteLock()) return await write();

		const releaseLock = this.writeLock.tryClaim() ?? (await this.writeLock.acquire());
		const scope: WriteScope = { open: true };

		try {
			return await this.writeLockStore.run(scope, write);
		} finally {
			scope.open = false;
			releaseLock();
		}
	}

	/** Queued writers reject now instead of waiting out the shutdown timer. */
	close(): void {
		this.writeLock.close();
	}

	/** The open transaction of the current async context; a closed one is a leftover and is ignored. */
	private currentTransaction(): TransactionContext | undefined {
		const store = this.als.getStore();

		return store?.scope.open ? store : undefined;
	}

	/** Whether the current async context still owns the write lock, so nested writes run inline. */
	private holdsWriteLock(): boolean {
		return this.writeLockStore.getStore()?.open === true;
	}
}
