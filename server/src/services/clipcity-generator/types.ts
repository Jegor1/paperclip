// Vendored from Jegor1/clipcity packages/generator/src/types.ts @ 7f2e67e. Do not edit here: change it in clipcity and copy it again.
import type { Cell } from "./iso-types.js";

export type EntityType = "agent" | "project" | "client" | "product" | "provider" | "civic" | "container" | "none";

export const CIVIC_KINDS = ["civic_hall", "police", "court", "bank", "psychologist", "doctor", "cleaning_company"] as const;
export type CivicKind = (typeof CIVIC_KINDS)[number];

export type ObjectKind = CivicKind | "office" | "product_tower" | "factory" | "personal_factory" | "dorm" | "container";

/** Neighbourhoods: no fences, only buildings of the same kind standing close together (FR-005). */
export type Zone = "downtown" | "civic" | "offices" | "industrial" | "residential" | "build";

/** Road kinds, weakest first. */
export const ROAD_KINDS = ["street", "avenue", "highway", "gate_road", "bridge"] as const;
export type RoadKind = (typeof ROAD_KINDS)[number];

export interface EntityInput {
  entityType: EntityType;
  entityId: string;
  kind: ObjectKind;
  /** Sub-group inside the zone (the role, for agents): members of a group take consecutive slots. */
  group?: string;
}

export interface CityObject {
  /** Stable id: `entityType:entityId`. */
  id: string;
  kind: ObjectKind;
  entityType: EntityType;
  entityId: string | null;
  zone: Zone;
  /** North corner of the footprint (smallest col and row). */
  anchorCol: number;
  anchorRow: number;
  width: number;
  depth: number;
  floors: number;
  spriteKey: string;
  locked: boolean;
}

export interface RoadSegment {
  fromCol: number;
  fromRow: number;
  toCol: number;
  toRow: number;
  kind: RoadKind;
}

export interface RoadCell extends Cell {
  kind: RoadKind;
}

export interface BuildArea {
  col: number;
  row: number;
  width: number;
  height: number;
  /** Surface owed to the build disk: ceil(diskTotalBytes / AREA_BYTES_PER_CELL). */
  areaCells: number;
  diskTotalBytes: number;
  /** Gate cell on the west fence; the gate road ends on the cell west of it. */
  gateCol: number;
  gateRow: number;
}

export type ContainerLinkReason = "network" | "compose" | "depends_on";

export interface ContainerLink {
  from: string;
  to: string;
  reason: ContainerLinkReason;
}

export interface ContainerInput {
  id: string;
  sizeBytes: number;
  networks: string[];
  composeProject: string | null;
  dependsOn: string[];
}

export interface BuildInput {
  diskTotalBytes: number;
  containers: ContainerInput[];
}

export interface CityInput {
  seed: string;
  entities: readonly EntityInput[];
  build?: BuildInput | null;
}

export interface CityLayout {
  seed: string;
  /** The city proper (roads, blocks, river); the build area lies east of it. */
  cityCols: number;
  cityRows: number;
  /** Whole map, build area included. */
  gridCols: number;
  gridRows: number;
  objects: CityObject[];
  roads: RoadSegment[];
  water: Cell[];
  parks: Cell[];
  buildArea: BuildArea | null;
  containerLinks: ContainerLink[];
}
