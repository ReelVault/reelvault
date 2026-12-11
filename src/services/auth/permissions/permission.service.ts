import type { BootstrapResponse, Permission, User } from "@reelvault/sdk/common";
import type { ResolvedProfilePolicy } from "@/services/users/profiles/profile-policy.service";

/** The account shape the permission decision needs; `null` is an anonymous request. */
type Principal = Pick<User, "role"> | null | undefined;

type Navigation = BootstrapResponse["navigation"];

/** Only the two policy flags that change which pages this session should be offered. */
type NavigationPolicy = Pick<ResolvedProfilePolicy, "blockPlayback" | "blockProfileCreation">;

/**
 * Admin owns every server-owned permission. The `adminOnly` route macro stays
 * the enforcement fast-path; this list only tells clients what to offer.
 */
const ADMIN_PERMISSIONS: readonly Permission[] = Object.freeze([
	"admin.access",
	"library.manage",
	"metadata.edit",
	"metadata.delete",
	"metadata.refresh",
	"media.manage",
	"user.manage",
	"plugin.manage",
	"server.update",
	"settings.manage",
	"audit.read",
	"download.manage",
	"playback.play",
	"watchlist.manage.own",
]);

/** Self-service defaults: play anything the profile may access, own its watchlist. */
const USER_PERMISSIONS: readonly Permission[] = Object.freeze(["playback.play", "watchlist.manage.own"]);

/**
 * Stable client route ids. They are contract values, not URLs: the client maps
 * them to its own paths. Admin and plugin ids are namespaced so they cannot
 * collide with a user page id.
 *
 * - playback pages need `playback.play`
 * - the watchlist page needs `watchlist.manage.own`
 * - every admin page needs `admin.access`
 * - `hidden` lists the pages this session must not offer
 * - `pluginPages` is reserved for plugin-provided navigation (later WP)
 */
const PLAYBACK_ROUTE_IDS: readonly string[] = Object.freeze([
	"home",
	"library",
	"search",
	"history",
	"collections",
	"playlists",
	"player",
	"settings",
	"my",
]);
const WATCHLIST_ROUTE_IDS: readonly string[] = Object.freeze(["watchlist"]);
const ADMIN_ROUTE_IDS: readonly string[] = Object.freeze([
	"admin.dashboard",
	"admin.libraries",
	"admin.metadata",
	"admin.media",
	"admin.users",
	"admin.plugins",
	"admin.settings",
	"admin.audit",
	"admin.jobs",
	"admin.updates",
	"admin.backups",
]);

/** The permissions of a role. Unknown roles get the self-service defaults; anonymous gets none. */
export function getPermissions(user: Principal): Permission[] {
	if (!user) return [];

	return user.role === "admin" ? [...ADMIN_PERMISSIONS] : [...USER_PERMISSIONS];
}

/**
 * The permissions the client is told about for the active profile. A profile
 * held by a switch-locking policy keeps only the self-service ones, matching
 * the `adminOnly` guard that refuses it.
 */
export function getProfilePermissions(user: Principal, policy: Pick<ResolvedProfilePolicy, "lockSwitching"> | undefined): Permission[] {
	const permissions = getPermissions(user);
	if (!policy?.lockSwitching) return permissions;

	return permissions.filter((permission) => USER_PERMISSIONS.includes(permission));
}

/** A role-based check for use beside the existing route guards, not instead of them. */
export function hasPermission(user: Principal, permission: Permission): boolean {
	return getPermissions(user).includes(permission);
}

/**
 * Static navigation ids derived from the permissions the session holds and the
 * profile policy the server resolved. This is a hint for the client only: every
 * request is still authorized server-side.
 */
export function getNavigation(permissions: readonly Permission[], policy?: NavigationPolicy): Navigation {
	const isAdmin = permissions.includes("admin.access");
	const canPlay = permissions.includes("playback.play");
	const canManageWatchlist = permissions.includes("watchlist.manage.own");
	const hidden = [
		...(isAdmin ? [] : ADMIN_ROUTE_IDS),
		...(canPlay ? [] : PLAYBACK_ROUTE_IDS),
		...(canManageWatchlist ? [] : WATCHLIST_ROUTE_IDS),
	];
	// Profile management lives on "my"; a profile that forbids creating siblings
	// must not offer that page even though its role still holds playback.play.
	if (policy?.blockProfileCreation === true && !hidden.includes("my")) hidden.push("my");
	// A policy that blocks playback keeps browsing: only the player page goes.
	if (policy?.blockPlayback === true && !hidden.includes("player")) hidden.push("player");

	return {
		admin: isAdmin ? [...ADMIN_ROUTE_IDS] : [],
		user: [...(canPlay ? PLAYBACK_ROUTE_IDS : []), ...(canManageWatchlist ? WATCHLIST_ROUTE_IDS : [])],
		hidden,
		pluginPages: [],
	};
}
