import { serverConfig } from "@/config/server/server.config";
import { isLocalClientAddress } from "@/utils/http/client-ip.utils";
import { isLocalNetworkHost } from "@/utils/http/origin-trust.utils";

/** Quality profile selected from the network the playback request arrived on. */
export type NetworkQualityProfile = "lan" | "wan";

export interface QualityProfile {
	readonly name: NetworkQualityProfile;
	/** Bitrate ceiling in kbps; 0 means the profile is unconfigured and does not cap the stream. */
	readonly bitrateKbps: number;
}

/**
 * The client IP is already resolved and stamped by the request middleware —
 * a caller-supplied hint would be client-controlled and could claim LAN to
 * bypass a WAN cap. An unknown address falls back to the conservative WAN profile.
 */
export function classifyNetwork(clientIp: string | null | undefined): NetworkQualityProfile {
	// `isLocalClientAddress` covers the local IPv6 ranges (unique-local,
	// link-local, loopback) that the hostname matcher does not; the hostname
	// branch keeps local names (`.lan`, CGNAT) classified as LAN.
	if (clientIp && (isLocalClientAddress(clientIp) || isLocalNetworkHost(clientIp))) return "lan";

	return "wan";
}

export function resolveQualityProfile(network: NetworkQualityProfile): QualityProfile {
	if (network === "lan") return { name: "lan", bitrateKbps: serverConfig.stream.lanQualityProfileKbps };

	return { name: "wan", bitrateKbps: serverConfig.stream.wanQualityProfileKbps };
}
