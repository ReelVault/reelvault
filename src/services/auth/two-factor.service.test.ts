import { afterEach, expect, test } from "bun:test";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { isRecord } from "@/utils/type.utils";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { checkPropertyAsync, custom } from "../../../tests/helpers/property.helper";
import { twoFactorService } from "./two-factor.service";

const stubs: Array<{ restore(): void }> = [];

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

test("a TOTP code that signed someone in is refused the second time, while a rejected code can be retried", async () => {
	let accept = false;
	stubs.push(
		stubMethod(betterAuthApi, "verifyTotp", () =>
			accept ? Response.json({ token: "t" }, { status: 200 }) : Response.json({}, { status: 401 }),
		),
	);
	const headers = new Headers();

	await expect(twoFactorService.verifyTotp(headers, "123456")).rejects.toMatchObject({ code: "auth.two_factor.invalid_code" });
	accept = true;
	expect((await twoFactorService.verifyTotp(headers, "123456")).status).toBe(200);
	await expect(twoFactorService.verifyTotp(headers, "123456")).rejects.toMatchObject({ code: "auth.two_factor.invalid_code" });
});

function errorCode(error: unknown): string | undefined {
	return isRecord(error) && typeof error.code === "string" ? error.code : undefined;
}

test("a valid code is accepted at most once, and an invalid code is never burned", async () => {
	let validByCode = new Map<string, boolean>();
	let calls = 0;
	stubs.push(
		stubMethod(betterAuthApi, "verifyTotp", (input: { code: string }) => {
			calls += 1;
			const accept = validByCode.get(input.code) ?? false;

			return accept ? Response.json({ token: "t" }, { status: 200 }) : Response.json({}, { status: 401 });
		}),
	);
	const headers = new Headers();
	let runIndex = 0;

	await checkPropertyAsync(
		custom((random) => ({
			valid: Array.from({ length: 4 }, () => random() < 0.5),
			attempts: Array.from({ length: 1 + Math.floor(random() * 20) }, () => Math.floor(random() * 4)),
		})),
		async ({ valid, attempts }) => {
			runIndex += 1;
			const codeOf = (index: number) => `run-${runIndex}-code-${index}`;
			validByCode = new Map(valid.map((isValid, index) => [codeOf(index), isValid]));
			calls = 0;
			const accepted = new Set<number>();

			for (const codeIndex of attempts) {
				const code = codeOf(codeIndex);
				const callsBefore = calls;
				const alreadyAccepted = accepted.has(codeIndex);
				type Outcome = { kind: "resolved"; status: number } | { kind: "rejected"; code: string | undefined; calls: number };
				let outcome: Outcome;
				try {
					outcome = { kind: "resolved", status: (await twoFactorService.verifyTotp(headers, code)).status };
				} catch (error) {
					outcome = { kind: "rejected", code: errorCode(error), calls: calls - callsBefore };
				}

				let expected: Outcome = { kind: "rejected", code: "auth.two_factor.invalid_code", calls: 1 };
				if (alreadyAccepted) expected = { kind: "rejected", code: "auth.two_factor.invalid_code", calls: 0 };
				else if (valid[codeIndex]) expected = { kind: "resolved", status: 200 };

				expect(outcome).toEqual(expected);
				if (outcome.kind === "resolved") accepted.add(codeIndex);
			}
		},
		{ runs: 100, seed: 0x544f5450 },
	);
});
