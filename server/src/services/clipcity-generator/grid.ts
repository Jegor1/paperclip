// Vendored from Jegor1/clipcity packages/generator/src/grid.ts @ 7f2e67e. Do not edit here: change it in clipcity and copy it again.
/**
 * City structure: square blocks of 7×7 cells between one-cell roads (an avenue every other line, a highway ring
 * on the outside) and a river two cells wide along one block line, crossed by bridges on the avenues and the
 * highway. Each block holds four 3×3 lots at its corners, separated by a one-cell strip of park: two buildings
 * are therefore always at least one cell apart (FR-018) and every lot touches two roads (FR-013).
 */
import type { Cell } from "./iso-types.js";
import { rngFor } from "./rng.js";
import { ROAD_KINDS, type RoadCell, type RoadKind } from "./types.js";

export const BLOCK = 7;
export const PITCH = BLOCK + 1;
export const LOT = 3;
export const RIVER_WIDTH = 2;
const LOT_OFFSETS = [0, BLOCK - LOT] as const;

export interface Lot {
  col: number;
  row: number;
  /** Which side of the lot touches the block edge, so a smaller footprint is pushed against the road. */
  alignEast: boolean;
  alignSouth: boolean;
  /** Distance of the lot centre from the city centre, and its angle. */
  dist: number;
  angle: number;
}

export interface CityStructure {
  blocks: number;
  /** Index of the road line followed by the river (rows), or null for a city of one block row. */
  riverLine: number | null;
  cityCols: number;
  cityRows: number;
  colLines: number[];
  rowLines: number[];
  /** First row of each row of blocks. */
  blockRows: number[];
  water: Cell[];
  roadCells: RoadCell[];
  lots: Lot[];
}

const rank = (k: RoadKind) => ROAD_KINDS.indexOf(k);
const stronger = (a: RoadKind, b: RoadKind) => (rank(a) >= rank(b) ? a : b);

/** The river position comes from the seed, so the terrain is rebuilt from (seed, blocks) alone. */
export function riverLineFor(seed: string, blocks: number): number | null {
  if (blocks < 2) return null;
  return 1 + Math.floor(rngFor(seed, "river")() * (blocks - 1));
}

export function cityStructure(seed: string, blocks: number): CityStructure {
  const riverLine = riverLineFor(seed, blocks);
  const colLines = Array.from({ length: blocks + 1 }, (_, i) => i * PITCH);
  const rowLines: number[] = [];
  const blockRows: number[] = [];
  const waterRows: number[] = [];
  let r = 0;
  rowLines.push(r);
  for (let j = 0; j < blocks; j++) {
    blockRows.push(r + 1);
    r += PITCH;
    rowLines.push(r);
    if (j + 1 === riverLine) {
      for (let w = 1; w <= RIVER_WIDTH; w++) waterRows.push(r + w);
      r += RIVER_WIDTH + 1;
      rowLines.push(r);
    }
  }
  const cityCols = colLines[colLines.length - 1]! + 1;
  const cityRows = r + 1;

  const lineKind = (i: number, n: number): RoadKind => (i === 0 || i === n - 1 ? "highway" : i % 2 === 0 ? "avenue" : "street");
  const colKind = new Map(colLines.map((c, i) => [c, lineKind(i, colLines.length)]));
  const rowKind = new Map(rowLines.map((c, i) => [c, lineKind(i, rowLines.length)]));
  const water: Cell[] = [];
  const roads = new Map<string, RoadCell>();
  const put = (col: number, row: number, kind: RoadKind) => {
    const k = `${col},${row}`;
    const prev = roads.get(k);
    roads.set(k, { col, row, kind: prev ? stronger(prev.kind, kind) : kind });
  };
  for (const row of rowLines) for (let col = 0; col < cityCols; col++) put(col, row, rowKind.get(row)!);
  for (const col of colLines) {
    const kind = colKind.get(col)!;
    for (let row = 0; row < cityRows; row++) {
      if (waterRows.includes(row)) {
        if (kind !== "street") put(col, row, "bridge");
      } else put(col, row, kind);
    }
  }
  for (const row of waterRows) for (let col = 0; col < cityCols; col++) water.push({ col, row });

  const cx = cityCols / 2;
  const cy = cityRows / 2;
  const lots: Lot[] = [];
  for (let bi = 0; bi < blocks; bi++) {
    for (let bj = 0; bj < blocks; bj++) {
      for (const ox of LOT_OFFSETS) {
        for (const oy of LOT_OFFSETS) {
          const col = colLines[bi]! + 1 + ox;
          const row = blockRows[bj]! + oy;
          const dx = col + LOT / 2 - cx;
          const dy = row + LOT / 2 - cy;
          lots.push({ col, row, alignEast: ox > 0, alignSouth: oy > 0, dist: Math.hypot(dx, dy), angle: Math.atan2(dy, dx) });
        }
      }
    }
  }
  lots.sort((a, b) => a.dist - b.dist || a.angle - b.angle || a.col - b.col || a.row - b.row);
  return { blocks, riverLine, cityCols, cityRows, colLines, rowLines, blockRows, water, roadCells: [...roads.values()], lots };
}

/** Blocks per side from the city width stored in the DB. */
export const blocksFromCols = (cityCols: number) => (cityCols - 1) / PITCH;

/** Footprint inside a lot, pushed against the block edge. */
export function placeInLot(lot: Lot, width: number, depth: number): { anchorCol: number; anchorRow: number } {
  return {
    anchorCol: lot.alignEast ? lot.col + LOT - width : lot.col,
    anchorRow: lot.alignSouth ? lot.row + LOT - depth : lot.row,
  };
}
