import type { RemoteAccessCheck, RemoteAccessDiagnostics } from "@reelvault/sdk/common";

import { env, parseAppPublicUrl } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { MAX_BACKUP_UPLOAD_TRANSPORT_BYTES } from "@/config/server/server.constants";
import { MIB } from "@/utils/bytes/bytes.utils";

import { applyDeploymentTier } from "./remote-access-tier";

const TRAILING_SLASH_RE = /\/$/;
const TLS_FAILURE_PATTERN = /CERT|TLS|SSL|SELF[-_ ]?SIGNED|UNABLE_TO_VERIFY|HOSTNAME/i;

type ReachabilityFailure = "tls" | "network";

function isTlsFailure(error: unknown, seen = new Set<unknown>()): boolean {
	if (error === null || error === undefined || seen.has(error)) return false;
	seen.add(error);
	if (typeof error === "string") return TLS_FAILURE_PATTERN.test(error);
	if (typeof error !== "object") return false;
	const record = error as { code?: unknown; message?: unknown; cause?: unknown };
	if (typeof record.code === "string" && TLS_FAILURE_PATTERN.test(record.code)) return true;
	if (typeof record.message === "string" && TLS_FAILURE_PATTERN.test(record.message)) return true;

	return isTlsFailure(record.cause, seen);
}

function healthUrlFor(publicUrl: URL): URL {
	const basePath = publicUrl.pathname.replace(TRAILING_SLASH_RE, "");

	return new URL(`${basePath}/v1/health`, publicUrl.origin);
}

async function checkSelfReachable(publicUrl: URL): Promise<{ ok: true } | { ok: false; reason: ReachabilityFailure }> {
	try {
		const response = await fetch(healthUrlFor(publicUrl), {
			signal: AbortSignal.timeout(5000),
		});
		await response.body?.cancel();

		return response.ok ? { ok: true } : { ok: false, reason: "network" };
	} catch (error) {
		return { ok: false, reason: isTlsFailure(error) ? "tls" : "network" };
	}
}

function hostPort(): { host: string; port: string } {
	return { host: "127.0.0.1", port: String(env.APP_PORT) };
}

function proxyTarget(publicUrl: string | null): { host: string; basePath: string } {
	if (!publicUrl) return { host: "tv.example.com", basePath: "" };
	const parsed = parseAppPublicUrl(publicUrl);
	const host = parsed?.host ?? "tv.example.com";
	const pathname = parsed?.pathname.replace(TRAILING_SLASH_RE, "") ?? "";

	return { host, basePath: pathname === "/" ? "" : pathname };
}

export function buildCaddyfile(publicUrl: string | null): string {
	const { host, basePath } = proxyTarget(publicUrl);
	const { host: bindHost, port } = hostPort();
	const hstsMaxAge = serverConfig.security.hstsMaxAgeSeconds;
	const hstsLine = hstsMaxAge > 0 ? `\theader Strict-Transport-Security "max-age=${hstsMaxAge}"\n` : "";
	const proxy = basePath
		? `\thandle_path ${basePath}/* {\n\t\treverse_proxy ${bindHost}:${port}\n\t}`
		: `\treverse_proxy ${bindHost}:${port}`;

	return `${host} {
	# Automatic HTTPS (Caddy obtains the certificate itself)
${hstsLine}${proxy}
}`;
}

export function buildNginxConfig(publicUrl: string | null): string {
	const { host, basePath } = proxyTarget(publicUrl);
	const { port } = hostPort();
	const hstsMaxAge = serverConfig.security.hstsMaxAgeSeconds;
	const hstsLine = hstsMaxAge > 0 ? `\tadd_header Strict-Transport-Security "max-age=${hstsMaxAge}" always;\n` : "";
	const locationPath = basePath ? `${basePath}/` : "/";
	const proxyPass = basePath ? `http://127.0.0.1:${port}/` : `http://127.0.0.1:${port}`;
	const pathRedirect = basePath && basePath.length > 0 ? `\tlocation = ${basePath} {\n\t\treturn 301 ${basePath}/;\n\t}\n` : "";
	const bodyLimitMiB = Math.ceil(MAX_BACKUP_UPLOAD_TRANSPORT_BYTES / MIB);

	return `# WebSocket upgrades (realtime, event stream): empty unless the client asked for one.
map $http_upgrade $connection_upgrade {
	default upgrade;
	''      close;
}

# Redirect plain HTTP to HTTPS.
server {
	listen 80;
	server_name ${host};
	return 301 https://$host$request_uri;
}

# TLS: certificate e.g. via certbot --nginx
server {
	listen 443 ssl;
	server_name ${host};
	ssl_protocols TLSv1.2 TLSv1.3;
${hstsLine}
	# Match the server's upload transport ceiling; per-route caps are enforced by the server.
	client_max_body_size ${bodyLimitMiB}m;
${pathRedirect}
	location ${locationPath} {
		proxy_pass ${proxyPass};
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
	const parsedPublicUrl = publicUrl === null ? undefined : parseAppPublicUrl(publicUrl);
	const checks: RemoteAccessCheck[] = [];

	checks.push(
		publicUrl && parsedPublicUrl
			? { id: "public-url", ok: true, code: "remote_access.public_url_set", params: { publicUrl } }
			: { id: "public-url", ok: false, code: "remote_access.public_url_missing" },
	);

	const isHttps = parsedPublicUrl?.protocol === "https:";
	if (!parsedPublicUrl) checks.push({ id: "https", ok: null, code: "remote_access.https_no_public_url" });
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
			: {
					id: "trusted-proxy",
					ok: loopbackBind ? false : null,
					code: "remote_access.trusted_proxy_missing",
				},
	);

	let reachable: Awaited<ReturnType<typeof checkSelfReachable>> | null = null;
	if (parsedPublicUrl) {
		reachable = await checkSelfReachable(parsedPublicUrl);
	}
	if (reachable === null) checks.push({ id: "reachable", ok: null, code: "remote_access.reachable_not_configured" });
	else if (reachable.ok) checks.push({ id: "reachable", ok: true, code: "remote_access.reachable_ok" });
	else checks.push({ id: "reachable", ok: false, code: "remote_access.reachable_failed", params: { reason: reachable.reason } });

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
