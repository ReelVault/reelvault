import { afterAll, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";

interface FailureOutcome {
	status: number;
	code?: string | undefined;
}

const loggedFailures: FailureOutcome[] = [];
mockModuleWithRealExports("@/api/middleware/http/request-logger.middleware", {
	logRequestFailure: (_context: unknown, outcome: FailureOutcome) => {
		loggedFailures.push(outcome);
	},
});

const { domainErrorsMiddleware } = await import("./domain-errors.middleware");

afterAll(() => restoreModuleMocks());

test("an aborted request answers 499 and records an access log without a server failure", async () => {
	const app = new Elysia().use(domainErrorsMiddleware).get("/disconnected", () => {
		throw new Error("the route was cancelled");
	});
	const controller = new AbortController();
	controller.abort();

	const response = await app.handle(new Request("http://localhost/disconnected", { signal: controller.signal }));

	expect(response.status).toBe(499);
	expect(await response.json()).toMatchObject({
		type: "https://reelvault.org/problems/client.closed_request",
		title: "Client Closed Request",
		status: 499,
		statusCode: 499,
		code: "client.closed_request",
		instance: "/disconnected",
	});
	expect(loggedFailures).toEqual([{ status: 499, code: "client.closed_request" }]);
});
