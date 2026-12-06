import { afterEach, expect, test } from "bun:test";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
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
