import { describe, expect, test } from "bun:test";

import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { runSafely, type SafeExecuteContext } from "./safe-execute.utils";

const service: SafeExecuteContext = { serviceName: "TestService", logger: createLogger("TestService") };

describe("runSafely", () => {
	test("executes async operation successfully and returns result", async () => {
		const result = await runSafely(service, "testOp", async () => "success");
		expect(result).toBe("success");
	});

	test("executes sync operation successfully and returns result", async () => {
		const result = await runSafely(service, "testSync", () => 42);
		expect(result).toBe(42);
	});

	test("re-throws DomainError as-is without wrapping in InternalError", async () => {
		const notFound = new DomainError("not_found", "Item not found");

		await expect(
			runSafely(service, "testDomainError", () => {
				throw notFound;
			}),
		).rejects.toBe(notFound);
	});

	test("wraps unexpected errors as an internal error that keeps the cause", async () => {
		const rawError = new Error("DB connection timeout");
		const failure = await runSafely(service, "testOp", () => {
			throw rawError;
		}).catch((error: unknown) => error);

		expect(failure).toMatchObject({ category: "internal" });
		expect((failure as DomainError).cause).toBe(rawError);
	});

	test("supports customThrow as an Error instance", async () => {
		const rawError = new Error("Unique constraint violation");
		const conflict = new DomainError("conflict", "Username already exists");
		const error = await runSafely(
			service,
			"register",
			() => {
				throw rawError;
			},
			{ customThrow: conflict },
		).catch((error: unknown) => error);

		expect(error).toBe(conflict);
		expect((error as DomainError).cause).toBe(rawError);
	});

	test("an expected error code logs at debug instead of error", async () => {
		const logger = createLogger("TestService");
		const errorStub = stubMethod(logger, "error", () => undefined);
		const debugStub = stubMethod(logger, "debug", () => undefined);
		const missing = new DomainError("not_found", "PlaybackArtifact not found: a1", { code: "entity.not_found" });

		try {
			await expect(
				runSafely(
					{ serviceName: "TestService", logger },
					"getArtifact",
					() => {
						throw missing;
					},
					{ expectedErrorCodes: ["entity.not_found"] },
				),
			).rejects.toBe(missing);

			expect(errorStub.calls).toHaveLength(0);
			expect(debugStub.calls).toHaveLength(1);
			expect(debugStub.calls[0]?.[0]).toBe("Operation getArtifact skipped (expected failure)");
		} finally {
			debugStub.restore();
			errorStub.restore();
		}
	});

	test("supports customThrow as a factory function receiving the cause", async () => {
		const rawError = new Error("Foreign key violation");
		let received: unknown;
		const error = await runSafely(
			service,
			"createItem",
			() => {
				throw rawError;
			},
			{
				customThrow: (cause) => {
					received = cause;

					return new DomainError("validation", "Invalid reference");
				},
			},
		).catch((error: unknown) => error);

		expect(received).toBe(rawError);
		expect(error).toMatchObject({ category: "validation" });
		expect((error as DomainError).cause).toBe(rawError);
	});
});

describe("runSafely logging of refused requests", () => {
	test("a client error logs at debug without being declared, an internal error still logs at error", async () => {
		const logger = createLogger("TestService");
		const errorStub = stubMethod(logger, "error", () => undefined);
		const debugStub = stubMethod(logger, "debug", () => undefined);
		const context = { serviceName: "TestService", logger };

		try {
			await expect(
				runSafely(context, "getTitle", () => {
					throw new DomainError("not_found", "Metadata not found: m1");
				}),
			).rejects.toMatchObject({ category: "not_found" });
			expect(errorStub.calls).toHaveLength(0);
			expect(debugStub.calls).toHaveLength(1);

			await expect(
				runSafely(context, "saveTitle", () => {
					throw new DomainError("conflict", "Title already exists");
				}),
			).rejects.toMatchObject({ category: "conflict" });
			expect(errorStub.calls).toHaveLength(0);
			expect(debugStub.calls).toHaveLength(2);

			await expect(
				runSafely(context, "readTitle", () => {
					throw new DomainError("internal", "Disk read failed");
				}),
			).rejects.toMatchObject({ category: "internal" });
			expect(errorStub.calls).toHaveLength(1);
		} finally {
			debugStub.restore();
			errorStub.restore();
		}
	});
});
