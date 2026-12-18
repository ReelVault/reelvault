import type { RemoteAccessCheck, RemoteAccessDiagnostics } from "@reelvault/sdk/common";
import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { applyDeploymentTier } from "./remote-access-tier";

const TRAILING_SLASH_RE = /\/$/;
const HTTP_URL_RE = /^https?:\/\//;

async function checkSelfReachable(publicUrl: string): Promise<{ ok: boolean } | null> {
	try {
		const response = await fetch(`${publicUrl.replace(TRAILING_SLASH_RE, "")}/v1/health`, {
			signal: AbortSignal.timeout(5000),
		});

		return { ok: response.ok };
	} catch {
		return { ok: false };
	}
}

function hostPort(): { host: string; port: string } {
	return { host: "127.0.0.1", port: String(env.APP_PORT) };
}

export function buildCaddyfile(publicUrl: string | null): string {
	const host = publicUrl ? publicUrl.replace(HTTP_URL_RE, "").replace(TRAILING_SLASH_RE, "") : "tv.example.com";
	const { host: bindHost, port } = hostPort();
	const hstsMaxAge = serverConfig.security.hstsMaxAgeSeconds;
	const hstsLine = hstsMaxAge > 0 ? `\theader Strict-Transport-Security "max-age=${hstsMaxAge}"\n` : "";

	return `${host} {
	# Automatic HTTPS (Caddy obtains the certificate itself)
${hstsLine}	reverse_proxy ${bindHost}:${port}
}`;
}

export function buildNginxConfig(publicUrl: string | null): string {
	const host = publicUrl ? publicUrl.replace(HTTP_URL_RE, "").replace(TRAILING_SLASH_RE, "") : "tv.example.com";
	const { port } = hostPort();
	const hstsMaxAge = serverConfig.security.hstsMaxAgeSeconds;
	const hstsLine = hstsMaxAge > 0 ? `\tadd_header Strict-Transport-Security "max-age=${hstsMaxAge}" always;\n` : "";

	return `# WebSocket upgrades (realtime, event stream): empty unless the client asked for one.
map $http_upgrade $connection_upgrade {
	default upgrade;
	''      close;
}

# TLS: certificate e.g. via certbot --nginx
server {
	listen 443 ssl;
	server_name ${host};
	ssl_protocols TLSv1.2 TLSv1.3;
${hstsLine}
	location / {
		proxy_pass http://127.0.0.1:${port};
		proxy_http_version 1.1;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
		proxy_set_header Upgrade $http_upgrade;
		proxy_set_header Connection $connection_upgrade;
		# HLS: allow more time for the first segment
		proxy_read_timeout 120s;
	}
}`;
}

/**
 * One canonical env block for the proxy setup. No inline comments inside values
 * (a dotenv parser would read the comment as part of the value), and APP_HOST is
 * only a commented hint: production already binds loopback, while a Docker image
 * listens on 0.0.0.0 inside the container and would break with a loopback bind.
 */
export function buildEnvSnippet(publicUrl: string | null): string {
	const { port } = hostPort();
	const url = publicUrl ?? "https://tv.example.com";

	return `APP_PUBLIC_URL=${url}
APP_TRUSTED_PROXY_COUNT=1
# Production binds loopback by default; the proxy reaches the server there.
# Docker images already listen on 0.0.0.0 inside the container - do not set APP_HOST there.
# APP_HOST=127.0.0.1
# APP_PORT=${port}`;
}

/**
 * Remote-access setup wizard data: configuration checks plus ready-to-paste
 * reverse-proxy snippets. Remote access itself is intentionally proxy-based —
 * the server ships no TLS and no automatic UPnP exposure.
 */
async function getDiagnostics(): Promise<RemoteAccessDiagnostics> {
	const trimmedUrl = env.APP_PUBLIC_URL?.trim();
	const publicUrl = trimmedUrl === undefined || trimmedUrl === "" ? null : trimmedUrl;
	const checks: RemoteAccessCheck[] = [];

	checks.push(
		publicUrl
			? { id: "public-url", ok: true, code: "remote_access.public_url_set", params: { publicUrl } }
			: { id: "public-url", ok: false, code: "remote_access.public_url_missing" },
	);

	const isHttps = Boolean(publicUrl?.startsWith("https://"));
	if (!publicUrl) checks.push({ id: "https", ok: null, code: "remote_access.https_no_public_url" });
	else if (isHttps) checks.push({ id: "https", ok: true, code: "remote_access.https_enabled" });
	else checks.push({ id: "https", ok: false, code: "remote_access.https_disabled" });

	const bindHost = serverConfig.network.host;
	const loopbackBind = bindHost === "127.0.0.1" || bindHost === "localhost";

	checks.push(
		loopbackBind
			? { id: "bind-host", ok: null, code: "remote_access.bind_loopback" }
			: { id: "bind-host", ok: publicUrl ? true : null, code: "remote_access.bind_external", params: { bindHost } },
	);

	const trustedProxyCount = env.APP_TRUSTED_PROXY_COUNT;
	checks.push(
		trustedProxyCount > 0
			? { id: "trusted-proxy", ok: true, code: "remote_access.trusted_proxy_set", params: { count: trustedProxyCount } }
			: { id: "trusted-proxy", ok: publicUrl ? null : true, code: "remote_access.trusted_proxy_missing" },
	);

	let reachable: { ok: boolean } | null = null;
	if (publicUrl) {
		reachable = await checkSelfReachable(publicUrl);
	}
	if (reachable === null) checks.push({ id: "reachable", ok: null, code: "remote_access.reachable_not_configured" });
	else if (reachable.ok) checks.push({ id: "reachable", ok: true, code: "remote_access.reachable_ok" });
	else checks.push({ id: "reachable", ok: false, code: "remote_access.reachable_failed" });

	return {
		publicUrl,
		bindHost,
		checks: applyDeploymentTier({ publicUrl, checks }),
		generated: {
			caddy: buildCaddyfile(publicUrl),
			nginx: buildNginxConfig(publicUrl),
			env: buildEnvSnippet(publicUrl),
		},
	};
}

export const remoteAccessService = { getDiagnostics };
