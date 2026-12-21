import { expect, test } from "bun:test";

import { env } from "@/config/env.config";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { buildCaddyfile, buildEnvSnippet, buildNginxConfig, remoteAccessService } from "./remote-access.service";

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

test("diagnostics parse the URL scheme and probe the health endpoint under the public path", async () => {
	const previousUrl = env.APP_PUBLIC_URL;
	const previousTrusted = env.APP_TRUSTED_PROXY_COUNT;
	const urls: string[] = [];
	env.APP_PUBLIC_URL = "HTTPS://TV.Example.com/reelvault/";
	env.APP_TRUSTED_PROXY_COUNT = 1;
	const fetchStub = stubMethod(globalThis, "fetch", (input: RequestInfo | URL) => {
		if (typeof input === "string") urls.push(input);
		else if (input instanceof URL) urls.push(input.href);
		else urls.push(input.url);

		return Promise.resolve(new Response("ok"));
	});
	try {
		const diagnostics = await remoteAccessService.getDiagnostics();

		expect(diagnostics.checks).toContainEqual({ id: "https", ok: true, code: "remote_access.https_enabled" });
		expect(diagnostics.checks).toContainEqual({ id: "reachable", ok: true, code: "remote_access.reachable_ok" });
		expect(urls).toEqual(["https://tv.example.com/reelvault/v1/health"]);
	} finally {
		env.APP_PUBLIC_URL = previousUrl;
		env.APP_TRUSTED_PROXY_COUNT = previousTrusted;
		fetchStub.restore();
	}
});

test("diagnostics report a certificate failure separately from an unreachable host", async () => {
	const previousUrl = env.APP_PUBLIC_URL;
	const previousTrusted = env.APP_TRUSTED_PROXY_COUNT;
	env.APP_PUBLIC_URL = "https://tv.example.com";
	env.APP_TRUSTED_PROXY_COUNT = 1;
	const fetchStub = stubMethod(globalThis, "fetch", () => {
		return Promise.reject(Object.assign(new Error("self-signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }));
	});
	try {
		const diagnostics = await remoteAccessService.getDiagnostics();

		expect(diagnostics.checks).toContainEqual(
			expect.objectContaining({ id: "reachable", ok: false, code: "remote_access.reachable_failed", params: { reason: "tls" } }),
		);
	} finally {
		env.APP_PUBLIC_URL = previousUrl;
		env.APP_TRUSTED_PROXY_COUNT = previousTrusted;
		fetchStub.restore();
	}
});

test("diagnostics warn about a missing proxy count on a loopback bind in the Quick tier", async () => {
	const previousUrl = env.APP_PUBLIC_URL;
	const previousTrusted = env.APP_TRUSTED_PROXY_COUNT;
	env.APP_PUBLIC_URL = undefined;
	env.APP_TRUSTED_PROXY_COUNT = 0;
	try {
		const diagnostics = await remoteAccessService.getDiagnostics();

		expect(diagnostics.checks).toContainEqual({
			id: "deployment-tier",
			ok: null,
			code: "remote_access.deployment_tier",
			params: { tier: "quick" },
		});
		expect(diagnostics.checks.map((check) => check.id)).toContain("trusted-proxy");
		expect(diagnostics.checks).toContainEqual({ id: "trusted-proxy", ok: false, code: "remote_access.trusted_proxy_missing" });
	} finally {
		env.APP_PUBLIC_URL = previousUrl;
		env.APP_TRUSTED_PROXY_COUNT = previousTrusted;
	}
});
