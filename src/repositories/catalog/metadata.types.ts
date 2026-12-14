import type { MetadataConfiguration, MetadataNewContentFields, MetadataWithRelation, SelectFields } from "@reelvault/sdk/common";

/** Internal title row: the SDK core-plus-relations with its administrator configuration carried flat (the stored columns), before routes nest it under `configuration`. */
export interface LocalMetadataWithRelation extends MetadataWithRelation, MetadataConfiguration {}

/** A hydrated title card: the projected internal row plus the new-content badges every card read computes (the SDK list-item pattern). */
export type LocalMetadataCard<F extends string = string> = SelectFields<LocalMetadataWithRelation, F> & MetadataNewContentFields;
