import { expect, test } from "bun:test";
import { buildCaddyfile, buildNginxConfig } from "./remote-access.service";

test("the nginx snippet forwards WebSocket upgrades and enables HSTS", () => {
	const snippet = buildNginxConfig("https://tv.example.com");

	expect(snippet).toContain("server_name tv.example.com;");
	expect(snippet).toContain("proxy_set_header Upgrade $http_upgrade;");
	expect(snippet).toContain("proxy_set_header Connection $connection_upgrade;");
	expect(snippet).toContain('add_header Strict-Transport-Security "max-age=31536000" always;');
	expect(snippet).toContain("proxy_set_header X-Forwarded-Proto $scheme;");
});

test("the Caddy snippet enables HSTS for the proxied host", () => {
	const snippet = buildCaddyfile("https://tv.example.com");

	expect(snippet).toContain("tv.example.com {");
	expect(snippet).toContain('header Strict-Transport-Security "max-age=31536000"');
});
