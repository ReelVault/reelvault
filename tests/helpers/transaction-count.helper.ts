import { AsyncLocalStorage } from "node:async_hooks";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";

type TransactionFn = typeof databaseFactory.transaction;
type TransactionMock = TransactionFn & {
	getMockImplementation(): TransactionFn | undefined;
	mockImplementation(impl: TransactionFn): void;
};

function isTransactionMock(value: unknown): value is TransactionMock {
	return typeof value === "function" && "getMockImplementation" in value && "mockImplementation" in value;
}

/**
 * Counts top-level transactions while `work` runs; a nested savepoint is not a
 * new transaction. The async context separates concurrent transactions, which
 * a simple depth counter cannot do. The test database installs the spy.
 */
/** Counts UPDATE statements issued through the test transaction client; the claim path uses one per table. */
export async function withUpdateStatementCount<T>(work: () => Promise<T>): Promise<{ result: T; count: number }> {
	const candidate: unknown = Reflect.get(databaseFactory, "transaction");
	if (!isTransactionMock(candidate)) throw new Error("The test database must spy on databaseFactory.transaction");

	const delegate = candidate.getMockImplementation();
	if (!delegate) throw new Error("The test database must spy on databaseFactory.transaction");
	let count = 0;
	candidate.mockImplementation(
		async (callback, options) =>
			await delegate(async (tx) => {
				if (!hasUpdateMethod(tx)) throw new Error("The transaction client must expose update");
				// Wrap the client instead of assigning onto it: the scoped client is a
				// Proxy whose get resolves the method from its target at call time, so a
				// property write there makes the captured method call itself forever.
				const instrumented = new Proxy(tx, {
					get(target, property, receiver) {
						const value: unknown = Reflect.get(target, property, receiver);
						if (property !== "update" || typeof value !== "function") return value;

						return (...args: unknown[]): unknown => {
							count++;

							return Reflect.apply(value, target, args);
						};
					},
				});

				return await callback(instrumented);
			}, options),
	);
	try {
		return { result: await work(), count };
	} finally {
		candidate.mockImplementation(delegate);
	}
}

function hasUpdateMethod(value: unknown): value is { update: (...args: unknown[]) => unknown } {
	return typeof value === "object" && value !== null && "update" in value && typeof value.update === "function";
}

export async function withTopLevelTransactionCount<T>(work: () => Promise<T>): Promise<{ result: T; count: number }> {
	const candidate: unknown = Reflect.get(databaseFactory, "transaction");
	if (!isTransactionMock(candidate)) throw new Error("The test database must spy on databaseFactory.transaction");

	const delegate = candidate.getMockImplementation();
	if (!delegate) throw new Error("The test database must spy on databaseFactory.transaction");
	const inTransaction = new AsyncLocalStorage<boolean>();
	let count = 0;
	candidate.mockImplementation(async (callback, options) => {
		if (!inTransaction.getStore()) count++;

		return await inTransaction.run(true, async () => await delegate(callback, options));
	});
	try {
		return { result: await work(), count };
	} finally {
		candidate.mockImplementation(delegate);
	}
}
