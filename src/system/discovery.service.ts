import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";
import { join } from "node:path";
import { SERVER_DISCOVERY_PROBE, type ServerDiscoveryReply } from "@reelvault/sdk/common";
import type { udp } from "bun";
import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { API_CONTRACT_VERSION, SERVER_VERSION } from "@/config/version.constants";
import { fileExists } from "@/utils/file.utils";
import { normalizeHttpUrl } from "@/utils/http.utils";
import { InMemoryRateLimiter } from "@/utils/in-memory.limiter";
import { createLogger } from "@/utils/logger.utils";

/** The name every server announces. A host name would tell the whole LAN which machine and user run the server. */
const DISCOVERY_NAME = "ReelVault";
/**
 * Replies one source address may get per window. A probe is about 20 bytes and a reply several hundred, so this bounds the
 * traffic the listener can send at a victim address.
 */
const REPLIES_PER_SOURCE = 5;
const REPLY_WINDOW_MS = 10_000;
/**
 * Replies the listener sends in total, whatever the sender. The per-source limit alone lets every spoofed LAN address get its
 * own allowance, so the traffic is also bounded as a whole.
 */
const REPLIES_PER_SECOND = 20;
const INSTANCE_ID_FILE = "server-instance.id";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const IPV4_OCTET_PATTERN = /^\d{1,3}$/;
const LOOPBACK_BIND_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1"]);
const WILDCARD_BIND_HOSTS: ReadonlySet<string> = new Set(["0.0.0.0", "::"]);
/** Senders that get an answer: loopback, private and link-local IPv4. A probe from any other address is ignored. */
const LAN_RANGES: ReadonlyArray<readonly [network: string, prefixLength: number]> = [
	["10.0.0.0", 8],
	["172.16.0.0", 12],
	["192.168.0.0", 16],
	["169.254.0.0", 16],
	["127.0.0.0", 8],
];
const PROBE_BYTES = new TextEncoder().encode(SERVER_DISCOVERY_PROBE);
const logger = createLogger("DiscoveryService");

type InterfaceTable = ReturnType<typeof networkInterfaces>;

/** What a reply is written to: the bound socket, or a stand-in in tests. */
export interface DiscoveryReplySocket {
	send(data: Buffer, port: number, address: string): unknown;
}

/**
 * A token bucket: it holds `capacity` replies and gets `perSecond` back each second. An idle listener regains its full budget,
 * and a burst can use at most `capacity` at once.
 */
class TokenBucket {
	private readonly capacity: number;
	private readonly perSecond: number;
	private tokens: number;
	private refilledAt: number;

	constructor(capacity: number, perSecond: number, now: number) {
		this.capacity = capacity;
		this.perSecond = perSecond;
		this.tokens = capacity;
		this.refilledAt = now;
	}

	take(now: number): boolean {
		const elapsedSeconds = Math.max(0, now - this.refilledAt) / 1000;
		this.tokens = Math.min(this.capacity, this.tokens + elapsedSeconds * this.perSecond);
		this.refilledAt = now;
		if (this.tokens < 1) return false;

		this.tokens -= 1;

		return true;
	}
}

/** The fields a server announces about itself. The address is added per reply, because it depends on the sender. */
export interface DiscoveryIdentity {
	readonly name: string;
	readonly id: string;
	readonly version: string;
	readonly apiContractVersion: string;
}

/** An IPv4 dotted quad as an unsigned 32-bit number, or undefined when the text is not one. */
export function ipv4ToNumber(address: string): number | undefined {
	const octets = address.split(".");
	if (octets.length !== 4) return undefined;

	let value = 0;
	for (const octet of octets) {
		if (!IPV4_OCTET_PATTERN.test(octet)) return undefined;

		const part = Number(octet);
		if (part > 255) return undefined;
		value = value * 256 + part;
	}

	return value;
}

function prefixMask(prefixLength: number): number {
	return prefixLength === 0 ? 0 : (0xffff_ffff << (32 - prefixLength)) >>> 0;
}

function sameNetwork(left: number, right: number, mask: number): boolean {
	return (left & mask) >>> 0 === (right & mask) >>> 0;
}

/** Whether a probe came from loopback, a private range or link-local space: the only senders that get an answer. */
export function isLanSender(address: string): boolean {
	const sender = ipv4ToNumber(address);
	if (sender === undefined) return false;

	return LAN_RANGES.some(([network, prefixLength]) => {
		const range = ipv4ToNumber(network);

		return range !== undefined && sameNetwork(sender, range, prefixMask(prefixLength));
	});
}

/** The exact probe and nothing else: a packet of any other length or content gets no reply. */
export function isDiscoveryProbe(data: Uint8Array): boolean {
	return data.byteLength === PROBE_BYTES.byteLength && Buffer.from(data).equals(PROBE_BYTES);
}

/** The external (non-loopback) IPv4 interfaces of this host, in the order the operating system lists them. */
function externalIpv4Infos(interfaces: InterfaceTable): NetworkInterfaceInfo[] {
	return Object.values(interfaces)
		.flatMap((infos) => infos ?? [])
		.filter((info) => info.family === "IPv4" && !info.internal);
}

/** The base URL for a host and port; an IPv6 literal is bracketed. */
function baseUrl(host: string, port: number): string {
	return host.includes(":") ? `http://[${host}]:${port}` : `http://${host}:${port}`;
}

/**
 * The IPv4 address this host uses on the network the sender is on, so a multi-homed host advertises the interface the
 * phone can reach. Falls back to the first external IPv4 address when no interface shares the sender's network.
 */
export function lanAddressFor(sender: string, interfaces: InterfaceTable): string | undefined {
	const senderNumber = ipv4ToNumber(sender);
	const external = externalIpv4Infos(interfaces);

	const sameSubnet = external.find((info) => {
		const address = ipv4ToNumber(info.address);
		const netmask = ipv4ToNumber(info.netmask);

		return senderNumber !== undefined && address !== undefined && netmask !== undefined && sameNetwork(senderNumber, address, netmask);
	});

	return (sameSubnet ?? external.at(0))?.address;
}

export interface AdvertisedAddressInput {
	/** The origin of `APP_PUBLIC_URL`, when the operator set one. It wins over every other rule. */
	readonly publicOrigin: string | undefined;
	/** The host the HTTP server binds to. */
	readonly bindHost: string;
	readonly port: number;
	readonly sender: string;
	readonly interfaces: InterfaceTable;
}

/**
 * The base URL a client should use to reach this server, or undefined when the server does not answer on the LAN. A server
 * bound to loopback stays silent: an address the phone cannot reach would only send it to a dead end.
 */
export function advertisedAddressFor(input: AdvertisedAddressInput): string | undefined {
	if (input.publicOrigin) return input.publicOrigin;
	if (LOOPBACK_BIND_HOSTS.has(input.bindHost)) return undefined;

	const host = WILDCARD_BIND_HOSTS.has(input.bindHost) ? lanAddressFor(input.sender, input.interfaces) : input.bindHost;
	if (!host) return undefined;

	return baseUrl(host, input.port);
}

export interface LanBaseUrlsInput {
	/** The host the HTTP server binds to. */
	readonly bindHost: string;
	readonly port: number;
	readonly interfaces: InterfaceTable;
}

/**
 * Every base URL another device on the LAN can use to reach this server: the bound address when the server is bound to one,
 * or each external IPv4 address when it is bound to every interface. Empty for a server bound to loopback, which no other device
 * can reach.
 */
export function lanBaseUrls(input: LanBaseUrlsInput): string[] {
	if (LOOPBACK_BIND_HOSTS.has(input.bindHost)) return [];
	if (!WILDCARD_BIND_HOSTS.has(input.bindHost)) return [baseUrl(input.bindHost, input.port)];

	return externalIpv4Infos(input.interfaces).map((info) => baseUrl(info.address, input.port));
}

/**
 * The server's identity on the LAN: a random UUID kept in the data directory, so a restart keeps the same id. When the
 * directory cannot be written the id still answers, but it changes on the next start.
 */
export async function loadOrCreateInstanceId(directory: string): Promise<string> {
	const path = join(directory, INSTANCE_ID_FILE);
	if (await fileExists(path)) {
		const stored = (await Bun.file(path).text()).trim();
		if (UUID_PATTERN.test(stored)) return stored;
	}

	const id = crypto.randomUUID();
	try {
		await Bun.write(path, `${id}\n`);
	} catch (error) {
		logger.warn("Could not persist the discovery instance id; it changes on the next start", { path, error });
	}

	return id;
}

export interface DiscoveryOptions {
	/** Whether the listener is wanted. Read when `start` runs. */
	readonly enabled?: () => boolean;
	readonly port?: () => number;
	/** Whether some sender could get a reply. Read when `start` runs: a server reachable only on loopback would bind a silent port. */
	readonly announceable?: () => boolean;
	readonly identity?: () => Promise<DiscoveryIdentity>;
	/** The base URL to announce to one sender, or undefined to stay silent for it. */
	readonly advertisedAddress?: (sender: string) => string | undefined;
	/** The clock the reply budgets read, in milliseconds. */
	readonly now?: () => number;
}

/**
 * Answers the LAN discovery probe with a short description of this server. It is a supervisor: the socket is bound once, at
 * boot, and released at shutdown. It never throws on traffic it does not understand.
 */
export class DiscoveryService {
	readonly serviceName = "DiscoveryService";

	private readonly options: Required<DiscoveryOptions>;
	/** Replies per sender address. */
	private readonly replies = new InMemoryRateLimiter();
	/** Replies across all senders. */
	private readonly globalReplies: TokenBucket;
	private socket: udp.Socket<"buffer"> | undefined;
	private identity: DiscoveryIdentity | undefined;

	constructor(options: DiscoveryOptions = {}) {
		this.options = {
			enabled: options.enabled ?? (() => serverConfig.discovery.enabled),
			port: options.port ?? (() => serverConfig.discovery.port),
			announceable: options.announceable ?? announceableOnThisServer,
			identity: options.identity ?? defaultIdentity,
			advertisedAddress: options.advertisedAddress ?? advertisedAddressForSender,
			now: options.now ?? (() => Date.now()),
		};
		this.globalReplies = new TokenBucket(REPLIES_PER_SECOND, REPLIES_PER_SECOND, this.options.now());
	}

	/**
	 * Binds the listener when it is enabled. It never rejects: a port that is taken, or an identity that cannot be read, is logged
	 * and the server keeps booting without discovery.
	 */
	async start(): Promise<void> {
		if (this.socket || !this.options.enabled()) return;
		if (!this.options.announceable()) {
			logger.info("LAN discovery is off: the server is reachable only on loopback and no public URL is set");

			return;
		}

		const port = this.options.port();
		try {
			this.identity = await this.options.identity();
		} catch (error) {
			logger.warn("LAN discovery is off: the instance identity could not be read", { error });

			return;
		}

		try {
			const socket = await Bun.udpSocket({
				hostname: "0.0.0.0",
				port,
				socket: {
					data: (listener, data, senderPort, sender) => this.answer(listener, data, senderPort, sender),
					error: (_listener, error) => {
						logger.warn("Discovery socket error", { error });
					},
				},
			});
			this.socket = socket;
			logger.info("LAN discovery is answering probes", { port: socket.port });
		} catch (error) {
			logger.warn("LAN discovery is off: the discovery port could not be bound", { port, error });
		}
	}

	/** Closes the listener. Safe to call when it never started, and twice. */
	stop(): void {
		const socket = this.socket;
		if (!socket) return;

		this.socket = undefined;
		socket.close();
		logger.info("LAN discovery stopped");
	}

	isListening(): boolean {
		return this.socket !== undefined;
	}

	boundPort(): number | undefined {
		return this.socket?.port;
	}

	/** Answers one datagram. Public so a test can send from any source address; the socket handler is the only other caller. */
	answer(listener: DiscoveryReplySocket, data: Uint8Array, senderPort: number, sender: string): void {
		try {
			if (!(this.identity && isDiscoveryProbe(data) && isLanSender(sender))) return;

			const address = this.options.advertisedAddress(sender);
			if (!address) return;
			const now = this.options.now();
			if (!this.replies.consume(sender, REPLIES_PER_SOURCE, REPLY_WINDOW_MS, now).allowed) return;
			if (!this.globalReplies.take(now)) return;

			const reply: ServerDiscoveryReply = { ...this.identity, address };
			listener.send(Buffer.from(JSON.stringify(reply), "utf8"), senderPort, sender);
		} catch (error) {
			logger.debug("Discovery reply was not sent", { sender, error });
		}
	}
}

export const discoveryService = new DiscoveryService();

async function defaultIdentity(): Promise<DiscoveryIdentity> {
	return {
		name: DISCOVERY_NAME,
		id: await loadOrCreateInstanceId(env.ROOT_DIR),
		version: SERVER_VERSION,
		apiContractVersion: API_CONTRACT_VERSION,
	};
}

/** The origin of `APP_PUBLIC_URL`, when the operator set one. */
function publicOrigin(): string | undefined {
	return env.APP_PUBLIC_URL ? normalizeHttpUrl(env.APP_PUBLIC_URL).origin : undefined;
}

/** Whether another device can reach this server: an operator-set public URL, or an HTTP bind beyond loopback. */
function announceableOnThisServer(): boolean {
	return publicOrigin() !== undefined || !LOOPBACK_BIND_HOSTS.has(serverConfig.network.host);
}

function advertisedAddressForSender(sender: string): string | undefined {
	return advertisedAddressFor({
		publicOrigin: publicOrigin(),
		bindHost: serverConfig.network.host,
		port: env.APP_PORT,
		sender,
		interfaces: networkInterfaces(),
	});
}

/** What the first-run screen shows about reaching this server from other devices. */
export interface LanAccessStatus {
	readonly lanAddresses: string[];
	readonly discoveryEnabled: boolean;
}

/** The LAN access this host has now: its base URLs on the bound addresses, and whether the discovery listener is answering. */
export function currentLanAccess(): LanAccessStatus {
	return {
		lanAddresses: lanBaseUrls({ bindHost: serverConfig.network.host, port: env.APP_PORT, interfaces: networkInterfaces() }),
		discoveryEnabled: discoveryService.isListening(),
	};
}
