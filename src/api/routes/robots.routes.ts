import { Elysia } from "elysia";

import { ROBOTS_TXT_PATH } from "@/api/api.constants";

/**
 * Every crawler is refused: a self-hosted server is reached by its exact
 * address, never through a search index. This matches the `X-Robots-Tag`
 * header on every response; a crawler that ignores one obeys the other.
 */
const ROBOTS_TXT_BODY = "User-agent: *\nDisallow: /\n";

/** The crawl directive at the server root: public like a static file, no auth and no `/v1` prefix. */
export const robotsRoutes = new Elysia().get(
	ROBOTS_TXT_PATH,
	() => new Response(ROBOTS_TXT_BODY, { headers: { "content-type": "text/plain; charset=utf-8" } }),
);
