import { and, asc, eq, gt, isNull, lt, ne, or, sql, type AnyColumn } from "drizzle-orm";
import {
  agents,
  clipcityBuildArea,
  clipcityCities,
  clipcityCompanies,
  clipcityContainerLinks,
  clipcityObjects,
  clipcityRoadSegments,
  type Db,
} from "@paperclipai/db";
import {
  BUILD_GAP,
  addNewEntities,
  blocksFromCols,
  cityStructure,
  generateCity,
  inventoryFromPaperclip,
  objectId,
  type BuildInput,
  type CityLayout,
  type CityObject,
  type EntityInput,
  type EntityType,
  type ObjectKind,
  type RoadKind,
  type Zone,
} from "./clipcity-generator/index.js";

/** One city per company (contract v2, `GET /city`). Coordinates are grid (col, row) of the shared iso system. */
export interface CityObjectPayload {
  id: string;
  kind: string;
  entityType: string;
  entityId: string | null;
  zone: string;
  anchorCol: number;
  anchorRow: number;
  width: number;
  depth: number;
  floors: number;
  spriteKey: string;
  locked: boolean;
}

export interface RoadPayload {
  fromCol: number;
  fromRow: number;
  toCol: number;
  toRow: number;
  kind: string;
}

export interface CityPayload {
  city: {
    id: string;
    companyId: string;
    seed: string;
    gridCols: number;
    gridRows: number;
    layoutVersion: number;
    generatedAt: Date;
  };
  objects: CityObjectPayload[];
  roads: RoadPayload[];
  containerLinks: { fromObjectId: string; toObjectId: string; reason: string }[];
  layoutVersion: number;
  /**
   * Entities in the inventory that found no free lot: the grid is full. They are not saved, the buildings already
   * in the DB never move, and the next calls with the same inventory write nothing until the grid can grow.
   */
  unplaced: { entityType: string; entityId: string; kind: string }[];
}

export interface TilePayload {
  tile: { col: number; row: number; size: number };
  objects: CityObjectPayload[];
  roads: RoadPayload[];
}

export const TILE_SIZE = 16;
export const MAX_TILE_SIZE = 64;

export interface ClipcityServiceOptions {
  /**
   * Docker data of the build machine, pushed by the read-only agent on agenzia-build (T028, task to IT). Until
   * the agent exists the city has no build area.
   */
  readBuild?: (companyId: string) => Promise<BuildInput | null>;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Reader = Db | Tx;

const objectColumns = {
  id: clipcityObjects.id,
  kind: clipcityObjects.kind,
  entityType: clipcityObjects.entityType,
  entityId: clipcityObjects.entityId,
  zone: clipcityObjects.zone,
  anchorCol: clipcityObjects.anchorCol,
  anchorRow: clipcityObjects.anchorRow,
  width: clipcityObjects.width,
  depth: clipcityObjects.depth,
  floors: clipcityObjects.floors,
  spriteKey: clipcityObjects.spriteKey,
  locked: clipcityObjects.locked,
};
const roadColumns = {
  fromCol: clipcityRoadSegments.fromCol,
  fromRow: clipcityRoadSegments.fromRow,
  toCol: clipcityRoadSegments.toCol,
  toRow: clipcityRoadSegments.toRow,
  kind: clipcityRoadSegments.kind,
};
const objectOrder = [asc(clipcityObjects.anchorRow), asc(clipcityObjects.anchorCol), asc(clipcityObjects.id)];
const roadOrder = [asc(clipcityRoadSegments.fromRow), asc(clipcityRoadSegments.fromCol), asc(clipcityRoadSegments.toRow), asc(clipcityRoadSegments.toCol)];

/** Stable per company: the same company always gets the same terrain. */
export const citySeed = (companyId: string) => `clipcity:${companyId}`;

const stableId = (o: Pick<CityObjectPayload, "entityType" | "entityId" | "id">) =>
  o.entityId === null ? `none:${o.id}` : `${o.entityType}:${o.entityId}`;

/**
 * Rebuilds the generator's view of a stored city: the terrain comes back from (seed, blocks), the blocks from the
 * width of the road grid (gate roads excluded), the buildings from their rows.
 */
export function layoutFromPayload(p: Pick<CityPayload, "city" | "objects" | "roads">): CityLayout {
  const cityRoads = p.roads.filter((r) => r.kind !== "gate_road");
  const cityCols = Math.max(...cityRoads.map((r) => Math.max(r.fromCol, r.toCol))) + 1;
  const blocks = blocksFromCols(cityCols);
  if (!Number.isInteger(blocks) || blocks < 1) throw new Error(`stored city ${p.city.id} has an invalid road grid`);
  const s = cityStructure(p.city.seed, blocks);
  const objects: CityObject[] = p.objects.map((o) => ({
    id: stableId(o),
    kind: o.kind as ObjectKind,
    entityType: o.entityType as EntityType,
    entityId: o.entityId,
    zone: o.zone as Zone,
    anchorCol: o.anchorCol,
    anchorRow: o.anchorRow,
    width: o.width,
    depth: o.depth,
    floors: o.floors,
    spriteKey: o.spriteKey,
    locked: o.locked,
  }));
  const containers = objects.filter((o) => o.zone === "build");
  const col = s.cityCols + BUILD_GAP;
  const width = containers.length ? Math.max(...containers.map((o) => o.anchorCol + o.width)) + 1 - col : 0;
  const height = containers.length ? Math.max(...containers.map((o) => o.anchorRow + o.depth)) + 1 : 0;
  return {
    seed: p.city.seed,
    cityCols: s.cityCols,
    cityRows: s.cityRows,
    gridCols: p.city.gridCols,
    gridRows: p.city.gridRows,
    objects,
    roads: p.roads.map((r) => ({ ...r, kind: r.kind as RoadKind })),
    water: s.water,
    parks: [],
    buildArea: containers.length
      ? { col, row: 0, width, height, areaCells: width * height, diskTotalBytes: 0, gateCol: col, gateRow: Math.min(Math.floor(height / 2), s.cityRows - 1) }
      : null,
    containerLinks: [],
  };
}

export function clipcityService(db: Db, options: ClipcityServiceOptions = {}) {
  const readBuild = options.readBuild ?? (async () => null);

  /** Agents → offices by role, token providers (adapter types) → dorms, city companies → factories and towers. */
  async function inventory(r: Reader, companyId: string): Promise<EntityInput[]> {
    const staff = await r
      .select({ id: agents.id, role: agents.role, adapterType: agents.adapterType })
      .from(agents)
      .where(and(eq(agents.companyId, companyId), ne(agents.status, "terminated")));
    const firms = await r
      .select({ id: clipcityCompanies.id, kind: clipcityCompanies.kind, projectId: clipcityCompanies.projectId, clientId: clipcityCompanies.clientId })
      .from(clipcityCompanies)
      .where(eq(clipcityCompanies.companyId, companyId));
    return inventoryFromPaperclip({
      agents: staff.map((a) => ({ id: a.id, role: a.role })),
      clients: firms.filter((f) => f.kind === "client_factory").map((f) => ({ id: f.clientId ?? f.id })),
      products: firms.filter((f) => f.kind === "product_tower").map((f) => ({ id: f.projectId ?? f.id })),
      providers: [...new Set(staff.map((a) => a.adapterType))].sort().map((id) => ({ id })),
    });
  }

  async function load(r: Reader, companyId: string): Promise<CityPayload | null> {
    const [city] = await r.select().from(clipcityCities).where(eq(clipcityCities.companyId, companyId));
    if (!city) return null;
    const objects = await r
      .select(objectColumns)
      .from(clipcityObjects)
      .where(and(eq(clipcityObjects.cityId, city.id), isNull(clipcityObjects.demolishedAt)))
      .orderBy(...objectOrder);
    const roads = await r.select(roadColumns).from(clipcityRoadSegments).where(eq(clipcityRoadSegments.cityId, city.id)).orderBy(...roadOrder);
    const links = await r
      .select({ fromObjectId: clipcityContainerLinks.fromObjectId, toObjectId: clipcityContainerLinks.toObjectId, reason: clipcityContainerLinks.reason })
      .from(clipcityContainerLinks)
      .where(eq(clipcityContainerLinks.cityId, city.id))
      .orderBy(asc(clipcityContainerLinks.fromObjectId), asc(clipcityContainerLinks.toObjectId), asc(clipcityContainerLinks.reason));
    return {
      city: {
        id: city.id,
        companyId: city.companyId,
        seed: city.seed,
        gridCols: city.gridCols,
        gridRows: city.gridRows,
        layoutVersion: city.layoutVersion,
        generatedAt: city.generatedAt,
      },
      objects,
      roads,
      containerLinks: links,
      layoutVersion: city.layoutVersion,
      unplaced: [],
    };
  }

  /** Entities that have no row yet (a demolished building keeps its row and does not come back on its own). */
  async function missing(r: Reader, cityId: string, entities: EntityInput[]) {
    const rows = await r.select({ entityType: clipcityObjects.entityType, entityId: clipcityObjects.entityId }).from(clipcityObjects).where(eq(clipcityObjects.cityId, cityId));
    const known = new Set(rows.map((o) => `${o.entityType}:${o.entityId}`));
    return entities.filter((e) => !known.has(objectId(e)));
  }

  const objectRow = (companyId: string, cityId: string) => (o: CityObject) => ({
    companyId,
    cityId,
    kind: o.kind,
    entityType: o.entityType,
    entityId: o.entityId,
    zone: o.zone,
    anchorCol: o.anchorCol,
    anchorRow: o.anchorRow,
    width: o.width,
    depth: o.depth,
    floors: o.floors,
    spriteKey: o.spriteKey,
    locked: o.locked,
  });

  async function create(tx: Tx, companyId: string, entities: EntityInput[]) {
    const build = await readBuild(companyId);
    const layout = generateCity({ seed: citySeed(companyId), entities, build });
    const [city] = await tx
      .insert(clipcityCities)
      .values({ companyId, seed: layout.seed, gridCols: layout.gridCols, gridRows: layout.gridRows })
      .returning({ id: clipcityCities.id });
    const cityId = city!.id;
    const inserted = layout.objects.length
      ? await tx.insert(clipcityObjects).values(layout.objects.map(objectRow(companyId, cityId))).returning({ id: clipcityObjects.id, entityType: clipcityObjects.entityType, entityId: clipcityObjects.entityId })
      : [];
    if (layout.roads.length) await tx.insert(clipcityRoadSegments).values(layout.roads.map((r) => ({ companyId, cityId, ...r })));
    if (layout.buildArea) {
      await tx.insert(clipcityBuildArea).values({ cityId, companyId, diskTotalBytes: layout.buildArea.diskTotalBytes, areaCells: layout.buildArea.areaCells, sampledAt: new Date() });
      const ids = new Map(inserted.map((o) => [`${o.entityType}:${o.entityId}`, o.id]));
      const links = layout.containerLinks
        .map((l) => ({ fromObjectId: ids.get(l.from), toObjectId: ids.get(l.to), reason: l.reason }))
        .filter((l): l is { fromObjectId: string; toObjectId: string; reason: typeof l.reason } => !!l.fromObjectId && !!l.toObjectId);
      if (links.length) await tx.insert(clipcityContainerLinks).values(links.map((l) => ({ companyId, cityId, ...l })));
    }
  }

  /** FR-015: new entities take a free lot near their zone; the buildings already in the DB never move. */
  const unplacedRefs = (list: readonly EntityInput[]): CityPayload["unplaced"] =>
    list.map((e) => ({ entityType: e.entityType, entityId: e.entityId, kind: e.kind }));

  /** Returns the entities that found no lot (city full): they are reported, never saved. */
  async function extend(tx: Tx, companyId: string, current: CityPayload, fresh: EntityInput[]): Promise<EntityInput[]> {
    const { layout, added, unplaced } = addNewEntities(layoutFromPayload(current), fresh);
    if (added.length === 0) return unplaced;
    const cityId = current.city.id;
    await tx.insert(clipcityObjects).values(added.map(objectRow(companyId, cityId)));
    const known = new Set(current.roads.map((r) => `${r.fromCol},${r.fromRow},${r.toCol},${r.toRow}`));
    const roads = layout.roads.filter((r) => !known.has(`${r.fromCol},${r.fromRow},${r.toCol},${r.toRow}`));
    if (roads.length) await tx.insert(clipcityRoadSegments).values(roads.map((r) => ({ companyId, cityId, ...r })));
    await tx
      .update(clipcityCities)
      .set({ layoutVersion: sql`${clipcityCities.layoutVersion} + 1`, gridCols: Math.max(layout.gridCols, current.city.gridCols), gridRows: Math.max(layout.gridRows, current.city.gridRows), updatedAt: new Date() })
      .where(eq(clipcityCities.id, cityId));
    return unplaced;
  }

  /** GET /city: generates and saves the city the first time (idempotent under concurrent calls), then reads it. */
  async function getOrCreateCity(companyId: string): Promise<CityPayload> {
    const existing = await load(db, companyId);
    if (existing) {
      const fresh = await missing(db, existing.city.id, await inventory(db, companyId));
      if (fresh.length === 0) return existing;
      // city full: nothing would be written, so no transaction and no lock on every call
      const { added, unplaced } = addNewEntities(layoutFromPayload(existing), fresh);
      if (added.length === 0) return { ...existing, unplaced: unplacedRefs(unplaced) };
    }
    return db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${citySeed(companyId)}, 0))`);
      const entities = await inventory(tx, companyId);
      const current = await load(tx, companyId);
      let unplaced: EntityInput[] = [];
      if (!current) await create(tx, companyId, entities);
      else {
        const fresh = await missing(tx, current.city.id, entities);
        if (fresh.length) unplaced = await extend(tx, companyId, current, fresh);
      }
      return { ...(await load(tx, companyId))!, unplaced: unplacedRefs(unplaced) };
    });
  }

  /** GET /tiles: objects whose footprint touches the tile and road segments with an end inside it. */
  async function getTile(companyId: string, tileCol: number, tileRow: number, size = TILE_SIZE): Promise<TilePayload> {
    const { city } = await getOrCreateCity(companyId);
    const c0 = tileCol * size;
    const r0 = tileRow * size;
    const c1 = c0 + size;
    const r1 = r0 + size;
    const objects = await db
      .select(objectColumns)
      .from(clipcityObjects)
      .where(
        and(
          eq(clipcityObjects.cityId, city.id),
          isNull(clipcityObjects.demolishedAt),
          lt(clipcityObjects.anchorCol, c1),
          lt(clipcityObjects.anchorRow, r1),
          gt(sql`${clipcityObjects.anchorCol} + ${clipcityObjects.width}`, c0),
          gt(sql`${clipcityObjects.anchorRow} + ${clipcityObjects.depth}`, r0),
        ),
      )
      .orderBy(...objectOrder);
    const inTile = (col: AnyColumn, row: AnyColumn) =>
      sql`${col} >= ${c0} AND ${col} < ${c1} AND ${row} >= ${r0} AND ${row} < ${r1}`;
    const roads = await db
      .select(roadColumns)
      .from(clipcityRoadSegments)
      .where(and(eq(clipcityRoadSegments.cityId, city.id), or(inTile(clipcityRoadSegments.fromCol, clipcityRoadSegments.fromRow), inTile(clipcityRoadSegments.toCol, clipcityRoadSegments.toRow))))
      .orderBy(...roadOrder);
    return { tile: { col: tileCol, row: tileRow, size }, objects, roads };
  }

  return { getOrCreateCity, getTile, inventory: (companyId: string) => inventory(db, companyId) };
}
