import type { RouteEntry } from "./security.helper";

/** Shared bits of the route-authorization matrix, split over two files so neither runs long. */

export const routeKey = (route: RouteEntry) => `${route.method} ${route.template}`;

/** Long-lived responses (event streams, segment downloads) can legitimately outlast a probe. */
export const STREAMING_PATH = /\/(events|stream|segments?|hls)(\/|$)/;

export function hasBody(method: string): boolean {
	return !["GET", "HEAD", "OPTIONS"].includes(method);
}

export async function snippet(response: Response): Promise<string> {
	return (await response.text()).slice(0, 160).replaceAll(/\s+/g, " ");
}
