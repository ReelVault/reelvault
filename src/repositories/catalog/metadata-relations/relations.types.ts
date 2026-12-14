import type { MetadataConfiguration, MetadataNewContentFields, MetadataWithRelation, SelectFields } from "@reelvault/sdk/common";
import type { databaseFactory } from "@/integrations/drizzle-orm/database.factory";

export type MetadataRelationData = Pick<
	MetadataWithRelation,
	"collections" | "companies" | "genres" | "keywords" | "cast" | "crew" | "images" | "rating" | "providers" | "lockedFields"
>;

export type RelationItem<K extends keyof MetadataRelationData> = MetadataRelationData[K] extends ReadonlyArray<infer T> ? T : never;

export interface DetailRelationsRow {
	metadataId: string;
	collections: string;
	companies: string;
	genres: string;
	keywords: string;
	cast: string;
	crew: string;
	images: string;
	rating: string;
	providers: string;
	lockedFields: string;
}

export type RelationClient = ReturnType<typeof databaseFactory.getClient>;

/** Internal title row: the SDK core-plus-relations with its administrator configuration carried flat (the stored columns), before routes nest it under `configuration`. */
export interface LocalMetadataWithRelation extends MetadataWithRelation, MetadataConfiguration {}

/** A hydrated title card: the projected internal row plus the new-content badges every card read computes (the SDK list-item pattern). */
export type LocalMetadataCard<F extends string = string> = SelectFields<LocalMetadataWithRelation, F> & MetadataNewContentFields;
