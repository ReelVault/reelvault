import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const CONFIG = readFileSync(join(import.meta.dir, "..", "..", "nginx", "reelvault.conf"), "utf8");
const MAP_BLOCK_PATTERN = /map \$request_uri \$reelvault_access_uri \{([\s\S]*?)\n\}/;
const CAST_RULE_PATTERN = /~([^\s]+)\s+\$\{cast_prefix\}:link\$\{cast_suffix\};/;
const LOG_FORMAT_PATTERN = /log_format reelvault_redacted[^;]*\$reelvault_access_uri/;
const METRICS_LOCATION_PATTERN = /location = \/metrics \{[\s\S]*?proxy_pass http:\/\/reelvault_server;/;

function nginxCastMask(): (requestUri: string) => string {
	const mapBlock = MAP_BLOCK_PATTERN.exec(CONFIG)?.[1];
	const rule = mapBlock ? CAST_RULE_PATTERN.exec(mapBlock) : null;
	if (!rule?.[1]) throw new Error("nginx cast-link map rule is missing");

	const pattern = new RegExp(rule[1]);

	return (requestUri) => {
		const match = pattern.exec(requestUri);
		if (!match?.groups) return requestUri;

		return `${match.groups.cast_prefix}:link${match.groups.cast_suffix}`;
	};
}

test("nginx access log format applies the cast-link mask and logs the masked URI", () => {
	expect(CONFIG).toContain("access_log /var/log/nginx/access.log reelvault_redacted;");
	expect(CONFIG).toMatch(LOG_FORMAT_PATTERN);
});

test("nginx masks the cast-link segment in playlists and segments", () => {
	const mask = nginxCastMask();

	expect(mask("/v1/playback-sessions/session-1/cast/secret-link/playlist?x=1")).toBe(
		"/v1/playback-sessions/session-1/cast/:link/playlist?x=1",
	);
	expect(mask("/v1/playback-sessions/session-1/cast/secret-link/segments/seg_5.m4s")).toBe(
		"/v1/playback-sessions/session-1/cast/:link/segments/seg_5.m4s",
	);
	expect(mask("/v1/playback-sessions/session-1/playlist")).toBe("/v1/playback-sessions/session-1/playlist");
	expect(mask("/v1/server?x=1")).toBe("/v1/server?x=1");
});

test("nginx proxies the metrics scrape endpoint to the server", () => {
	expect(CONFIG).toContain("location = /metrics {");
	expect(CONFIG).toMatch(METRICS_LOCATION_PATTERN);
});
