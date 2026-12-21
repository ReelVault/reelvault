import { Elysia } from "elysia";

import { applySecurityHeaders } from "./security-headers.utils";

export const securityHeadersMiddleware = new Elysia({ name: "SecurityHeaders" }).onAfterHandle({ as: "global" }, ({ request, set }) => {
	applySecurityHeaders(request, set);
});
