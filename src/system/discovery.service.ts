import { networkInterfaces } from "node:os";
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

/**
 * The IPv4 address this host uses on the network the sender is on, so a multi-homed host advertises the interface the
 * phone can reach. Falls back to the first external IPv4 address when no interface shares the sender's network.
 */
export function lanAddressFor(sender: string, interfaces: InterfaceTable): string | undefined {
	const senderNumber = ipv4ToNumber(sender);
	const external = Object.values(interfaces)
		.flatMap((infos) => infos ?? [])
		.filter((info) => info.family === "IPv4" && !info.internal);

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

	return host.includes(":") ? `http://[${host}]:${input.port}` : `http://${host}:${input.port}`;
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
}

/**
 * Answers the LAN discovery probe with a short description of this server. It is a supervisor: the socket is bound once, at
 * boot, and released at shutdown. It never throws on traffic it does not understand.
 */
export class DiscoveryService {
	readonly serviceName = "DiscoveryService";

	private readonly options: Required<DiscoveryOptions>;
	private readonly replies = new InMemoryRateLimiter();
	private socket: udp.Socket<"buffer"> | undefined;
	private identity: DiscoveryIdentity | undefined;

	constructor(options: DiscoveryOptions = {}) {
		this.options = {
			enabled: options.enabled ?? (() => serverConfig.discovery.enabled),
			port: options.port ?? (() => serverConfig.discovery.port),
			announceable: options.announceable ?? announceableOnThisServer,
			identity: options.identity ?? defaultIdentity,
			advertisedAddress: options.advertisedAddress ?? advertisedAddressForSender,
		};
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

	private answer(listener: udp.Socket<"buffer">, data: Uint8Array, senderPort: number, sender: string): void {
		try {
			if (!(this.identity && isDiscoveryProbe(data) && isLanSender(sender))) return;

			const address = this.options.advertisedAddress(sender);
			if (!address) return;
			if (!this.replies.consume(sender, REPLIES_PER_SOURCE, REPLY_WINDOW_MS).allowed) return;

			const reply: ServerDiscoveryReply = { ...this.identity, address };
			listener.send(Buffer.from(JSON.stringify(reply), "utf8"), senderPort, sender);
		} catch (error) {
			logger.debug("Discovery reply was not sent", { sender, error });
		}
	}
}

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

export const discoveryService = new DiscoveryService();
