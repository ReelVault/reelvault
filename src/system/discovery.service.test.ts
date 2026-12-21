import { afterEach, expect, test } from "bun:test";
import type { NetworkInterfaceInfo } from "node:os";
import { join } from "node:path";

import { SERVER_DISCOVERY_PROBE } from "@reelvault/sdk/common";

import { useTempDir } from "../../tests/helpers/temp-dir.helper";
import {
	advertisedAddressFor,
	type DiscoveryReplySocket,
	DiscoveryService,
	isDiscoveryProbe,
	isLanSender,
	lanBaseUrls,
	lanEndpoints,
	loadOrCreateInstanceId,
} from "./discovery.service";

const IDENTITY = { id: "2f6c1a7e-9d3b-4c1e-8a57-0f3e6b9d2c11" };
const ADDRESS = "http://192.168.1.20:3030";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REPLY_TIMEOUT_MS = 2_000;
const QUIET_MS = 200;
const CLOCK_MS = 1_700_000_000_000;

const cleanups: Array<() => void | Promise<void>> = [];
const tempDir = useTempDir();

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function startService(port = 0, enabled = true): Promise<DiscoveryService> {
	const service = new DiscoveryService({
		enabled: () => enabled,
		port: () => port,
		announceable: () => true,
		identity: async () => IDENTITY,
		advertisedAddress: () => ADDRESS,
	});
	await service.start();
	cleanups.push(() => service.stop());

	return service;
}

/**
 * Sends each datagram from a loopback client and collects the replies. It resolves once `expected` replies arrived, then waits
 * `quietMs` so that a reply the server should not have sent still shows up in the result.
 */
async function exchange(port: number, datagrams: string[], expected: number, quietMs = 0): Promise<string[]> {
	const replies: string[] = [];
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const timeout = setTimeout(() => reject(new Error(`received ${replies.length} of ${expected} replies`)), REPLY_TIMEOUT_MS);
	const client = await Bun.udpSocket({
		hostname: "127.0.0.1",
		socket: {
			data: (_socket, data) => {
				replies.push(Buffer.from(data).toString("utf8"));
				if (replies.length === expected) resolve();
			},
		},
	});

	try {
		for (const datagram of datagrams) client.send(Buffer.from(datagram, "utf8"), port, "127.0.0.1");
		await promise;
		await Bun.sleep(quietMs);

		return replies;
	} finally {
		clearTimeout(timeout);
		client.close();
	}
}

function lanInterface(address: string, netmask: string): NetworkInterfaceInfo {
	return { address, netmask, family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: `${address}/24` };
}

test("answers the exact probe from a LAN sender with its identity and the address to announce", async () => {
	const service = await startService();
	expect(service.isListening()).toBe(true);

	const [reply] = await exchange(service.boundPort() ?? 0, [SERVER_DISCOVERY_PROBE], 1);

	expect(JSON.parse(reply ?? "")).toEqual({ id: IDENTITY.id, address: ADDRESS });
});

test("answers at most five probes from one sender in a window", async () => {
	const service = await startService();

	const replies = await exchange(
		service.boundPort() ?? 0,
		Array.from({ length: 7 }, () => SERVER_DISCOVERY_PROBE),
		5,
		QUIET_MS,
	);

	expect(replies).toHaveLength(5);
});

/** Starts a listener on an ephemeral port whose budgets read the given clock; the socket is only there to satisfy `start`. */
async function startWithClock(now: () => number): Promise<DiscoveryService> {
	const service = new DiscoveryService({
		enabled: () => true,
		port: () => 0,
		announceable: () => true,
		identity: async () => IDENTITY,
		advertisedAddress: () => ADDRESS,
		now,
	});
	await service.start();
	cleanups.push(() => service.stop());

	return service;
}

/** A stand-in for the bound socket that keeps every reply it is asked to send. */
function replyRecorder(): { socket: DiscoveryReplySocket; replies: string[] } {
	const replies: string[] = [];

	return {
		socket: {
			send: (data) => {
				replies.push(Buffer.from(data).toString("utf8"));

				return data.byteLength;
			},
		},
		replies,
	};
}

test("many distinct LAN senders in one second share a budget of twenty replies", async () => {
	const service = await startWithClock(() => CLOCK_MS);
	const recorder = replyRecorder();
	const probe = new TextEncoder().encode(SERVER_DISCOVERY_PROBE);

	for (let index = 0; index < 50; index++) service.answer(recorder.socket, probe, 40000, `10.0.${index}.7`);

	expect(recorder.replies).toHaveLength(20);
});

test("the global reply budget refills as time passes", async () => {
	let now = CLOCK_MS;
	const service = await startWithClock(() => now);
	const recorder = replyRecorder();
	const probe = new TextEncoder().encode(SERVER_DISCOVERY_PROBE);
	for (let index = 0; index < 50; index++) service.answer(recorder.socket, probe, 40000, `10.0.${index}.7`);

	now += 1_000;
	for (let index = 50; index < 100; index++) service.answer(recorder.socket, probe, 40000, `10.0.${index}.7`);

	expect(recorder.replies).toHaveLength(40);
});

test("does not bind the discovery port while discovery is switched off", async () => {
	const service = await startService(0, false);

	expect(service.isListening()).toBe(false);
});

test("a loopback-only server does not bind the discovery port, since no device could reach its reply", async () => {
	const service = new DiscoveryService({
		enabled: () => true,
		port: () => 0,
		announceable: () => false,
		identity: async () => IDENTITY,
		advertisedAddress: () => ADDRESS,
	});
	await service.start();

	expect(service.isListening()).toBe(false);
});

test("a datagram other than the probe gets no reply, while the probe sent with it does", async () => {
	const service = await startService();

	const replies = await exchange(service.boundPort() ?? 0, ["REELVAULT_DISCOVER_V2", SERVER_DISCOVERY_PROBE], 1, QUIET_MS);

	expect(replies).toHaveLength(1);
});

test("with discovery switched off the port stays free for another listener", async () => {
	const probe = await Bun.udpSocket({ hostname: "0.0.0.0", port: 0 });
	const port = probe.port;
	probe.close();
	await startService(port, false);

	const other = await Bun.udpSocket({ hostname: "0.0.0.0", port });
	cleanups.push(() => other.close());

	expect(other.port).toBe(port);
});

test("a discovery port that is already taken leaves discovery off without failing the start", async () => {
	const blocker = await Bun.udpSocket({ hostname: "0.0.0.0", port: 0 });
	cleanups.push(() => blocker.close());

	const service = await startService(blocker.port);

	expect(service.isListening()).toBe(false);
});

test("the instance id survives a restart: the same data directory gives the same id back", async () => {
	const directory = tempDir();

	const first = await loadOrCreateInstanceId(directory);

	expect(first).toMatch(UUID_PATTERN);
	expect(await loadOrCreateInstanceId(directory)).toBe(first);
});

test("a stored instance id that is not a UUID is replaced with a fresh one", async () => {
	const directory = tempDir();
	await Bun.write(join(directory, "server-instance.id"), "not-a-uuid\n");

	const id = await loadOrCreateInstanceId(directory);

	expect(id).toMatch(UUID_PATTERN);
	expect(await loadOrCreateInstanceId(directory)).toBe(id);
});

test.each([
	["the exact probe", SERVER_DISCOVERY_PROBE, true],
	["the probe with a trailing newline", `${SERVER_DISCOVERY_PROBE}\n`, false],
	["another protocol version", "REELVAULT_DISCOVER_V2", false],
	["an empty packet", "", false],
])("a datagram of %s is treated as a probe: %p", (_label, datagram, expected) => {
	expect(isDiscoveryProbe(new TextEncoder().encode(datagram))).toBe(expected);
});

test.each([
	["192.168.1.20", true],
	["10.0.0.5", true],
	["172.16.4.1", true],
	["172.32.0.1", false],
	["169.254.7.7", true],
	["100.64.0.7", true],
	["127.0.0.1", true],
	["8.8.8.8", false],
	["not-an-address", false],
])("a probe from %s is answered: %p", (sender, expected) => {
	expect(isLanSender(sender)).toBe(expected);
});

test("announces the public origin over every other rule", () => {
	expect(
		advertisedAddressFor({
			publicOrigin: "https://reelvault.example",
			bindHost: "127.0.0.1",
			port: 3030,
			sender: "192.168.1.9",
			interfaces: {},
		}),
	).toBe("https://reelvault.example");
});

test("stays silent for a server bound to loopback when no public origin is set", () => {
	expect(
		advertisedAddressFor({ publicOrigin: undefined, bindHost: "127.0.0.1", port: 3030, sender: "192.168.1.9", interfaces: {} }),
	).toBeUndefined();
});

test("advertises https for LAN addresses when APP_SECURE is enabled", () => {
	expect(
		advertisedAddressFor({
			publicOrigin: undefined,
			bindHost: "192.168.1.20",
			port: 3030,
			sender: "192.168.1.9",
			interfaces: {},
			secure: true,
		}),
	).toBe("https://192.168.1.20:3030");
	expect(lanBaseUrls({ bindHost: "192.168.1.20", port: 3030, interfaces: {}, secure: true })).toEqual(["https://192.168.1.20:3030"]);
});

test("announces the bound LAN address when the server is bound to one", () => {
	expect(
		advertisedAddressFor({ publicOrigin: undefined, bindHost: "192.168.1.20", port: 3030, sender: "192.168.1.9", interfaces: {} }),
	).toBe(ADDRESS);
});

test("on a wildcard bind announces the interface on the sender's network", () => {
	const interfaces = {
		eth0: [lanInterface("10.0.0.5", "255.255.255.0")],
		wlan0: [lanInterface("192.168.1.20", "255.255.255.0")],
	};

	expect(advertisedAddressFor({ publicOrigin: undefined, bindHost: "0.0.0.0", port: 3030, sender: "192.168.1.9", interfaces })).toBe(
		ADDRESS,
	);
});

test("on a wildcard bind falls back to the first external interface when none shares the sender's network", () => {
	const interfaces = { eth0: [lanInterface("10.0.0.5", "255.255.255.0")] };

	expect(advertisedAddressFor({ publicOrigin: undefined, bindHost: "0.0.0.0", port: 3030, sender: "192.168.1.9", interfaces })).toBe(
		"http://10.0.0.5:3030",
	);
});

test("lists the bound address for a server bound to one address", () => {
	expect(lanBaseUrls({ bindHost: "192.168.1.20", port: 3030, interfaces: {} })).toEqual([ADDRESS]);
});

test("lists no address for a server bound to loopback, which no other device can reach", () => {
	const interfaces = { eth0: [lanInterface("192.168.1.20", "255.255.255.0")] };

	expect(lanBaseUrls({ bindHost: "127.0.0.1", port: 3030, interfaces })).toEqual([]);
});

test("lists each external IPv4 address on a wildcard bind, in the order the host lists them, without loopback or IPv6", () => {
	const interfaces = {
		lo: [{ ...lanInterface("127.0.0.1", "255.0.0.0"), internal: true }],
		eth0: [lanInterface("10.0.0.5", "255.255.255.0")],
		wlan0: [lanInterface("192.168.1.20", "255.255.255.0")],
		eth1: [ipv6Interface("fd00::5")],
	};

	expect(lanBaseUrls({ bindHost: "0.0.0.0", port: 3030, interfaces })).toEqual(["http://10.0.0.5:3030", ADDRESS]);
});

test("lists no address on a wildcard bind when the host has no external IPv4 interface", () => {
	const interfaces = { lo: [{ ...lanInterface("127.0.0.1", "255.0.0.0"), internal: true }] };

	expect(lanBaseUrls({ bindHost: "0.0.0.0", port: 3030, interfaces })).toEqual([]);
});

function ipv6Interface(address: string): NetworkInterfaceInfo {
	return {
		address,
		netmask: "ffff:ffff:ffff:ffff::",
		family: "IPv6",
		mac: "00:00:00:00:00:00",
		internal: false,
		cidr: `${address}/64`,
		scopeid: 2,
	};
}

test("lists every non-loopback IPv4 and IPv6 interface with family labels on a wildcard bind", () => {
	const interfaces = {
		lo: [{ ...lanInterface("127.0.0.1", "255.0.0.0"), internal: true }],
		eth0: [lanInterface("10.0.0.5", "255.255.255.0")],
		wlan0: [ipv6Interface("fe80::1")],
		eth1: [ipv6Interface("fd00::5")],
	};

	expect(lanEndpoints({ bindHost: "::", port: 3030, interfaces })).toEqual([
		{ url: "http://10.0.0.5:3030", address: "10.0.0.5", family: "IPv4", interface: "eth0", label: "eth0 (IPv4)" },
		{ url: "http://[fe80::1%25wlan0]:3030", address: "fe80::1", family: "IPv6", interface: "wlan0", label: "wlan0 (IPv6)" },
		{ url: "http://[fd00::5]:3030", address: "fd00::5", family: "IPv6", interface: "eth1", label: "eth1 (IPv6)" },
	]);
});
