// Vendored from Jegor1/clipcity packages/generator/src/roads.ts @ 7f2e67e. Do not edit here: change it in clipcity and copy it again.
import { ROAD_KINDS, type CityLayout, type RoadCell, type RoadKind, type RoadSegment } from "./types.js";

const rank = (k: RoadKind) => ROAD_KINDS.indexOf(k);
const key = (c: number, r: number) => `${c},${r}`;

/**
 * Road cells → segments between 4-adjacent cells (the DB form). A segment takes the weaker kind of its two
 * cells, so a cell gets back its own kind as the strongest of its segments.
 */
export function segmentsFromCells(cells: readonly RoadCell[]): RoadSegment[] {
  const byKey = new Map(cells.map((c) => [key(c.col, c.row), c]));
  const out: RoadSegment[] = [];
  for (const c of cells) {
    for (const [dc, dr] of [[1, 0], [0, 1]] as const) {
      const n = byKey.get(key(c.col + dc, c.row + dr));
      if (!n) continue;
      out.push({ fromCol: c.col, fromRow: c.row, toCol: n.col, toRow: n.row, kind: rank(c.kind) <= rank(n.kind) ? c.kind : n.kind });
    }
  }
  return out.sort((a, b) => a.fromRow - b.fromRow || a.fromCol - b.fromCol || a.toRow - b.toRow || a.toCol - b.toCol);
}

export function roadCells(l: Pick<CityLayout, "roads">): RoadCell[] {
  const m = new Map<string, RoadCell>();
  const put = (col: number, row: number, kind: RoadKind) => {
    const k = key(col, row);
    const prev = m.get(k);
    if (!prev || rank(kind) > rank(prev.kind)) m.set(k, { col, row, kind });
  };
  for (const s of l.roads) {
    put(s.fromCol, s.fromRow, s.kind);
    put(s.toCol, s.toRow, s.kind);
  }
  return [...m.values()];
}

/** Bitmask of the four road neighbours: N (row−1) = 1, E (col+1) = 2, S (row+1) = 4, W (col−1) = 8. */
export function roadMask(isRoad: (col: number, row: number) => boolean, col: number, row: number): number {
  return (isRoad(col, row - 1) ? 1 : 0) | (isRoad(col + 1, row) ? 2 : 0) | (isRoad(col, row + 1) ? 4 : 0) | (isRoad(col - 1, row) ? 8 : 0);
}

/** One of the 16 autotiling variants; placeholder art until the Kenney road set is imported. */
export function roadSpriteKey(mask: number): string {
  if (!Number.isInteger(mask) || mask < 0 || mask > 15) throw new RangeError(`road mask out of range: ${mask}`);
  return `placeholder/road-${mask}`;
}

/** Union-find over the road cells: true when every road cell can reach every other one. */
export function isRoadNetworkConnected(l: Pick<CityLayout, "roads">): boolean {
  const cells = roadCells(l);
  if (cells.length === 0) return true;
  const idx = new Map(cells.map((c, i) => [key(c.col, c.row), i]));
  const parent = cells.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  for (const s of l.roads) {
    const a = find(idx.get(key(s.fromCol, s.fromRow))!);
    const b = find(idx.get(key(s.toCol, s.toRow))!);
    if (a !== b) parent[a] = b;
  }
  const root = find(0);
  return cells.every((_, i) => find(i) === root);
}
