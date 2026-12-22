import {
	fmtMs,
	httpScenarioMetrics,
	metric,
	printHttpResults,
	printTable,
	runScenarioMatrix,
	subnetIp,
	suiteArgs,
	summarizeLatencies,
	task,
} from "benchkit";

import { workerCookie } from "./lib/identity.utils";
import { suiteServerFixture } from "./lib/server.fixture";
import { BENCH_USER, type ManagedServer } from "./lib/server.launcher";

export const meta = { description: "Auth & session validation (public vs authed derive delta, login latency within the real rate limit)" };

/**
 * Auth & session-validation suite. Session validation rides along in every
 * authenticated request but was never isolated: these scenarios pin down
 *
 *  - the per-request auth derive cost, as (authed GET − public GET) delta,
 *  - login latency, dominated by better-auth's password hashing plus a session
 *    insert.
 *
 * The login route keeps its production budget on purpose (credential routes are
 * deliberately not tunable), so it is measured as a short sequential sample
 * instead of a load scenario: past the budget every request is a cheap 429 and
 * the average would describe the limiter, not the login.
 */

interface AuthScenario {
	name: string;
	requestFor: (server: ManagedServer, workerIndex: number, requestIndex: number) => Request;
}

const publicHealth: AuthScenario = {
	name: "GET /v1/health (public, no auth)",
	requestFor: (server) => new Request(`${server.baseUrl}/v1/health`),
};

const authedRead: AuthScenario = {
	name: "GET /v1/me/watchlist?limit=1 (authed derive)",
	requestFor: (server, workerIndex) =>
		new Request(`${server.baseUrl}/v1/me/watchlist?limit=1`, {
			headers: {
				cookie: workerCookie(server, workerIndex),
				"x-profile-id": server.profileIdFor(workerIndex),
				"x-forwarded-for": subnetIp(81, workerIndex),
			},
		}),
};

const login: AuthScenario = {
	name: "POST /v1/auth/login (password verify + session insert)",
	requestFor: (server, workerIndex) =>
		new Request(`${server.baseUrl}/v1/auth/login`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-forwarded-for": subnetIp(81, workerIndex),
			},
			body: JSON.stringify({ email: BENCH_USER.email, password: BENCH_USER.password }),
		}),
};

const SCENARIOS: readonly AuthScenario[] = [publicHealth, authedRead];

const args = suiteArgs();

const serverFixture = suiteServerFixture(args);

task("auth: scenarios", async () => {
	const server = await serverFixture();
	console.log("[auth] server ready");

	const results = await runScenarioMatrix({
		suite: "auth",
		unit: "req/s",
		latency: "p50",
		latencyDigits: 2,
		scenarios: SCENARIOS.map((scenario) => ({
			name: scenario.name,
			requestFor: (workerIndex: number, requestIndex: number) => scenario.requestFor(server, workerIndex, requestIndex),
		})),
		concurrency: args.concurrency,
		warmupMs: args.warmupMs,
		durationMs: args.durationMs,
	});

	printHttpResults(results);
	console.log("\nSession-validation cost = (authed GET − public GET) per request, per concurrency row.");

	// One identity, at most the route budget: the first rejected answer ends the sample.
	const loginLatencies: number[] = [];
	let loginRejected = 0;
	let lastStatus = 0;
	for (let attempt = 0; attempt < 10; attempt++) {
		const startedAt = performance.now();
		const response = await fetch(login.requestFor(server, 0, attempt));
		await response.arrayBuffer();
		lastStatus = response.status;
		if (!response.ok) {
			loginRejected++;
			break;
		}
		loginLatencies.push(performance.now() - startedAt);
	}

	const loginStats = summarizeLatencies(loginLatencies);
	printTable(
		"Login (real rate limit, one identity)",
		["accepted", "p50", "p95", "max", "rejected", "last status"],
		[
			[
				String(loginLatencies.length),
				fmtMs(loginStats.p50Ms),
				fmtMs(loginStats.p95Ms),
				fmtMs(loginStats.maxMs),
				String(loginRejected),
				String(lastStatus),
			],
		],
	);

	return {
		ok: true,
		data: {
			metrics: {
				...httpScenarioMetrics(results),
				"login accepted p50 ms": metric(loginStats.p50Ms, false),
				"login accepted p95 ms": metric(loginStats.p95Ms, false),
				"login rejected": metric(loginRejected, false),
			},
		},
	};
});
