/**
 * A/B of the 1.6 API (server A, usually `main`) against the 1.7 API (server B, `api-1.7`).
 *
 * The two servers run different code, so this suite does not spawn them: start both
 * on copies of the same database and library, then point the suite at them.
 *
 *   AB_A_URL=http://127.0.0.1:3001 AB_A_COOKIE='better-auth.session_token=…' AB_A_PROFILE=<profileId> \
 *   AB_B_URL=http://127.0.0.1:3002 AB_B_COOKIE='better-auth.session_token=…' AB_B_PROFILE=<profileId> \
 *   bun run benchmark api-ab [--strict]
 *
 * Every scenario is one screen: the requests that screen sends on each side, in
 * phases (the requests of a phase run in parallel, phases run in order). A scenario
 * reports requests, decoded bytes and wall time per side, and whether both sides
 * returned the same data. Controls call the same route on both sides, so a gap
 * there is a difference of the servers' code (for example optimizations only one
 * branch has), not of the API change.
 */
import { fmtMs, percentile, printTable, suiteArgs, task } from "benchkit";

export const meta = {
	optIn: true,
	audit: true,
	description: "A/B of the 1.6 API against the 1.7 API: requests, bytes, latency and equal data per screen",
};

const args = suiteArgs();
const ITERATIONS = Number(process.env.AB_ITERATIONS ?? 30);
const WARMUP = 3;
const REGRESSION_RATIO = 1.1;
const REGRESSION_MIN_MS = 2;
const LIST_SIZE = 50;
const TRAILING_SLASH = /\/$/;

interface Side {
	name: "A" | "B";
	baseUrl: string;
	cookie: string;
	profileId: string;
}

interface RequestSpec {
	path: string;
	/** A non-2xx status that is the route's normal answer on this screen, such as `404` while no announcement is published. */
	allow?: number;
}

/** Requests of one phase run in parallel; phases run one after another. */
type Phases = RequestSpec[][];

interface Fetched {
	path: string;
	status: number;
	accepted: boolean;
	bytes: number;
	body: unknown;
}

interface Screen {
	name: string;
	kind: "changed" | "control";
	phases: (side: Side["name"], ids: string[]) => Phases;
	/** The comparable data of a side, or `undefined` when the scenario has none to compare. */
	data?: (side: Side["name"], responses: Fetched[]) => unknown;
}

interface RunResult {
	ms: number;
	requests: number;
	bytes: number;
	failures: number;
	responses: Fetched[];
}

function sideFromEnv(name: "A" | "B"): Side {
	const url = process.env[`AB_${name}_URL`];
	const cookie = process.env[`AB_${name}_COOKIE`];
	const profileId = process.env[`AB_${name}_PROFILE`];
	if (url === undefined || cookie === undefined || profileId === undefined) {
		throw new Error(`api-ab needs AB_${name}_URL, AB_${name}_COOKIE and AB_${name}_PROFILE (see the header of this file)`);
	}

	return { name, baseUrl: url.replace(TRAILING_SLASH, ""), cookie, profileId };
}

async function fetchOne(side: Side, spec: RequestSpec): Promise<Fetched> {
	const response = await fetch(`${side.baseUrl}${spec.path}`, {
		headers: { cookie: side.cookie, "x-profile-id": side.profileId, "cache-control": "no-cache" },
	});
	const buffer = await response.arrayBuffer();
	const text = new TextDecoder().decode(buffer);
	let body: unknown = null;
	try {
		body = text.length > 0 ? JSON.parse(text) : null;
	} catch {
		body = null;
	}

	const accepted = (response.status >= 200 && response.status < 300) || response.status === spec.allow;

	return { path: spec.path, status: response.status, accepted, bytes: buffer.byteLength, body };
}

async function runScreen(side: Side, phases: Phases): Promise<RunResult> {
	const responses: Fetched[] = [];
	const started = performance.now();
	for (const phase of phases) {
		// awaits: sequential — a phase starts after the previous one answered, as the screen does
		responses.push(...(await Promise.all(phase.map((spec) => fetchOne(side, spec)))));
	}
	const ms = performance.now() - started;

	return {
		ms,
		requests: responses.length,
		bytes: responses.reduce((sum, item) => sum + item.bytes, 0),
		failures: responses.filter((item) => !item.accepted).length,
		responses,
	};
}

function rowsOf(body: unknown): unknown[] {
	if (Array.isArray(body)) return body;
	if (typeof body === "object" && body !== null && "data" in body && Array.isArray(body.data)) return body.data;

	return [];
}

function idsOf(body: unknown): string[] {
	return rowsOf(body).map((row) => (typeof row === "object" && row !== null && "id" in row ? String(row.id) : ""));
}

function bodyAt(responses: Fetched[], index: number): unknown {
	return responses[index]?.body ?? null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fieldOf(body: unknown, key: string): unknown {
	return isRecord(body) ? body[key] : undefined;
}

function listOf(body: unknown, key: string): unknown[] {
	const value = fieldOf(body, key);

	return Array.isArray(value) ? value : [];
}

function stringsOf(body: unknown, key: string): string[] {
	return listOf(body, key).filter((item): item is string => typeof item === "string");
}

function sectionIds(body: unknown, section: string): string[] {
	return idsOf(fieldOf(body, section));
}

interface WatchState {
	inWatchlist: boolean;
	status: string;
	progressPercent: number | null;
}

function watchStateOf(value: unknown): WatchState {
	const progress = fieldOf(value, "progressPercent");
	const status = fieldOf(value, "status");

	return {
		inWatchlist: fieldOf(value, "inWatchlist") === true,
		status: typeof status === "string" ? status : "",
		progressPercent: typeof progress === "number" ? progress : null,
	};
}

function mergedStates(responses: Fetched[]): Array<[string, WatchState]> {
	const states = new Map<string, WatchState>();
	for (const item of listOf(bodyAt(responses, 0), "statuses")) {
		states.set(String(fieldOf(item, "metadataId")), watchStateOf(item));
	}
	for (const item of listOf(bodyAt(responses, 1), "statuses")) {
		const id = String(fieldOf(item, "metadataId"));
		states.set(id, { ...watchStateOf(item), inWatchlist: states.get(id)?.inWatchlist ?? false });
	}

	return [...states.entries()].toSorted(([left], [right]) => left.localeCompare(right));
}

function embeddedStates(responses: Fetched[]): Array<[string, WatchState]> {
	const states = new Map<string, WatchState>();
	for (const row of rowsOf(bodyAt(responses, 0))) {
		states.set(String(fieldOf(row, "id")), watchStateOf(fieldOf(row, "state")));
	}

	return [...states.entries()].toSorted(([left], [right]) => left.localeCompare(right));
}

const idList = (ids: string[]): string => ids.join(",");
const listQuery = `limit=${LIST_SIZE}`;

const SCREENS: Screen[] = [
	{
		name: "start: viewer and navigation",
		kind: "changed",
		phases: (side) =>
			side === "A"
				? [[{ path: "/v1/bootstrap" }]]
				: [
						[{ path: "/v1/server?include=capabilities" }, { path: "/v1/setup" }, { path: "/v1/announcement", allow: 404 }],
						[{ path: "/v1/me" }, { path: "/v1/me/permissions" }, { path: "/v1/me/navigation" }],
					],
		data: (side, responses) => {
			if (side === "A") return stringsOf(fieldOf(bodyAt(responses, 0), "session"), "permissions");

			return stringsOf(bodyAt(responses, 4), "permissions");
		},
	},
	{
		name: "discover: six rows",
		kind: "changed",
		phases: (side) =>
			side === "A"
				? [[{ path: "/v1/discover?limit=12" }]]
				: [
						[
							{ path: "/v1/discover/recommendations?limit=12&include=reasons" },
							{ path: "/v1/discover/recommendations?limit=12&type=movie" },
							{ path: "/v1/discover/recommendations?limit=12&type=tv_show" },
							{ path: "/v1/discover/trending?limit=12" },
							{ path: "/v1/discover/recently-added?limit=12&type=movie" },
							{ path: "/v1/discover/recently-added?limit=12&type=tv_show" },
						],
					],
		data: (side, responses) => {
			if (side === "A") {
				const view = bodyAt(responses, 0);

				return ["recommendations", "recommendedMovies", "recommendedShows", "trending", "recentlyAddedMovies", "recentlyAddedShows"].map(
					(section) => sectionIds(view, section),
				);
			}

			return responses.map((item) => idsOf(item.body));
		},
	},
	{
		name: "card grid: watchlist and watch state of 50 titles",
		kind: "changed",
		phases: (side, ids) =>
			side === "A"
				? [[{ path: `/v1/me/watchlist/statuses?ids=${idList(ids)}` }, { path: `/v1/me/watch-statuses?ids=${idList(ids)}` }]]
				: [[{ path: `/v1/metadata?metadataIds=${idList(ids)}&include=state&fields=id&limit=${LIST_SIZE}` }]],
		data: (side, responses) => (side === "A" ? mergedStates(responses) : embeddedStates(responses)),
	},
	{
		name: "title page: viewings of one title",
		kind: "changed",
		phases: (side, ids) => [[{ path: side === "A" ? `/v1/metadata/${ids[0] ?? ""}/history` : `/v1/me/title-history/${ids[0] ?? ""}` }]],
		data: (_side, responses) => bodyAt(responses, 0),
	},
	{
		name: "notifications: first page",
		kind: "changed",
		phases: (side) => [[{ path: side === "A" ? `/v1/notifications/page?${listQuery}` : `/v1/me/notifications?${listQuery}` }]],
		data: (_side, responses) => idsOf(bodyAt(responses, 0)),
	},
	{
		name: "playlists: list",
		kind: "changed",
		phases: (side) => [[{ path: side === "A" ? "/v1/playlists" : "/v1/me/playlists" }]],
		data: (_side, responses) => idsOf(bodyAt(responses, 0)),
	},
	{
		name: "downloads: list",
		kind: "changed",
		phases: (side) => [[{ path: side === "A" ? "/v1/downloads" : "/v1/me/downloads" }]],
	},
	{
		name: "control: catalog page",
		kind: "control",
		phases: () => [[{ path: `/v1/metadata?${listQuery}&fields=id,title` }]],
		data: (_side, responses) => idsOf(bodyAt(responses, 0)),
	},
	{
		name: "control: continue watching",
		kind: "control",
		phases: () => [[{ path: "/v1/me/continue-watching?limit=12" }]],
		data: (_side, responses) => idsOf(bodyAt(responses, 0)),
	},
	{
		name: "control: watchlist page",
		kind: "control",
		phases: () => [[{ path: `/v1/me/watchlist?${listQuery}` }]],
		data: (_side, responses) => idsOf(bodyAt(responses, 0)),
	},
];

interface ScreenReport {
	screen: Screen;
	a: RunResult[];
	b: RunResult[];
	sameData: boolean | "n/a";
}

const medianMs = (runs: RunResult[]): number =>
	percentile(
		runs.map((run) => run.ms),
		50,
	);
const p95Ms = (runs: RunResult[]): number =>
	percentile(
		runs.map((run) => run.ms),
		95,
	);
const delta = (from: number, to: number): string => (from === 0 ? "-" : `${(((to - from) / from) * 100).toFixed(0)}%`);

async function measureScreen(screen: Screen, sides: { a: Side; b: Side }, ids: string[]): Promise<ScreenReport> {
	const phasesA = screen.phases("A", ids);
	const phasesB = screen.phases("B", ids);
	const a: RunResult[] = [];
	const b: RunResult[] = [];
	for (let index = 0; index < WARMUP + ITERATIONS; index++) {
		// The order alternates so a drifting machine favours neither side.
		const first = index % 2 === 0;
		// awaits: sequential — the two servers must not load the machine at the same time
		const resultA = first ? await runScreen(sides.a, phasesA) : null;
		const resultB = await runScreen(sides.b, phasesB);
		const resultALate = first ? resultA : await runScreen(sides.a, phasesA);
		if (index < WARMUP || resultALate === null) continue;
		a.push(resultALate);
		b.push(resultB);
	}

	const lastA = a.at(-1);
	const lastB = b.at(-1);
	let sameData: boolean | "n/a" = "n/a";
	if (screen.data !== undefined && lastA !== undefined && lastB !== undefined) {
		sameData = JSON.stringify(screen.data("A", lastA.responses)) === JSON.stringify(screen.data("B", lastB.responses));
	}

	return { screen, a, b, sameData };
}

function isRegression(report: ScreenReport): boolean {
	if (report.screen.kind === "control") return false;
	const a = medianMs(report.a);
	const b = medianMs(report.b);

	return b > a * REGRESSION_RATIO && b - a > REGRESSION_MIN_MS;
}

function verdictOf(report: ScreenReport, failures: number): "FAILED" | "DIFFERENT DATA" | "SLOWER" | "ok" {
	if (failures > 0) return "FAILED";
	if (report.sameData === false) return "DIFFERENT DATA";

	return isRegression(report) ? "SLOWER" : "ok";
}

task("api-ab: screens", async () => {
	const sides = { a: sideFromEnv("A"), b: sideFromEnv("B") };
	const idsResponse = await fetchOne(sides.a, { path: `/v1/metadata?${listQuery}&fields=id` });
	const ids = idsOf(idsResponse.body);
	if (ids.length === 0) throw new Error("server A has no titles to build the card grid from");

	const reports: ScreenReport[] = [];
	for (const screen of SCREENS) {
		// awaits: sequential — one screen at a time keeps the timings apart
		reports.push(await measureScreen(screen, sides, ids));
	}

	printTable(
		`api-ab: ${ITERATIONS} runs per screen after ${WARMUP} warm-ups, A = ${sides.a.baseUrl}, B = ${sides.b.baseUrl}`,
		["screen", "req A→B", "bytes A", "bytes B", "p50 A", "p50 B", "Δ p50", "p95 A", "p95 B", "fail A/B", "same data", "verdict"],
		reports.map((report) => {
			const lastA = report.a.at(-1);
			const lastB = report.b.at(-1);
			const failures = report.a.reduce((sum, run) => sum + run.failures, 0) + report.b.reduce((sum, run) => sum + run.failures, 0);
			const verdict = verdictOf(report, failures);

			return [
				report.screen.name,
				`${lastA?.requests ?? 0}→${lastB?.requests ?? 0}`,
				String(lastA?.bytes ?? 0),
				String(lastB?.bytes ?? 0),
				fmtMs(medianMs(report.a)),
				fmtMs(medianMs(report.b)),
				delta(medianMs(report.a), medianMs(report.b)),
				fmtMs(p95Ms(report.a)),
				fmtMs(p95Ms(report.b)),
				`${report.a.reduce((sum, run) => sum + run.failures, 0)}/${report.b.reduce((sum, run) => sum + run.failures, 0)}`,
				String(report.sameData),
				verdict,
			];
		}),
	);
	console.log("Rows named control call the same route on both servers: a gap there comes from the servers' code, not from the API change.");

	const bad = reports.filter(
		(report) =>
			report.a.some((run) => run.failures > 0) ||
			report.b.some((run) => run.failures > 0) ||
			report.sameData === false ||
			isRegression(report),
	);
	if (args.strict && bad.length > 0) throw new Error(`api-ab: ${bad.map((report) => report.screen.name).join("; ")}`);
});
