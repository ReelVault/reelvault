import { describe, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { openapiMiddleware } from "@/api/middleware/http/openapi.middleware";
import { apiRouter } from "@/api/routes/api.routes";
import { serverConfig } from "@/config/server/server.config";

interface Parameter {
	name?: string;
	description?: string;
}

interface OperationResponse {
	description?: string;
	content?: Record<string, { schema?: unknown }>;
}

interface Operation {
	operationId?: string;
	summary?: string;
	description?: string;
	tags?: string[];
	security?: Array<Record<string, string[]>>;
	parameters?: Parameter[];
	requestBody?: unknown;
	responses?: Record<string, OperationResponse>;
}

interface OpenApiDocument {
	paths?: Record<string, Record<string, Operation>>;
	tags?: Array<{ name?: string }>;
	security?: unknown;
}

const METHODS = ["get", "post", "put", "patch", "delete"] as const;
const ERROR_STATUSES = ["400", "401", "403", "404", "409", "429"];
/**
 * Routes outside the global limiter that also carry no route budget: the public
 * plugin UI routes and the HLS segment routes. Every other operation can answer 429.
 */
const RATE_LIMIT_EXEMPT_OPERATIONS: ReadonlySet<string> = new Set([
	"GET /v1/playback-sessions/{sessionId}/cast/{link}/segments/{segment}",
	"GET /v1/playback-sessions/{sessionId}/segments/{segment}",
	"GET /v1/plugins/ui/manifest",
	"GET /v1/plugins/ui/{pluginId}/*",
]);
/**
 * Routes whose only path/query inputs are unconstrained strings and that have no
 * body schema: Elysia has no validation rule that can reject their requests.
 */
const VALIDATION_EXEMPT_OPERATIONS: ReadonlySet<string> = new Set([
	"GET /v1/admin/directories",
	"GET /v1/auth/providers/{providerId}/callback",
	"GET /v1/health/",
	"GET /v1/plugins/ui/{pluginId}/*",
]);
const DERIVED_OPERATION_ID = /^(get|post|put|patch|delete)V1(?=[A-Z]|$)/;
const CAMEL_CASE = /^[a-z][A-Za-z0-9]*$/;
const HAS_UPPERCASE = /[A-Z]/;

/** The verb vocabulary an operation id is built from: a leading action verb, or a trailing one in `<resource><Verb>` form. */
const VERB_PREFIXES = [
	"add",
	"authorize",
	"begin",
	"bulk",
	"cancel",
	"change",
	"check",
	"clear",
	"complete",
	"confirm",
	"copy",
	"create",
	"decode",
	"delete",
	"disable",
	"generate",
	"get",
	"heartbeat",
	"import",
	"initiate",
	"install",
	"is",
	"list",
	"login",
	"logout",
	"lookup",
	"merge",
	"optimize",
	"put",
	"patch",
	"rate",
	"reassign",
	"rebuild",
	"redeem",
	"refresh",
	"regenerate",
	"register",
	"reload",
	"rematch",
	"remove",
	"request",
	"reset",
	"restore",
	"resume",
	"retry",
	"revoke",
	"rollback",
	"rotate",
	"run",
	"scan",
	"seek",
	"split",
	"start",
	"switch",
	"terminate",
	"test",
	"transfer",
	"update",
	"validate",
	"verify",
];
const VERB_SUFFIXES = ["List", "Get", "Create", "Update", "Delete", "Put", "Patch", "Login", "Logout", "Register"];

/** Every tag the published document declares, sorted. A new tag joins this list and the registry in the same change. */
const DECLARED_TAGS = [
	"Account",
	"Admin",
	"Announcement",
	"Auth",
	"Collections",
	"Companies",
	"Discover",
	"Downloads",
	"Episodes",
	"Genres",
	"Health",
	"Images",
	"Keywords",
	"Libraries",
	"Lookup",
	"Media Files",
	"Media Markers",
	"Metadata",
	"My Profile & Playback",
	"Notifications",
	"Operations",
	"People",
	"Playback Sessions",
	"Playlists",
	"Plugin UI",
	"Plugins",
	"Profile Policies",
	"Profiles",
	"Providers",
	"Realtime",
	"Search",
	"Seasons",
	"Server",
	"Setup",
	"Subtitles",
	"TwoFactor",
];

/** The operations that answer without a session cookie, sorted by method and path. Each declares `security: []` in its route detail. */
const PUBLIC_OPERATIONS = [
	"GET /v1/announcement",
	"GET /v1/auth/providers",
	"GET /v1/auth/providers/{providerId}/callback",
	"GET /v1/health/",
	"GET /v1/health/live",
	"GET /v1/health/ready",
	"GET /v1/images/{imageId}",
	"GET /v1/playback-sessions/{sessionId}/cast/{link}/playlist",
	"GET /v1/playback-sessions/{sessionId}/cast/{link}/segments/{segment}",
	"GET /v1/server",
	"GET /v1/server/capabilities",
	"GET /v1/setup",
	"POST /v1/auth/login",
	"POST /v1/auth/providers/{providerId}/begin",
	"POST /v1/auth/providers/{providerId}/complete",
	"POST /v1/auth/providers/{providerId}/login",
	"POST /v1/auth/quick-connect/check",
	"POST /v1/auth/quick-connect/initiate",
	"POST /v1/auth/quick-connect/redeem",
	"POST /v1/auth/register",
	"POST /v1/auth/two-factor/verify",
	"POST /v1/setup",
	"POST /v1/setup/restore",
];

async function publishedDocument(): Promise<OpenApiDocument> {
	const app = new Elysia().use(openapiMiddleware).use(apiRouter);
	const response = await app.handle(new Request(`http://localhost${serverConfig.api.openapi.path}/json`));

	return (await response.json()) as OpenApiDocument;
}

async function publishedOperations(): Promise<Array<{ key: string; operation: Operation }>> {
	const document = await publishedDocument();

	return Object.entries(document.paths ?? {}).flatMap(([path, item]) =>
		METHODS.filter((method) => item[method] !== undefined).map((method) => ({
			key: `${method.toUpperCase()} ${path}`,
			operation: item[method] ?? {},
		})),
	);
}

function hasVerb(operationId: string): boolean {
	if (VERB_SUFFIXES.some((suffix) => operationId.endsWith(suffix))) return true;

	return VERB_PREFIXES.some((prefix) => operationId.startsWith(prefix));
}

/** Clients and integrations are generated from the published document, so every operation has to be named and described in it. */
describe("published OpenAPI document", () => {
	test("every operation has a unique, authored operationId built from a verb and a resource", async () => {
		const operations = await publishedOperations();
		const unnamed: string[] = [];
		const derived: string[] = [];
		const unnamedVerb: string[] = [];
		const seen = new Map<string, string>();
		const clashes: string[] = [];
		for (const { key, operation } of operations) {
			const id = operation.operationId;
			if (!id) {
				unnamed.push(key);
				continue;
			}
			if (DERIVED_OPERATION_ID.test(id)) derived.push(`${key} -> ${id}`);
			if (!(CAMEL_CASE.test(id) && HAS_UPPERCASE.test(id) && hasVerb(id))) unnamedVerb.push(`${key} -> ${id}`);
			const first = seen.get(id);
			if (first !== undefined) clashes.push(`${id}: ${first} and ${key}`);
			seen.set(id, key);
		}

		expect({ unnamed, derived, unnamedVerb, clashes }).toEqual({ unnamed: [], derived: [], unnamedVerb: [], clashes: [] });
	});

	test("a route a developer named keeps its id, and a formerly derived route carries its authored id", async () => {
		const operations = await publishedOperations();
		const ids = new Map(operations.map(({ key, operation }) => [key, operation.operationId]));

		expect(ids.get("GET /v1/me/downloads/{jobId}")).toBe("getMeDownload");
		expect(ids.get("POST /v1/me/downloads/{jobId}/cancel")).toBe("cancelMeDownload");
	});

	test("every operation carries exactly one tag from the declared registry", async () => {
		const document = await publishedDocument();
		const declared = (document.tags ?? []).flatMap((tag) => (tag.name ? [tag.name] : [])).toSorted();
		expect(declared).toEqual(DECLARED_TAGS);

		const operations = await publishedOperations();
		const undeclared = operations
			.filter(({ operation }) => (operation.tags ?? []).some((tag) => !DECLARED_TAGS.includes(tag)))
			.map(({ key, operation }) => `${key} -> ${operation.tags?.join(", ")}`);
		const wrongCount = operations
			.filter(({ operation }) => operation.tags?.length !== 1)
			.map(({ key, operation }) => `${key} -> ${operation.tags?.length ?? 0}`);

		expect({ undeclared, wrongCount }).toEqual({ undeclared: [], wrongCount: [] });
	});

	test("every operation has an imperative summary without a full stop and a substantive description", async () => {
		const operations = await publishedOperations();
		const incomplete = operations
			.filter(({ operation }) => {
				const summary = operation.summary ?? "";
				const description = operation.description ?? "";

				return summary.length < 10 || summary.endsWith(".") || description.length < 20;
			})
			.map(({ key }) => key);

		expect(incomplete).toEqual([]);
	});

	test("every parameter of every operation is described", async () => {
		const operations = await publishedOperations();
		const undescribed = operations.flatMap(({ key, operation }) =>
			(operation.parameters ?? []).filter((parameter) => !parameter.description).map((parameter) => `${key} ${parameter.name ?? "?"}`),
		);

		expect(undescribed).toEqual([]);
	});

	test("every declared error response carries a description and a schema, and every operation answers a success or redirect status", async () => {
		const operations = await publishedOperations();
		const incomplete: string[] = [];
		for (const { key, operation } of operations) {
			const responses = operation.responses ?? {};
			if (!Object.keys(responses).some((status) => status.startsWith("2") || status.startsWith("3"))) incomplete.push(`${key} success`);
			for (const status of ERROR_STATUSES) {
				const response = responses[status];
				if (!response) continue;
				const mediaTypes = Object.values(response.content ?? {});
				if (!response.description || mediaTypes.length === 0 || mediaTypes.some((media) => media.schema === undefined)) {
					incomplete.push(`${key} ${status}`);
				}
			}
		}

		expect(incomplete).toEqual([]);
	});

	test("only the public operations carry empty security, and every other operation inherits the session cookie", async () => {
		const document = await publishedDocument();
		expect(document.security).toEqual([{ cookieAuth: [] }]);

		const operations = await publishedOperations();
		const publicOperations = operations
			.filter(({ operation }) => Array.isArray(operation.security) && operation.security.length === 0)
			.map(({ key }) => key)
			.toSorted();

		expect(publicOperations).toEqual(PUBLIC_OPERATIONS);
	});

	test("the published document matches the committed spec snapshot", async () => {
		const document = await publishedDocument();
		const snapshot = (await Bun.file(new URL("./openapi-spec.json", import.meta.url)).json()) as OpenApiDocument;

		expect(document).toEqual(snapshot);
	});

	test("the published document does not advertise the legacy 1.6 playback view", async () => {
		const document = await publishedDocument();
		const legacyPaths = Object.keys(document.paths ?? {}).filter((path) => path.startsWith("/v1/playback-sessions/view"));

		expect(legacyPaths).toEqual([]);
	});
});

describe("published OpenAPI error declarations", () => {
	test("every input-bearing operation that can reject its request declares 400", async () => {
		const operations = await publishedOperations();
		const missing400 = operations
			.filter(
				({ key, operation }) =>
					(operation.requestBody !== undefined || (operation.parameters?.length ?? 0) > 0) &&
					!VALIDATION_EXEMPT_OPERATIONS.has(key) &&
					operation.responses?.["400"] === undefined,
			)
			.map(({ key }) => key);

		expect(missing400).toEqual([]);
	});

	test("every operation declares at least one error response, and every rate-limited operation declares 429", async () => {
		const operations = await publishedOperations();
		const noErrors = operations
			.filter(({ operation }) => !Object.keys(operation.responses ?? {}).some((status) => status.startsWith("4") || status.startsWith("5")))
			.map(({ key }) => key);
		const missing429 = operations
			.filter(({ key, operation }) => !RATE_LIMIT_EXEMPT_OPERATIONS.has(key) && operation.responses?.["429"] === undefined)
			.map(({ key }) => key);

		expect({ noErrors, missing429 }).toEqual({ noErrors: [], missing429: [] });
	});
});
