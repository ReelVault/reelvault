import { expect, test } from "bun:test";
import { env } from "@/config/env.config";
import { buildCaddyfile, buildEnvSnippet, buildNginxConfig } from "./remote-access.service";

test("the nginx snippet forwards WebSocket upgrades and enables HSTS", () => {
	const snippet = buildNginxConfig("https://tv.example.com");

	expect(snippet).toContain("server_name tv.example.com;");
	expect(snippet).toContain("proxy_set_header Upgrade $http_upgrade;");
	expect(snippet).toContain("proxy_set_header Connection $connection_upgrade;");
	expect(snippet).toContain('add_header Strict-Transport-Security "max-age=31536000" always;');
	expect(snippet).toContain("proxy_set_header X-Forwarded-Proto $scheme;");
});

test("the nginx snippet redirects HTTP to HTTPS, caps request bodies and strips a public URL path prefix", () => {
	const snippet = buildNginxConfig("https://tv.example.com/reelvault");

	expect(snippet).toContain("listen 80;");
	expect(snippet).toContain("return 301 https://$host$request_uri;");
	expect(snippet).toContain("client_max_body_size ");
	expect(snippet).toContain("location /reelvault/ {");
	expect(snippet).toContain("proxy_pass http://127.0.0.1:");
	expect(snippet).toContain("/;");
	expect(snippet).toContain("location = /reelvault {");
});

test("the Caddy snippet routes a public URL path prefix through handle_path", () => {
	const snippet = buildCaddyfile("https://tv.example.com/reelvault");

	expect(snippet).toContain("handle_path /reelvault/* {");
});

test("the Caddy snippet enables HSTS for the proxied host", () => {
	const snippet = buildCaddyfile("https://tv.example.com");

	expect(snippet).toContain("tv.example.com {");
	expect(snippet).toContain('header Strict-Transport-Security "max-age=31536000"');
});

test("a zero HSTS lifetime drops the header from both proxy snippets", () => {
	const previous = env.APP_HSTS_MAX_AGE;
	env.APP_HSTS_MAX_AGE = 0;
	try {
		expect(buildNginxConfig("https://tv.example.com")).not.toContain("Strict-Transport-Security");
		expect(buildCaddyfile("https://tv.example.com")).not.toContain("Strict-Transport-Security");
	} finally {
		env.APP_HSTS_MAX_AGE = previous;
	}
});

test("the env snippet keeps comments out of values and never forces a bind host", () => {
	const snippet = buildEnvSnippet("https://tv.example.com");
	const lines = snippet.split("\n");

	expect(snippet).toContain("APP_PUBLIC_URL=https://tv.example.com");
	expect(snippet).toContain("APP_TRUSTED_PROXY_COUNT=1");
	// A Docker deployment breaks when APP_HOST=127.0.0.1 reaches the container.
	expect(lines.some((line) => line.startsWith("APP_HOST="))).toBe(false);
	for (const line of lines) {
		if (line.trimStart().startsWith("#")) continue;
		expect(line).not.toContain("#");
	}
});
