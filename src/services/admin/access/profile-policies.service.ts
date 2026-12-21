import type {
	ContentRatingCatalog,
	CreateProfilePolicy,
	ProfilePolicy,
	ProfilePolicyRuleDefinition,
	ProfilePolicyTemplate,
	UpdateProfilePolicy,
} from "@reelvault/sdk/common";

import { DEFAULT_SEEDED_TEMPLATE_IDS, PROFILE_POLICY_TEMPLATES, RATING_SCALES } from "@/config/profile-policy-templates.config";
import { serverConfig } from "@/config/server/server.config";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { countContentRatings } from "@/repositories/catalog/metadata/content-rating.reader";
import { profilePoliciesRepository } from "@/repositories/users/profiles/profile-policies.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { profilePolicyRuleRegistry, toPublicDefinition } from "@/services/users/profiles/profile-policy-rules.registry";
import { listProfilePolicies, toProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { assertFound, DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

const RESOURCE_TYPE = "profile_policy";

function normalizeName(name: string): string {
	const trimmed = name.trim();
	if (trimmed.length === 0)
		throw new DomainError("validation", "Profile policy name is required", { code: "profile_policy.name_required" });

	return trimmed;
}

async function assertNameFree(name: string, excludeId?: string): Promise<void> {
	if (await profilePoliciesRepository.isNameTaken(name, excludeId))
		throw new DomainError("conflict", "A profile policy with this name already exists", { code: "profile_policy.name_conflict" });
}

/**
 * Administrator-owned profile policies. Rules come from the rule registry, so
 * this service never knows what a rule means: it validates, stores and audits.
 */
class ProfilePoliciesService {
	readonly serviceName = "ProfilePoliciesService";
	readonly logger = createLogger("ProfilePoliciesService");

	async list(): Promise<ProfilePolicy[]> {
		return await runSafely(this, "list", async () => await listProfilePolicies());
	}

	async create(body: CreateProfilePolicy, context?: AdminAuditContext): Promise<ProfilePolicy> {
		return await runSafely(this, "create", async () => {
			const name = normalizeName(body.name);
			await assertNameFree(name);
			const rules = profilePolicyRuleRegistry.applyPatch({}, body.rules ?? {});
			const row = await profilePoliciesRepository.create({ name, description: body.description ?? null, rules });
			const policy = toProfilePolicy(row, 0);
			recordAuditSafe({ action: "create", resourceType: RESOURCE_TYPE, resourceId: row.id, after: policy, context }, this.logger);

			return policy;
		});
	}

	async update(id: string, body: UpdateProfilePolicy, context?: AdminAuditContext): Promise<ProfilePolicy> {
		return await runSafely(this, "update", async () => {
			const before = await profilePoliciesRepository.findById(id);
			assertFound(before, "Profile policy", id);
			const name = body.name === undefined ? undefined : normalizeName(body.name);
			if (name !== undefined && name !== before.name) await assertNameFree(name, id);

			const row = await profilePoliciesRepository.update(id, {
				...(name === undefined ? {} : { name }),
				...(body.description === undefined ? {} : { description: body.description }),
				...(body.rules === undefined ? {} : { rules: profilePolicyRuleRegistry.applyPatch(before.rules, body.rules) }),
			});
			assertFound(row, "Profile policy", id);
			// A changed ceiling changes every cached title, episode and progress body of its profiles.
			invalidateResponseBodies();
			// A socket of a profile under this policy cached its admin scope at handshake; a rule edit may
			// now restrict it, so every such socket re-handshakes with the new policy.
			if (body.rules !== undefined) {
				for (const profileId of await profilePoliciesRepository.findProfileIdsByPolicy(id)) realtimeService.disconnectProfile(profileId);
			}
			const counts = await profilePoliciesRepository.countProfilesByPolicy();
			const policy = toProfilePolicy(row, counts.get(id) ?? 0);
			recordAuditSafe(
				{
					action: "update",
					resourceType: RESOURCE_TYPE,
					resourceId: id,
					before: toProfilePolicy(before, policy.profileCount),
					after: policy,
					context,
				},
				this.logger,
			);

			return policy;
		});
	}

	/** Profiles that used the policy become unrestricted; the response says how many. */
	async delete(id: string, context?: AdminAuditContext): Promise<{ success: boolean; releasedProfiles: number }> {
		return await runSafely(this, "delete", async () => {
			const before = await profilePoliciesRepository.findById(id);
			assertFound(before, "Profile policy", id);
			const { deleted, releasedProfiles } = await profilePoliciesRepository.delete(id);
			if (deleted) {
				invalidateResponseBodies();
				recordAuditSafe(
					{
						action: "delete",
						resourceType: RESOURCE_TYPE,
						resourceId: id,
						before: toProfilePolicy(before, releasedProfiles),
						summary: releasedProfiles > 0 ? `Released ${releasedProfiles} profile(s)` : undefined,
						context,
					},
					this.logger,
				);
			}

			return { success: deleted, releasedProfiles };
		});
	}

	listRules(): ProfilePolicyRuleDefinition[] {
		return profilePolicyRuleRegistry.list().map((rule) => toPublicDefinition(rule));
	}

	listTemplates(): ProfilePolicyTemplate[] {
		return PROFILE_POLICY_TEMPLATES.map((template) => ({ ...template, rules: { ...template.rules } }));
	}

	async getContentRatings(): Promise<ContentRatingCatalog> {
		return await runSafely(this, "getContentRatings", async () => ({
			ratings: await countContentRatings(),
			scales: RATING_SCALES.map((scale) => ({ id: scale.id, values: [...scale.values] })),
		}));
	}

	/**
	 * First-start convenience: while `profiles.policies.seedDefaults` is on and
	 * no policy exists, creates the Kids and Teens templates. An administrator who
	 * wants an empty list turns the setting off; nothing is ever re-created over
	 * an existing policy.
	 */
	async seedDefaults(): Promise<number> {
		if (!serverConfig.profiles.policies.seedDefaults) return 0;
		const rows = PROFILE_POLICY_TEMPLATES.filter((template) => DEFAULT_SEEDED_TEMPLATE_IDS.includes(template.id)).map((template) => ({
			name: template.name,
			description: null,
			rules: profilePolicyRuleRegistry.applyPatch({}, template.rules),
		}));
		const inserted = await profilePoliciesRepository.seedIfEmpty(rows);
		if (inserted > 0) this.logger.info(`Created ${inserted} default profile policies`);

		return inserted;
	}
}

export const profilePoliciesService = new ProfilePoliciesService();
