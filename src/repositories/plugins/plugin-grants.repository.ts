import type { PluginCapabilityName } from "@reelvault/sdk/plugin";
import { and, eq, isNull } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { InferTable } from "@/integrations/drizzle-orm/database.types";
import { defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";

const grants = defineTableAccess("pluginGrants", { primaryKeyColumn: "pluginId" });

export type PluginGrantRow = InferTable<"pluginGrants">;

/** Every column the writer owns; timestamps are filled by the schema defaults. */
export interface PluginGrantValues {
	pluginId: string;
	capabilities: PluginCapabilityName[];
	permissionsHash: string;
	approvedAt: Date;
	approvedBy: string;
	legacy: boolean;
	revokedAt: Date | null;
}

export const pluginGrantsRepository = {
	async findByPluginId(pluginId: string): Promise<PluginGrantRow | undefined> {
		const [row] = await databaseFactory.getClient().select().from(grants.table).where(eq(grants.table.pluginId, pluginId)).limit(1);

		return row;
	},

	/** Inserts the grant or replaces the existing one, including a previously revoked grant. */
	async upsert(values: PluginGrantValues): Promise<void> {
		await grants.upsert({
			values,
			target: grants.table.pluginId,
			set: {
				capabilities: values.capabilities,
				permissionsHash: values.permissionsHash,
				approvedAt: values.approvedAt,
				approvedBy: values.approvedBy,
				legacy: values.legacy,
				revokedAt: values.revokedAt,
				updatedAt: new Date(),
			},
		});
	},

	/** Marks an active grant as revoked; an already revoked grant stays untouched. */
	async revoke(pluginId: string, revokedAt: Date): Promise<void> {
		await databaseFactory
			.getClient()
			.update(grants.table)
			.set({ revokedAt, updatedAt: new Date() })
			.where(and(eq(grants.table.pluginId, pluginId), isNull(grants.table.revokedAt)));
	},

	/** Called when a plugin is uninstalled so a reinstall cannot inherit its consent. */
	async remove(pluginId: string): Promise<void> {
		await databaseFactory.getClient().delete(grants.table).where(eq(grants.table.pluginId, pluginId));
	},
};
