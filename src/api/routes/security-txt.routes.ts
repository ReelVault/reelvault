import { Elysia } from "elysia";

/** Public security contact policy, served at the standard root path without auth. */
export const SECURITY_TXT_PATH = "/.well-known/security.txt";

const SECURITY_TXT_BODY = [
	"Contact: https://github.com/ReelVault/reelvault/security/advisories/new",
	"Expires: 2027-06-18T00:00:00.000Z",
	"Preferred-Languages: en",
	"Policy: https://github.com/ReelVault/.github/blob/main/SECURITY.md",
	"",
].join("\n");

export const securityTxtRoutes = new Elysia().get(
	SECURITY_TXT_PATH,
	() => new Response(SECURITY_TXT_BODY, { headers: { "content-type": "text/plain; charset=utf-8" } }),
);
