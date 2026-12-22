import { describe, expect, spyOn, test } from "bun:test";

import { parseBenchmarkArgs, suiteArgs } from "./args.parser";

function withArgv(argv: string[], run: () => void): void {
	const original = process.argv;
	process.argv = ["bun", "script.ts", ...argv];
	try {
		run();
	} finally {
		process.argv = original;
	}
}

describe("parseBenchmarkArgs", () => {
	test("every bare token is a suite, in the order given", () => {
		withArgv(["matching", "--iterations", "7", "database"], () => {
			const args = parseBenchmarkArgs();
			expect(args.targets).toEqual(["matching", "database"]);
			expect(args.iterations).toBe(7);
		});
	});

	test("a value keeps every '=' past the first separator", () => {
		withArgv(["--json=/tmp/a=b/out.json", "--save-baseline=/tmp/a=b/base.json"], () => {
			const args = parseBenchmarkArgs();
			expect(args.json).toBe("/tmp/a=b/out.json");
			expect(args.saveBaseline).toBe("/tmp/a=b/base.json");
		});
	});

	test("inline values and concurrency lists", () => {
		withArgv(["--duration=500", "--concurrency=2,4"], () => {
			const args = parseBenchmarkArgs();
			expect(args.durationMs).toBe(500);
			expect(args.concurrency).toEqual([2, 4]);
		});
	});

	test("json and strict are first-class flags", () => {
		withArgv(["matching", "--strict", "--json=/tmp/out.json"], () => {
			const args = parseBenchmarkArgs();
			expect(args.targets).toEqual(["matching"]);
			expect(args.strict).toBe(true);
			expect(args.json).toBe("/tmp/out.json");
			expect(args.help).toBe(false);
		});
	});

	test("bare --json and --profile never swallow the suite after them", () => {
		withArgv(["--json", "matching", "--profile", "http"], () => {
			const args = parseBenchmarkArgs();
			expect(args.json).toBe(true);
			expect(args.profile).toBe(true);
			expect(args.targets).toEqual(["matching", "http"]);
		});
	});

	test("extra flags are recorded, not flagged unknown", () => {
		withArgv(["query-plan", "--sieve=heavy", "--loose"], () => {
			const args = parseBenchmarkArgs(new Set(["sieve", "loose"]));
			expect(args.targets).toEqual(["query-plan"]);
			expect(args.flags.sieve).toBe("heavy");
			expect(args.flags.loose).toBe(true);
			expect(args.help).toBe(false);
		});
	});

	test("unknown flags report the error and request help", () => {
		const errors: string[] = [];
		const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			errors.push(args.map(String).join(" "));
		});
		try {
			withArgv(["--nope"], () => {
				const args = parseBenchmarkArgs();
				expect(args.help).toBe(true);
				expect(args.helpError).toBe(true);
			});
		} finally {
			spy.mockRestore();
		}
		expect(errors).toEqual(["[benchkit] Unknown flag: --nope"]);
	});

	test("an invalid value is a usage error instead of a silent default", () => {
		const spy = spyOn(console, "error").mockImplementation(() => undefined);
		try {
			withArgv(["--duration=abc", "--concurrency=0", "--rows"], () => {
				const args = parseBenchmarkArgs();
				expect(args.durationMs).toBe(10_000);
				expect(args.rows).toBe(5_000);
				expect(args.helpError).toBe(true);
			});
		} finally {
			spy.mockRestore();
		}
	});

	test("a boolean flag accepts an explicit false", () => {
		withArgv(["--strict=false"], () => {
			expect(parseBenchmarkArgs().strict).toBe(false);
		});
	});

	test("a value flag never swallows the next flag", () => {
		withArgv(["--only", "--strict"], () => {
			const args = parseBenchmarkArgs();
			expect(args.only).toBeUndefined();
			expect(args.strict).toBe(true);
			expect(args.helpError).toBe(true);
		});
	});

	test("an empty path is a usage error, not a silently dropped flag", () => {
		const spy = spyOn(console, "error").mockImplementation(() => undefined);
		try {
			withArgv(["--save-baseline="], () => {
				const args = parseBenchmarkArgs();
				expect(args.saveBaseline).toBeUndefined();
				expect(args.helpError).toBe(true);
			});
		} finally {
			spy.mockRestore();
		}
	});

	test("an explicit help flag is not an error", () => {
		withArgv(["--help"], () => {
			const args = parseBenchmarkArgs();
			expect(args.help).toBe(true);
			expect(args.helpError).toBe(false);
		});
	});
});

describe("suiteArgs", () => {
	test("memoizes the first parse for the whole process", () => {
		const a = suiteArgs();
		const b = suiteArgs();
		expect(b).toBe(a);
	});
});
