// Vendored from Jegor1/clipcity packages/generator/src/move.ts @ 80da1db. Do not edit here: change it in clipcity and copy it again.
import { roadCells } from "./roads.js";
import { cellsOf, footprintsClash } from "./validate.js";
import type { CityLayout, CityObject } from "./types.js";

/** Why a move is refused (contract `PATCH /objects/:id`, 422). */
export type MoveRefusal = "occupied" | "water" | "overlap" | "disconnects";

export type MoveResult = { ok: true; object: CityObject; layout: CityLayout } | { ok: false; reason: MoveRefusal };

const key = (c: number, r: number) => `${c},${r}`;

/**
 * US5: moves one object to a new anchor. Same rules as the generator: footprint inside its area and not on a road
 * (occupied), not on water, a free cell between footprints (overlap), a road next to it (disconnects; city only).
 * The moved object comes back `locked` (FR-022). Pure: the input layout is not changed.
 */
export function validateMove(layout: CityLayout, objectId: string, anchorCol: number, anchorRow: number): MoveResult {
  const current = layout.objects.find((o) => o.id === objectId);
  if (!current) throw new Error(`unknown object: ${objectId}`);
  const moved: CityObject = { ...current, anchorCol, anchorRow, locked: true };

  const area = layout.buildArea;
  const inside =
    moved.zone === "build"
      ? !!area && anchorCol >= area.col && anchorRow >= area.row && anchorCol + moved.width <= area.col + area.width && anchorRow + moved.depth <= area.row + area.height
      : anchorCol >= 0 && anchorRow >= 0 && anchorCol + moved.width <= layout.cityCols && anchorRow + moved.depth <= layout.cityRows;
  if (!inside) return { ok: false, reason: "occupied" };

  const roads = new Set(roadCells(layout).map((c) => key(c.col, c.row)));
  const cells = cellsOf(moved);
  const water = new Set(layout.water.map((c) => key(c.col, c.row)));
  if (cells.some(([c, r]) => water.has(key(c, r)))) return { ok: false, reason: "water" };
  if (cells.some(([c, r]) => roads.has(key(c, r)))) return { ok: false, reason: "occupied" };
  if (layout.objects.some((o) => o.id !== objectId && footprintsClash(moved, o, 1))) return { ok: false, reason: "overlap" };

  if (moved.zone !== "build") {
    const touches =
      Array.from({ length: moved.width }, (_, i) => anchorCol + i).some((c) => roads.has(key(c, anchorRow - 1)) || roads.has(key(c, anchorRow + moved.depth))) ||
      Array.from({ length: moved.depth }, (_, i) => anchorRow + i).some((r) => roads.has(key(anchorCol - 1, r)) || roads.has(key(anchorCol + moved.width, r)));
    if (!touches) return { ok: false, reason: "disconnects" };
  }
  return { ok: true, object: moved, layout: { ...layout, objects: layout.objects.map((o) => (o.id === objectId ? moved : o)) } };
}
