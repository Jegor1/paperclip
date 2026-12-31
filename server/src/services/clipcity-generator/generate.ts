// Vendored from Jegor1/clipcity packages/generator/src/generate.ts @ 7b41c7c. Do not edit here: change it in clipcity and copy it again.
/**
 * Slot generator (plan, «Generatore della città a slot»). Deterministic: the layout is a function of the seed and
 * of the set of entities, not of their order. Every zone owns a sequence of lots (towers nearest to the centre,
 * the other zones in angular sectors sized on their headcount, each walked as a nearest-neighbour chain so that
 * consecutive ranks are next to each other); an entity takes the lot of index = its stable rank in the zone.
 */
import type { Cell } from "./iso-types.js";
import { planBuildArea } from "./build-area.js";
import { LOT, cityStructure, growStructure, placeInLot, structureFromRoads, type CityStructure, type GrowSide, type Lot } from "./grid.js";
import { footprintOf, objectId, placeholderSprite, zoneOf } from "./inventory.js";
import { rngFor } from "./rng.js";
import { roadCells, segmentsFromCells } from "./roads.js";
import { footprintsClash } from "./validate.js";
import type { CityInput, CityLayout, CityObject, EntityInput, RoadCell, RoadSegment, Zone } from "./types.js";

const SECTOR_ZONES: readonly Zone[] = ["civic", "offices", "industrial", "residential"];
const ZONE_ORDER: readonly Zone[] = ["downtown", ...SECTOR_ZONES];
const MAX_BLOCKS = 64;
/** Share of the free lots that become parks. */
const PARK_SHARE = 0.5;

const reserveFor = (n: number) => Math.max(2, Math.ceil(n * 0.25));

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const entityOrder = (a: EntityInput, b: EntityInput) =>
  ZONE_ORDER.indexOf(zoneOf(a.kind)) - ZONE_ORDER.indexOf(zoneOf(b.kind)) ||
  cmp(a.group ?? "", b.group ?? "") ||
  cmp(a.kind, b.kind) ||
  cmp(a.entityType, b.entityType) ||
  cmp(a.entityId, b.entityId);

/** Sorted and deduplicated by id; among duplicates the first in sort order wins, so input order never matters. */
function sortEntities(list: readonly EntityInput[]): EntityInput[] {
  const seen = new Map<string, EntityInput>();
  for (const e of [...list].filter((x) => x.kind !== "container").sort(entityOrder)) if (!seen.has(objectId(e))) seen.set(objectId(e), e);
  return [...seen.values()];
}

function chain(lots: Lot[]): Lot[] {
  if (lots.length === 0) return [];
  const left = [...lots];
  const out = [left.shift()!]; // lots are sorted by distance from the centre: start from the nearest
  while (left.length) {
    const cur = out[out.length - 1]!;
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < left.length; i++) {
      const d = Math.hypot(left[i]!.col - cur.col, left[i]!.row - cur.row);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    out.push(left.splice(best, 1)[0]!);
  }
  return out;
}

function zoneSlots(s: CityStructure, counts: Map<Zone, number>): Map<Zone, Lot[]> | null {
  const need = (z: Zone) => (counts.get(z) ?? 0) + reserveFor(counts.get(z) ?? 0);
  const downtown = s.lots.slice(0, need("downtown"));
  const rest = s.lots.slice(downtown.length);
  const weights = SECTOR_ZONES.map((z) => need(z));
  const total = weights.reduce((a, b) => a + b, 0);
  const cum: number[] = [];
  weights.reduce((acc, w) => (cum.push((acc + w) / total), acc + w), 0);
  const bins = new Map<Zone, Lot[]>(SECTOR_ZONES.map((z) => [z, []]));
  for (const lot of rest) {
    const t = (lot.angle + Math.PI) / (2 * Math.PI);
    const i = cum.findIndex((c) => t < c);
    bins.get(SECTOR_ZONES[i === -1 ? SECTOR_ZONES.length - 1 : i]!)!.push(lot);
  }
  const out = new Map<Zone, Lot[]>([["downtown", chain(downtown)]]);
  for (const z of SECTOR_ZONES) out.set(z, chain(bins.get(z)!));
  for (const z of ZONE_ORDER) if (out.get(z)!.length < need(z)) return null;
  return out;
}

function floorsFor(e: EntityInput, rankInZone: number, zoneCount: number): number {
  switch (e.kind) {
    case "product_tower":
      return 8 + Math.max(0, 6 - rankInZone);
    case "office":
      return rankInZone < zoneCount / 3 ? 4 : rankInZone < (2 * zoneCount) / 3 ? 3 : 2;
    case "civic_hall":
    case "dorm":
      return 3;
    default:
      return 2;
  }
}

function makeObject(e: EntityInput, lot: Lot, floors: number): CityObject {
  const { width, depth } = footprintOf(e.kind);
  return {
    id: objectId(e),
    kind: e.kind,
    entityType: e.entityType,
    entityId: e.entityId,
    zone: zoneOf(e.kind),
    ...placeInLot(lot, width, depth),
    width,
    depth,
    floors,
    spriteKey: placeholderSprite(e.kind),
    locked: false,
  };
}

const lotBox = (lot: Lot) => ({ anchorCol: lot.col, anchorRow: lot.row, width: LOT, depth: LOT });

/** Free lots become parks or stay lawn, decided per lot from the seed: the same with any history. */
function parksOf(seed: string, s: CityStructure, objects: readonly CityObject[]): Cell[] {
  const out: Cell[] = [];
  for (const lot of [...s.lots].sort((a, b) => a.row - b.row || a.col - b.col)) {
    if (objects.some((o) => footprintsClash(o, lotBox(lot), 0))) continue;
    if (rngFor(seed, `park:${lot.col},${lot.row}`)() >= PARK_SHARE) continue;
    for (let r = lot.row; r < lot.row + LOT; r++) for (let c = lot.col; c < lot.col + LOT; c++) out.push({ col: c, row: r });
  }
  return out;
}

function assemble(seed: string, s: CityStructure, cityObjects: CityObject[], input: CityInput["build"]): CityLayout {
  const build = input ? planBuildArea(input, s.cityCols, s.cityRows) : null;
  const cells: RoadCell[] = [...s.roadCells, ...(build?.gateRoad ?? [])];
  const area = build?.area ?? null;
  return {
    seed,
    cityCols: s.cityCols,
    cityRows: s.cityRows,
    gridCols: area ? area.col + area.width : s.cityCols,
    gridRows: area ? Math.max(s.cityRows, area.row + area.height) : s.cityRows,
    objects: [...cityObjects, ...(build?.objects ?? [])],
    roads: segmentsFromCells(cells),
    water: s.water,
    parks: parksOf(seed, s, cityObjects),
    buildArea: area,
    containerLinks: build?.links ?? [],
  };
}

export function generateCity(input: CityInput): CityLayout {
  const entities = sortEntities(input.entities);
  const byZone = new Map<Zone, EntityInput[]>(ZONE_ORDER.map((z) => [z, []]));
  for (const e of entities) byZone.get(zoneOf(e.kind))!.push(e);
  const counts = new Map([...byZone].map(([z, l]) => [z, l.length]));

  for (let blocks = 2; blocks <= MAX_BLOCKS; blocks++) {
    const s = cityStructure(input.seed, blocks);
    const slots = zoneSlots(s, counts);
    if (!slots) continue;
    const objects: CityObject[] = [];
    for (const z of ZONE_ORDER) {
      const list = byZone.get(z)!;
      list.forEach((e, i) => objects.push(makeObject(e, slots.get(z)![i]!, floorsFor(e, i, list.length))));
    }
    return assemble(input.seed, s, objects, input.build);
  }
  throw new RangeError(`too many entities for a city of ${MAX_BLOCKS}×${MAX_BLOCKS} blocks`);
}

export interface AddResult {
  layout: CityLayout;
  added: CityObject[];
  unplaced: EntityInput[];
}

/** Free lot nearest to the zone of `e`: lots whose nearest building is of the same zone first (FR-015), any lot after. */
function freeLotFor(s: CityStructure, objects: readonly CityObject[], e: EntityInput): Lot | null {
  const zone = zoneOf(e.kind);
  const mates = objects.filter((o) => o.zone === zone);
  const centre = { col: s.cityCols / 2, row: s.cityRows / 2 };
  const target = mates.length
    ? { col: mates.reduce((a, o) => a + o.anchorCol, 0) / mates.length, row: mates.reduce((a, o) => a + o.anchorRow, 0) / mates.length }
    : centre;
  const { width, depth } = footprintOf(e.kind);
  const city = objects.filter((o) => o.zone !== "build");
  let best: Lot | null = null;
  let bestScore: [number, number] = [Infinity, Infinity];
  for (const lot of s.lots) {
    const box = { ...placeInLot(lot, width, depth), width, depth };
    if (city.some((o) => footprintsClash(o, box, 1))) continue;
    let nearest: CityObject | null = null;
    let nd = Infinity;
    for (const o of city) {
      const d = Math.hypot(o.anchorCol + o.width / 2 - (lot.col + LOT / 2), o.anchorRow + o.depth / 2 - (lot.row + LOT / 2));
      if (d < nd) {
        nd = d;
        nearest = o;
      }
    }
    const score: [number, number] = [!mates.length || nearest?.zone === zone ? 0 : 1, Math.hypot(lot.col - target.col, lot.row - target.row)];
    if (score[0] < bestScore[0] || (score[0] === bestScore[0] && score[1] < bestScore[1])) {
      bestScore = score;
      best = lot;
    }
  }
  return best;
}

const segKey = (r: RoadSegment) => `${r.fromCol},${r.fromRow},${r.toCol},${r.toRow}`;
const segOrder = (a: RoadSegment, b: RoadSegment) => a.fromRow - b.fromRow || a.fromCol - b.fromCol || a.toRow - b.toRow || a.toCol - b.toCol;

/**
 * FR-015a: east only while the city has no build area (the yard and its gate road lie east, and containers never
 * move), and only when it has no more block columns than block rows, so the city stays close to a square.
 */
function growSide(s: CityStructure, layout: CityLayout): GrowSide {
  const hasYard = layout.buildArea !== null || layout.roads.some((r) => r.kind === "gate_road");
  return !hasYard && s.colLines.length - 1 <= s.blockRows.length ? "east" : "south";
}

/**
 * FR-015: entities that are not in the city yet take the free lot nearest to their zone; existing buildings, and
 * above all the locked ones, never move. FR-015a: when no lot is left the city grows by a row or column of blocks
 * made only of new cells, so roads, water and buildings already there stay as they are.
 */
export function addNewEntities(layout: CityLayout, entities: readonly EntityInput[]): AddResult {
  const present = new Set(layout.objects.map((o) => o.id));
  const fresh = sortEntities(entities).filter((e) => !present.has(objectId(e)));
  if (fresh.length === 0) return { layout, added: [], unplaced: [] };

  let s = structureFromRoads(layout.roads);
  let grew = false;
  const objects = [...layout.objects];
  const added: CityObject[] = [];
  const unplaced: EntityInput[] = [];
  for (const e of fresh) {
    let lot = freeLotFor(s, objects, e);
    for (let step = 0; !lot && step < MAX_BLOCKS; step++) {
      s = growStructure(s, growSide(s, layout));
      grew = true;
      lot = freeLotFor(s, objects, e);
    }
    if (!lot) {
      unplaced.push(e);
      continue;
    }
    const mates = objects.filter((o) => o.zone === zoneOf(e.kind)).length;
    const o = makeObject(e, lot, floorsFor(e, mates, mates + 1));
    objects.push(o);
    added.push(o);
  }
  const parks = parksOf(layout.seed, s, objects.filter((o) => o.zone !== "build"));
  if (!grew) return { layout: { ...layout, objects, parks }, added, unplaced };

  // the stored segments stay exactly as they are; only segments touching a new cell are added
  const known = new Set(layout.roads.map(segKey));
  const cells = new Map([...s.roadCells, ...roadCells(layout)].map((c) => [`${c.col},${c.row}`, c]));
  const roads = [...layout.roads, ...segmentsFromCells([...cells.values()]).filter((r) => !known.has(segKey(r)))].sort(segOrder);
  return {
    layout: {
      ...layout,
      cityCols: s.cityCols,
      cityRows: s.cityRows,
      gridCols: Math.max(layout.gridCols, s.cityCols),
      gridRows: Math.max(layout.gridRows, s.cityRows),
      objects,
      roads,
      water: s.water,
      parks,
    },
    added,
    unplaced,
  };
}
