import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { serverConfig } from "@/config/server/server.config";
import { pluginUiSettingsService } from "@/plugins/lifecycle/plugin-ui-settings.service";
import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";
import { getFileStats } from "@/utils/filesystem/file.utils";

import { stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../../tests/helpers/module-mock.helper";
import { checkPropertyAsync, custom } from "../../../../../tests/helpers/property.helper";
import { pluginsUiRoutes } from "./plugins-ui.routes";

let fileStatsCalls = 0;
const realGetFileStats = getFileStats;

mockModuleWithRealExports("@/utils/filesystem/file.utils", {
	getFileStats: async (path: string) => {
		fileStatsCalls += 1;

		return await realGetFileStats(path);
	},
});

const PLUGIN_ID = "org.example.ui";
const DIRECTORY = "ui-test-plugin-dir";

let root: string;
let pluginDir: string;
let originalPluginsPath: string;
let pluginState: "enabled" | "disabled" | undefined;
let hiddenByPlugin: Map<string, ReadonlySet<string>>;
const stubs: Array<{ restore(): void }> = [];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "reelvault-plugin-ui-"));
	pluginDir = join(root, DIRECTORY);
	mkdirSync(pluginDir);
	pluginState = "enabled";
	hiddenByPlugin = new Map();
	fileStatsCalls = 0;

	originalPluginsPath = serverConfig.paths.plugins;
	serverConfig.paths.plugins = root;
	stubs.push(
		stubMethod(pluginManager, "getPluginDirectoryName", () => Promise.resolve(DIRECTORY)),
		stubMethod(pluginRegistry, "get", () => (pluginState ? { state: pluginState, manifest: { entry: "./dist/index.js" } } : undefined)),
		stubMethod(pluginUiSettingsService, "getHiddenByPlugin", () => Promise.resolve(hiddenByPlugin)),
	);
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	serverConfig.paths.plugins = originalPluginsPath;
	removeTreeSync(root);
});

afterAll(() => {
	restoreModuleMocks();
});

function writeAsset(relative: string, content: string): void {
	const target = join(pluginDir, relative);
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, content);
}

function testApp() {
	return new Elysia().use(domainErrorsMiddleware).use(pluginsUiRoutes);
}

async function get(assetPath: string): Promise<Response> {
	return await testApp().handle(new Request(`http://localhost/plugins/ui/${PLUGIN_ID}/${assetPath}`));
}

test("a disabled or missing plugin no longer serves its UI bundle", async () => {
	pluginState = "disabled";
	let response = await get("dist/ui/index.js");
	expect(response.status).toBe(404);
	expect(((await response.json()) as { code: string }).code).toBe("plugin.not_found");

	pluginState = undefined;
	response = await get("dist/ui/index.js");
	expect(response.status).toBe(404);
	expect(((await response.json()) as { code: string }).code).toBe("plugin.not_found");
});

test("refuses a plugin id outside the id rule before resolving a directory", async () => {
	for (const pluginId of ["bad%20id", "a".repeat(129)]) {
		const response = await testApp().handle(new Request(`http://localhost/plugins/ui/${pluginId}/app.js`));

		expect(response.status).toBe(404);
		expect(((await response.json()) as { code: string }).code).toBe("plugin.not_found");
	}
	expect(fileStatsCalls).toBe(0);
});

test("refuses to serve config.json from a plugin directory", async () => {
	writeAsset("config.json", '{"apiKey":"top-secret"}');

	const response = await get("config.json");
	const payload = (await response.json()) as { statusCode: number; code: string };

	expect(response.status).toBe(403);
	expect(payload).toMatchObject({ statusCode: 403, code: "plugin_ui.forbidden" });
	expect(JSON.stringify(payload)).not.toContain("top-secret");
});

test("refuses extension-less files and dotfiles from a plugin directory", async () => {
	writeAsset(".env", "env-secret");
	writeAsset("config", "config-secret");
	writeAsset("id_rsa", "key-secret");
	writeAsset(".npmrc", "npmrc-secret");
	writeAsset("dist/ui/.hidden.js", "hidden-secret");
	writeAsset("dist/ui/.env", "nested-env-secret");

	for (const [path, secret] of [
		[".env", "env-secret"],
		["config", "config-secret"],
		["id_rsa", "key-secret"],
		[".npmrc", "npmrc-secret"],
		["dist/ui/.hidden.js", "hidden-secret"],
		["dist/ui/.env", "nested-env-secret"],
	] as const) {
		const response = await get(path);
		const body = await response.text();

		expect(response.status).toBe(403);
		expect((JSON.parse(body) as { code: string }).code).toBe("plugin_ui.forbidden");
		expect(body).not.toContain(secret);
	}
});

test("refuses assets under a hidden directory segment or with a dot-prefixed double-dot name", async () => {
	writeAsset(".hidden/app.js", "hidden-dir-secret");
	writeAsset("..hidden.js", "double-dot-secret");
	writeAsset("dist/ui/.hidden/deep.js", "nested-hidden-secret");

	for (const [path, secret] of [
		[".hidden/app.js", "hidden-dir-secret"],
		["..hidden.js", "double-dot-secret"],
		["dist/ui/.hidden/deep.js", "nested-hidden-secret"],
	] as const) {
		const response = await get(path);
		const body = await response.text();

		expect(response.status).toBe(403);
		expect((JSON.parse(body) as { code: string }).code).toBe("plugin_ui.forbidden");
		expect(body).not.toContain(secret);
	}
});

test("serves a plugin UI script whose filename contains dots inside the name", async () => {
	writeAsset("dist/ui/app.min.js", 'console.log("minified");');

	const response = await get("dist/ui/app.min.js");

	expect(response.status).toBe(200);
	expect(await response.text()).toBe('console.log("minified");');
});

test("serves an allowlisted plugin UI script with its JavaScript content type", async () => {
	writeAsset("dist/ui/app.js", 'console.log("ui");');

	const response = await get("dist/ui/app.js");

	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
	expect(await response.text()).toBe('console.log("ui");');
});

test("refuses a symlinked UI asset whose target leaves the plugin directory or is not servable", async () => {
	writeFileSync(join(root, "outside-secret.js"), "outside-secret");
	writeAsset("config.json", "config-secret");
	writeAsset("dist/index.js", "server-entry-secret");
	mkdirSync(join(pluginDir, "dist", "ui"), { recursive: true });
	symlinkSync(join(root, "outside-secret.js"), join(pluginDir, "dist", "ui", "linked.js"));
	symlinkSync(join(pluginDir, "config.json"), join(pluginDir, "dist", "ui", "config-link.js"));
	symlinkSync(join(pluginDir, "dist", "index.js"), join(pluginDir, "dist", "ui", "entry-link.js"));

	for (const [path, secret] of [
		["dist/ui/linked.js", "outside-secret"],
		["dist/ui/config-link.js", "config-secret"],
		["dist/ui/entry-link.js", "server-entry-secret"],
	] as const) {
		const response = await get(path);
		const body = await response.text();

		expect(response.status).toBe(403);
		expect((JSON.parse(body) as { code: string }).code).toBe("plugin_ui.forbidden");
		expect(body).not.toContain(secret);
	}
});

test("refuses to serve the plugin's server entry module and installed dependencies", async () => {
	writeAsset("dist/index.js", 'export const secret = "server-side-key";');
	writeAsset("node_modules/dep/index.js", "export default 1;");
	writeAsset("dist/ui/node_modules/dep/index.js", "export default 3;");
	writeAsset("dist/ui/widget.js", "export default 2;");

	for (const path of ["dist/index.js", "node_modules/dep/index.js", "dist/ui/node_modules/dep/index.js"]) {
		const response = await get(path);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({ code: "plugin_ui.forbidden" });
	}
	expect((await get("dist/ui/widget.js")).status).toBe(200);
});

test("requires a session for the role-filtered UI manifest", async () => {
	const response = await testApp().handle(new Request("http://localhost/plugins/ui/manifest"));
	const payload = (await response.json()) as { code: string };

	expect(response.status).toBe(401);
	expect(payload.code).toBe("auth.session_invalid");
});

test("refuses HTML files and extension-less SPA fallbacks", async () => {
	writeAsset("dist/ui/index.html", "<html>nearest-entry</html>");
	writeAsset("index.html", "<html>root-entry</html>");
	mkdirSync(join(pluginDir, "d1", "d2", "d3", "d4", "d5", "d6", "d7"), { recursive: true });

	for (const path of ["dist/ui/index.html", "index.html", "dist/ui/report/42", "d1/d2/d3/d4/d5/d6/d7/page"]) {
		const response = await get(path);
		const payload = (await response.json()) as { code: string };

		expect(response.status).toBe(path.endsWith(".html") ? 403 : 404);
		expect(payload.code).toBe(path.endsWith(".html") ? "plugin_ui.forbidden" : "plugin_ui.asset_not_found");
	}
});

test("answers asset_not_found for a missing file with an extension", async () => {
	const response = await get("dist/ui/index.js");
	const payload = (await response.json()) as { code: string };

	expect(response.status).toBe(404);
	expect(payload.code).toBe("plugin_ui.asset_not_found");
});

test("answers asset_not_found when no index.html exists above the request", async () => {
	const response = await get("dist/ui/report/42");
	const payload = (await response.json()) as { code: string };

	expect(response.status).toBe(404);
	expect(payload.code).toBe("plugin_ui.asset_not_found");
});

test("returns the plugin id in an asset-not-found error", async () => {
	const response = await get("dist/ui/missing.js");
	const payload = (await response.json()) as { code: string; params: { pluginId: string } };

	expect(response.status).toBe(404);
	expect(payload.code).toBe("plugin_ui.asset_not_found");
	expect(payload.params).toEqual({ pluginId: PLUGIN_ID });
});

test("does not fall back to a SPA entry for a missing file that has an extension", async () => {
	writeAsset("dist/ui/index.html", "<html>spa-entry</html>");

	const response = await get("dist/ui/stale-chunk.js");

	expect(response.status).toBe(404);
	expect(((await response.json()) as { code: string }).code).toBe("plugin_ui.asset_not_found");
});

test("keeps an existing CORS origin instead of overwriting it with a wildcard", async () => {
	writeAsset("dist/ui/app.js", 'console.log("ui");');
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.onBeforeHandle(({ set }) => {
			set.headers["access-control-allow-origin"] = "https://ui.example.test";
		})
		.use(pluginsUiRoutes);

	const response = await app.handle(new Request(`http://localhost/plugins/ui/${PLUGIN_ID}/dist/ui/app.js`));

	expect(await response.text()).toBe('console.log("ui");');
	expect(response.headers.get("access-control-allow-origin")).toBe("https://ui.example.test");
});

test("refuses to serve a directory as a plugin UI file", async () => {
	mkdirSync(join(pluginDir, "dist", "ui", "assets"), { recursive: true });

	const response = await get("dist/ui/assets");
	const payload = (await response.json()) as { code: string };

	expect(response.status).toBe(404);
	expect(payload.code).toBe("plugin_ui.asset_not_found");
});

test("does not stat a missing plugin UI asset twice within the cache window", async () => {
	const first = await get("dist/ui/missing-bundle.js");
	const second = await get("dist/ui/missing-bundle.js");

	expect(first.status).toBe(404);
	expect(second.status).toBe(404);
	expect(fileStatsCalls).toBe(1);
});

test("stats a served asset once and answers its size and mtime as the ETag", async () => {
	writeAsset("dist/ui/app.js", "console.log(1);");
	const fixed = new Date(1700000000000);
	utimesSync(join(pluginDir, "dist/ui/app.js"), fixed, fixed);

	const response = await get("dist/ui/app.js");

	expect(response.status).toBe(200);
	expect(response.headers.get("etag")).toBe('"15-1700000000000"');
	expect(await response.text()).toBe("console.log(1);");
	expect(fileStatsCalls).toBe(1);

	fileStatsCalls = 0;
	const revalidated = await testApp().handle(
		new Request(`http://localhost/plugins/ui/${PLUGIN_ID}/dist/ui/app.js`, { headers: { "if-none-match": '"15-1700000000000"' } }),
	);

	expect(revalidated.status).toBe(304);
	expect(await revalidated.text()).toBe("");
	expect(fileStatsCalls).toBe(1);
});

test("answers an empty asset without an ETag", async () => {
	writeAsset("dist/ui/empty.js", "");
	const fixed = new Date(1700000000000);
	utimesSync(join(pluginDir, "dist/ui/empty.js"), fixed, fixed);

	const response = await get("dist/ui/empty.js");

	expect(response.status).toBe(200);
	expect(response.headers.get("etag")).toBeNull();
	expect(await response.text()).toBe("");
});

test("no requested path ever serves the server entry or an installed dependency", async () => {
	const SERVER_SENTINEL = "server-entry-sentinel";
	const DEPENDENCY_SENTINEL = "dependency-sentinel";
	writeAsset("dist/index.js", `export const secret = "${SERVER_SENTINEL}";`);
	writeAsset("node_modules/dep/index.js", `export default "${DEPENDENCY_SENTINEL}";`);
	writeAsset("dist/ui/widget.js", "export default 'ui';");
	const segments = ["dist", "ui", "widget.js", "index.js", "node_modules", "dep", "..", ".", "", "index.html"];

	await checkPropertyAsync(
		custom((random) => {
			const prefix = Array.from({ length: Math.floor(random() * 3) }, () => segments[Math.floor(random() * segments.length)] ?? "dist");
			const lead = prefix.length > 0 ? `${prefix.join("/")}/` : "";
			const roll = random();
			if (roll < 0.4) return `${lead}dist/index.js`;
			if (roll < 0.8) return `${lead}node_modules/dep/index.js`;

			return Array.from({ length: 1 + Math.floor(random() * 4) }, () => segments[Math.floor(random() * segments.length)] ?? "dist").join(
				"/",
			);
		}),
		async (assetPath) => {
			const body = await (await get(assetPath)).text();

			expect(body).not.toContain(SERVER_SENTINEL);
			expect(body).not.toContain(DEPENDENCY_SENTINEL);
		},
		{ runs: 50, seed: 0x55494153 },
	);
});

test("serves a deeply nested UI asset", async () => {
	writeAsset("dist/ui/assets/chunks/deep.js", "export default 'deep';");

	const response = await get("dist/ui/assets/chunks/deep.js");

	expect(response.status).toBe(200);
	expect(await response.text()).toBe("export default 'deep';");
});

test("answers asset_not_found for encoded traversal instead of leaving the plugin directory", async () => {
	writeFileSync(join(root, "outside.js"), "outside-sentinel");

	for (const path of ["..%2f..%2foutside.js", "%2e%2e%2f%2e%2e%2foutside.js"]) {
		const response = await get(path);
		const body = await response.text();

		expect(response.status).toBe(404);
		expect((JSON.parse(body) as { code: string }).code).toBe("plugin_ui.asset_not_found");
		expect(body).not.toContain("outside-sentinel");
	}
});

test("refuses an absolute path instead of leaving the plugin directory", async () => {
	const response = await get("/etc/passwd");
	const payload = (await response.json()) as { code: string };

	expect(response.status).toBe(403);
	expect(payload.code).toBe("plugin_ui.forbidden");
});

test("does not leave the plugin directory for an encoded absolute path", async () => {
	writeAsset("index.html", "<html>root-entry</html>");

	const response = await get("%2fetc%2fpasswd");
	const payload = (await response.json()) as { code: string };

	expect(response.status).toBe(404);
	expect(payload.code).toBe("plugin_ui.asset_not_found");
});

test("stops serving a plugin's UI assets when the administrator hides its whole interface", async () => {
	writeAsset("dist/ui/app.js", 'console.log("hidden");');
	hiddenByPlugin = new Map([[PLUGIN_ID, new Set(["*"])]]);

	const response = await get("dist/ui/app.js");
	const payload = (await response.json()) as { code: string };

	expect(response.status).toBe(404);
	expect(payload.code).toBe("plugin.not_found");
});

test("refuses an empty asset path", async () => {
	const response = await get("");
	const payload = (await response.json()) as { code: string };

	expect(response.status).toBe(403);
	expect(payload.code).toBe("plugin_ui.forbidden");
});

test("refuses the server entry path when the entry file does not exist on disk", async () => {
	writeAsset("dist/ui/index.js", "export default 'ui';");

	const entryResponse = await get("dist/index.js");
	const payload = (await entryResponse.json()) as { code: string };

	expect(entryResponse.status).toBe(403);
	expect(payload.code).toBe("plugin_ui.forbidden");
	expect((await get("dist/ui/index.js")).status).toBe(200);
});

test("serves assets from a directory whose name contains node_modules", async () => {
	writeAsset("dist/ui/node_modules-backup/widget.js", "export default 'backup';");

	const response = await get("dist/ui/node_modules-backup/widget.js");

	expect(response.status).toBe(200);
	expect(await response.text()).toBe("export default 'backup';");
});

test("does not serve a directory's index.html for an extension-less directory request", async () => {
	writeAsset("dist/ui/report/index.html", "<html>report-entry</html>");

	const response = await get("dist/ui/report");
	const payload = (await response.json()) as { code: string };

	expect(response.status).toBe(404);
	expect(payload.code).toBe("plugin_ui.asset_not_found");
});

test("refuses an extension-less nested path even when a root index.html exists", async () => {
	writeAsset("index.html", "<html>root-entry</html>");
	mkdirSync(join(pluginDir, "d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8"), { recursive: true });

	const response = await get("d1/d2/d3/d4/d5/d6/d7/d8/page");
	const payload = (await response.json()) as { code: string };

	expect(response.status).toBe(404);
	expect(payload.code).toBe("plugin_ui.asset_not_found");
});

test("serves UI assets through a symlinked plugin directory without serving its server entry", async () => {
	const realDir = join(root, "real-plugin-dir");
	mkdirSync(join(realDir, "dist", "ui"), { recursive: true });
	writeFileSync(join(realDir, "dist", "ui", "index.js"), "linked-ui");
	writeFileSync(join(realDir, "dist", "index.js"), "linked-server-sentinel");
	rmSync(pluginDir, { recursive: true, force: true });
	symlinkSync(realDir, pluginDir, "dir");

	const response = await get("dist/ui/index.js");

	expect(response.status).toBe(200);
	expect(await response.text()).toBe("linked-ui");

	const entryResponse = await get("dist/index.js");
	const entryBody = await entryResponse.text();

	expect(entryResponse.status).toBe(403);
	expect((JSON.parse(entryBody) as { code: string }).code).toBe("plugin_ui.forbidden");
	expect(entryBody).not.toContain("linked-server-sentinel");
});
