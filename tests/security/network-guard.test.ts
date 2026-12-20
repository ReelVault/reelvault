import { expect, test } from "bun:test";
import net from "node:net";

test("the test preload refuses a real outbound fetch while allowing a local test server", async () => {
	await expect(fetch("https://example.com/")).rejects.toThrow("[test-network-guard]");

	const server = Bun.serve({ port: 0, fetch: () => new Response("local ok") });
	try {
		const response = await fetch(`http://127.0.0.1:${server.port}/`);

		expect(response.status).toBe(200);
		expect(await response.text()).toBe("local ok");
	} finally {
		await server.stop(true);
	}
});

test("the test preload refuses a real outbound TCP connection", () => {
	expect(() => net.connect(80, "192.0.2.1")).toThrow("[test-network-guard]");
});

test("a hostname that merely starts with 127. is not treated as loopback", async () => {
	await expect(fetch("https://127.example.com/")).rejects.toThrow("[test-network-guard]");
	expect(() => net.connect(80, "127.example.com")).toThrow("[test-network-guard]");
});
