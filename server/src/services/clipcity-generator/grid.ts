// Vendored from Jegor1/clipcity packages/generator/src/grid.ts @ 7b41c7c. Do not edit here: change it in clipcity and copy it again.
/**
 * City structure: square blocks of 7×7 cells between one-cell roads (an avenue every other line, a highway ring
 * on the outside) and a river two cells wide along one block line, crossed by bridges on the avenues and the
 * highway. Each block holds four 3×3 lots at its corners, separated by a one-cell strip of park: two buildings
 * are therefore always at least one cell apart (FR-018) and every lot touches two roads (FR-013).
 */
import type { Cell } from "./iso-types.js";
import { rngFor } from "./rng.js";
import { roadCells } from "./roads.js";
import { ROAD_KINDS, type RoadCell, type RoadKind, type RoadSegment } from "./types.js";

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
  /** Block columns. For a city that never grew the same number of block rows. */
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

  const lots = lotsOf(colLines, blockRows, cityCols, cityRows);
  return { blocks, riverLine, cityCols, cityRows, colLines, rowLines, blockRows, water, roadCells: [...roads.values()], lots };
}

/** Four lots per block, sorted by distance from the city centre (then angle, col, row). */
function lotsOf(colLines: readonly number[], blockRows: readonly number[], cityCols: number, cityRows: number): Lot[] {
  const cx = cityCols / 2;
  const cy = cityRows / 2;
  const lots: Lot[] = [];
  for (let bi = 0; bi < colLines.length - 1; bi++) {
    for (const blockRow of blockRows) {
      for (const ox of LOT_OFFSETS) {
        for (const oy of LOT_OFFSETS) {
          const col = colLines[bi]! + 1 + ox;
          const row = blockRow + oy;
          const dx = col + LOT / 2 - cx;
          const dy = row + LOT / 2 - cy;
          lots.push({ col, row, alignEast: ox > 0, alignSouth: oy > 0, dist: Math.hypot(dx, dy), angle: Math.atan2(dy, dx) });
        }
      }
    }
  }
  return lots.sort((a, b) => a.dist - b.dist || a.angle - b.angle || a.col - b.col || a.row - b.row);
}

const cellKey = (col: number, row: number) => `${col},${row}`;

/**
 * FR-015a: the terrain of a stored city, read back from its roads instead of (seed, blocks), so it still holds
 * after the city has grown. Column lines are one every PITCH cells; row lines are the rows with a road on
 * column 1 (inside the first block column, where no column line runs); the river rows are those with a bridge on
 * the west highway. Gate roads lie east of the city and are left out.
 */
export function structureFromRoads(roads: readonly RoadSegment[]): CityStructure {
  const cells = roadCells({ roads: [...roads] }).filter((c) => c.kind !== "gate_road");
  if (cells.length === 0) throw new RangeError("a city needs roads");
  const cityCols = Math.max(...cells.map((c) => c.col)) + 1;
  const cityRows = Math.max(...cells.map((c) => c.row)) + 1;
  if ((cityCols - 1) % PITCH !== 0) throw new RangeError(`road grid of ${cityCols} columns is not a block grid`);
  const byKey = new Map(cells.map((c) => [cellKey(c.col, c.row), c]));
  const colLines = Array.from({ length: (cityCols - 1) / PITCH + 1 }, (_, i) => i * PITCH);
  const rowLines: number[] = [];
  const waterRows: number[] = [];
  for (let row = 0; row < cityRows; row++) {
    if (byKey.has(cellKey(1, row))) rowLines.push(row);
    else if (byKey.get(cellKey(0, row))?.kind === "bridge") waterRows.push(row);
  }
  const blockRows: number[] = [];
  let riverLine: number | null = null;
  for (let i = 0; i + 1 < rowLines.length; i++) {
    const gap = rowLines[i + 1]! - rowLines[i]!;
    if (gap === PITCH) blockRows.push(rowLines[i]! + 1);
    else if (gap === RIVER_WIDTH + 1 && riverLine === null) riverLine = blockRows.length;
    else throw new RangeError(`row lines ${rowLines[i]} and ${rowLines[i + 1]} are neither a block nor the river apart`);
  }
  const water: Cell[] = [];
  for (const row of waterRows) for (let col = 0; col < cityCols; col++) water.push({ col, row });
  return {
    blocks: colLines.length - 1,
    riverLine,
    cityCols,
    cityRows,
    colLines,
    rowLines,
    blockRows,
    water,
    roadCells: cells,
    lots: lotsOf(colLines, blockRows, cityCols, cityRows),
  };
}

export type GrowSide = "south" | "east";

/**
 * FR-015a: one more row (south) or column (east) of blocks, made only of new cells: every road and water cell
 * already there keeps its place and kind. The new edge line is a highway, the lines that continue keep their kind,
 * the river runs on east with a bridge on the new highway.
 */
export function growStructure(s: CityStructure, side: GrowSide): CityStructure {
  const roads = new Map(s.roadCells.map((c) => [cellKey(c.col, c.row), c]));
  const add = (col: number, row: number, kind: RoadKind) => {
    const k = cellKey(col, row);
    if (!roads.has(k)) roads.set(k, { col, row, kind });
  };
  const kindAt = (col: number, row: number) => roads.get(cellKey(col, row))!.kind;
  const colLines = [...s.colLines];
  const rowLines = [...s.rowLines];
  const blockRows = [...s.blockRows];
  const waterRows = [...new Set(s.water.map((c) => c.row))];
  if (side === "south") {
    const last = rowLines[rowLines.length - 1]!;
    const edge = last + PITCH;
    // a column line keeps its kind: read it on a row inside a block, where no row line crosses it
    const inner = s.blockRows[0]!;
    for (const col of colLines) for (let row = last + 1; row < edge; row++) add(col, row, kindAt(col, inner));
    for (let col = 0; col < s.cityCols; col++) add(col, edge, "highway");
    blockRows.push(last + 1);
    rowLines.push(edge);
  } else {
    const last = colLines[colLines.length - 1]!;
    const edge = last + PITCH;
    for (const row of rowLines) for (let col = last + 1; col < edge; col++) add(col, row, kindAt(1, row));
    for (let row = 0; row < s.cityRows; row++) add(edge, row, waterRows.includes(row) ? "bridge" : "highway");
    colLines.push(edge);
  }
  const cityCols = colLines[colLines.length - 1]! + 1;
  const cityRows = rowLines[rowLines.length - 1]! + 1;
  const water: Cell[] = [];
  for (const row of waterRows) for (let col = 0; col < cityCols; col++) water.push({ col, row });
  return {
    blocks: colLines.length - 1,
    riverLine: s.riverLine,
    cityCols,
    cityRows,
    colLines,
    rowLines,
    blockRows,
    water,
    roadCells: [...roads.values()],
    lots: lotsOf(colLines, blockRows, cityCols, cityRows),
  };
}

/** Blocks per side from the city width stored in the DB (a city that never grew). */
export const blocksFromCols = (cityCols: number) => (cityCols - 1) / PITCH;

/** Footprint inside a lot, pushed against the block edge. */
export function placeInLot(lot: Lot, width: number, depth: number): { anchorCol: number; anchorRow: number } {
  return {
    anchorCol: lot.alignEast ? lot.col + LOT - width : lot.col,
    anchorRow: lot.alignSouth ? lot.row + LOT - depth : lot.row,
  };
}
