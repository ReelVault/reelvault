import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const WORKFLOWS_DIR = join(ROOT, ".github/workflows");

/** The action pins verified from the tag commits and aligned with the app and sdk workflows. */
const VERIFIED_ACTION_PINS: Readonly<Record<string, string>> = {
	"actions/checkout": "3d3c42e5aac5ba805825da76410c181273ba90b1",
	"actions/cache": "55cc8345863c7cc4c66a329aec7e433d2d1c52a9",
	"actions/cache/restore": "55cc8345863c7cc4c66a329aec7e433d2d1c52a9",
	"actions/cache/save": "55cc8345863c7cc4c66a329aec7e433d2d1c52a9",
	"actions/upload-artifact": "ea165f8d65b6e75b540449e92b4886f43607fa02",
	"actions/download-artifact": "d3f86a106a0bac45b974a628896c90dbdf5c8093",
	"oven-sh/setup-bun": "0c5077e51419868618aeaa5fe8019c62421857d6",
	"github/codeql-action/init": "536ab0cf61cdc964bbc218ac93b5274e7c297b2c",
	"github/codeql-action/analyze": "536ab0cf61cdc964bbc218ac93b5274e7c297b2c",
};

const WORKFLOW_FILES = ["ci.yml", "codeql.yml", "load-tests.yml", "mutation.yml", "release.yml"];
const PINNED_USE = /^([^@\s]+)@([0-9a-f]{40})$/;

function read(relativePath: string): string {
	return readFileSync(join(ROOT, relativePath), "utf8");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseWorkflow(file: string): Record<string, unknown> {
	const parsed: unknown = Bun.YAML.parse(read(join(".github/workflows", file)));
	if (!isRecord(parsed)) throw new Error(`${file} must parse to a mapping`);

	return parsed;
}

function collectUses(value: unknown, found: string[] = []): string[] {
	if (Array.isArray(value)) {
		for (const item of value) collectUses(item, found);
	} else if (isRecord(value)) {
		if (typeof value.uses === "string") found.push(value.uses);
		for (const nested of Object.values(value)) collectUses(nested, found);
	}

	return found;
}

function jobOf(workflow: Record<string, unknown>, name: string): Record<string, unknown> {
	const jobs = workflow.jobs;
	if (!isRecord(jobs)) throw new Error("workflow has no jobs mapping");
	const job = jobs[name];
	if (!isRecord(job)) throw new Error(`workflow has no ${name} job`);

	return job;
}

function stepNames(job: Record<string, unknown>): string[] {
	if (!Array.isArray(job.steps)) return [];

	return job.steps.flatMap((step) => (isRecord(step) && typeof step.name === "string" ? [step.name] : []));
}

describe("GitHub workflow hardening", () => {
	test("every external action is pinned to its verified full commit SHA", () => {
		const workflows = readdirSync(WORKFLOWS_DIR)
			.filter((name) => name.endsWith(".yml"))
			.toSorted();
		expect(workflows).toEqual(WORKFLOW_FILES);

		const violations: string[] = [];
		for (const file of workflows) {
			for (const use of collectUses(parseWorkflow(file))) {
				if (use.startsWith("./")) continue;
				const match = PINNED_USE.exec(use);
				const action = match?.[1];
				const sha = match?.[2];
				if (action === undefined || sha === undefined || VERIFIED_ACTION_PINS[action] !== sha) {
					violations.push(`${file}: ${use}`);
				}
			}
		}

		expect(violations).toEqual([]);
	});

	test("Dependabot version-update PRs stay disabled", () => {
		expect(existsSync(join(ROOT, ".github/dependabot.yml"))).toBe(false);
	});

	test("CI scans for leaked secrets with a checksum-pinned gitleaks CLI and audits high-severity dependencies", () => {
		const ci = read(".github/workflows/ci.yml");
		expect(ci).toContain("GITLEAKS_VERSION: 8.30.1");
		expect(ci).toContain("GITLEAKS_SHA256: 551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb");
		expect(ci).toContain("sha256sum -c -");
		expect(ci).toContain('"$RUNNER_TEMP/gitleaks" dir . --no-banner --redact');
		expect(ci).toContain("bun audit --audit-level=high");

		const checks = jobOf(parseWorkflow("ci.yml"), "checks");
		const names = stepNames(checks);
		expect(names.indexOf("Scan for leaked secrets")).toBeGreaterThan(names.indexOf("Checkout repository"));
		expect(names.indexOf("Scan for leaked secrets")).toBeLessThan(names.indexOf("Install dependencies"));
	});

	test("CodeQL analyzes JavaScript/TypeScript on pull requests, main and a weekly schedule", () => {
		const workflow = parseWorkflow("codeql.yml");
		expect(workflow.on).toMatchObject({ push: { branches: ["main"] }, pull_request: { branches: ["main"] } });
		const analyze = jobOf(workflow, "analyze");
		expect(analyze.permissions).toMatchObject({ contents: "read", packages: "read", "security-events": "write" });

		const text = read(".github/workflows/codeql.yml");
		expect(text).toContain("languages: javascript-typescript");
		expect(text).toContain("build-mode: none");
		expect(text).toContain("github/codeql-action/init@536ab0cf61cdc964bbc218ac93b5274e7c297b2c");
		expect(text).toContain("github/codeql-action/analyze@536ab0cf61cdc964bbc218ac93b5274e7c297b2c");
	});

	test("mutation sensitivity runs weekly on a bounded security subset without gating PRs or releases", () => {
		const workflow = parseWorkflow("mutation.yml");
		expect(workflow.on).toMatchObject({ schedule: [{ cron: "47 4 * * 0" }], workflow_dispatch: null });
		expect(workflow.on).not.toHaveProperty("pull_request");
		expect(workflow.on).not.toHaveProperty("push");
		const text = read(".github/workflows/mutation.yml");
		expect(text).toContain(
			"bun run mutation -- --files=src/utils/crypto,src/api/middleware/auth,src/api/middleware/security --max-mutants=3 --max-tests=2 --jobs=2 --no-cache",
		);
		expect(text).not.toContain("--fail-on-survivors");
		expect(text).not.toContain("--threshold");
	});

	test("a release tag or dispatched commit must be an ancestor of main before artifacts build", () => {
		const release = read(".github/workflows/release.yml");
		expect(release).toContain("fetch-depth: 0");
		expect(release).toContain('git fetch --no-tags origin "+refs/heads/main:refs/remotes/origin/main"');
		expect(release).toContain('git merge-base --is-ancestor "$(git rev-parse HEAD)" origin/main');

		const names = stepNames(jobOf(parseWorkflow("release.yml"), "gate"));
		expect(names.indexOf("Confirm release commit is on main")).toBeGreaterThan(names.indexOf("Fetch main"));
		expect(names.indexOf("Confirm release commit is on main")).toBeLessThan(names.indexOf("Check CI result for this commit"));
	});
});
