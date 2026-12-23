// Vendored from Jegor1/clipcity packages/generator/src/validate.ts @ 7b41c7c. Do not edit here: change it in clipcity and copy it again.
import { isRoadNetworkConnected, roadCells } from "./roads.js";
import type { CityLayout, CityObject } from "./types.js";

export type LayoutIssueCode = "overlap" | "no_road" | "on_road" | "on_water" | "out_of_bounds" | "disconnected" | "locked_moved";

export interface LayoutIssue {
  code: LayoutIssueCode;
  objectId?: string;
  otherId?: string;
}

type Box = Pick<CityObject, "anchorCol" | "anchorRow" | "width" | "depth">;

/** True when the two footprints are closer than `margin` free cells (FR-018: margin 1). */
export function footprintsClash(a: Box, b: Box, margin = 1): boolean {
  const apartCols = a.anchorCol + a.width + margin <= b.anchorCol || b.anchorCol + b.width + margin <= a.anchorCol;
  const apartRows = a.anchorRow + a.depth + margin <= b.anchorRow || b.anchorRow + b.depth + margin <= a.anchorRow;
  return !(apartCols || apartRows);
}

export function cellsOf(o: Box): [number, number][] {
  const out: [number, number][] = [];
  for (let c = o.anchorCol; c < o.anchorCol + o.width; c++) for (let r = o.anchorRow; r < o.anchorRow + o.depth; r++) out.push([c, r]);
  return out;
}

/**
 * Checks of plan step 7: connected roads, every city building next to a road, no footprints closer than one cell,
 * nothing on roads or water, nothing outside its area, no locked building moved since `previous`.
 */
export function validateLayout(l: CityLayout, previous?: CityLayout): LayoutIssue[] {
  const issues: LayoutIssue[] = [];
  const key = (c: number, r: number) => `${c},${r}`;
  const roads = new Set(roadCells(l).map((c) => key(c.col, c.row)));
  const water = new Set(l.water.map((c) => key(c.col, c.row)));
  if (!isRoadNetworkConnected(l)) issues.push({ code: "disconnected" });

  const objs = [...l.objects].sort((a, b) => a.anchorCol - b.anchorCol);
  for (let i = 0; i < objs.length; i++) {
    const a = objs[i]!;
    for (let j = i + 1; j < objs.length; j++) {
      const b = objs[j]!;
      if (b.anchorCol > a.anchorCol + a.width + 1) break;
      if (footprintsClash(a, b, 1)) issues.push({ code: "overlap", objectId: a.id, otherId: b.id });
    }
  }

  const area = l.buildArea;
  for (const o of l.objects) {
    const cells = cellsOf(o);
    if (cells.some(([c, r]) => roads.has(key(c, r)))) issues.push({ code: "on_road", objectId: o.id });
    if (cells.some(([c, r]) => water.has(key(c, r)))) issues.push({ code: "on_water", objectId: o.id });
    const inside =
      o.zone === "build"
        ? !!area && o.anchorCol >= area.col && o.anchorRow >= area.row && o.anchorCol + o.width <= area.col + area.width && o.anchorRow + o.depth <= area.row + area.height
        : o.anchorCol >= 0 && o.anchorRow >= 0 && o.anchorCol + o.width <= l.cityCols && o.anchorRow + o.depth <= l.cityRows;
    if (!inside) issues.push({ code: "out_of_bounds", objectId: o.id });
    if (o.zone !== "build") {
      const touches =
        Array.from({ length: o.width }, (_, i) => o.anchorCol + i).some((c) => roads.has(key(c, o.anchorRow - 1)) || roads.has(key(c, o.anchorRow + o.depth))) ||
        Array.from({ length: o.depth }, (_, i) => o.anchorRow + i).some((r) => roads.has(key(o.anchorCol - 1, r)) || roads.has(key(o.anchorCol + o.width, r)));
      if (!touches) issues.push({ code: "no_road", objectId: o.id });
    }
  }

  if (previous) {
    const now = new Map(l.objects.map((o) => [o.id, o]));
    for (const p of previous.objects) {
      if (!p.locked) continue;
      const n = now.get(p.id);
      if (!n || n.anchorCol !== p.anchorCol || n.anchorRow !== p.anchorRow || n.width !== p.width || n.depth !== p.depth)
        issues.push({ code: "locked_moved", objectId: p.id });
    }
  }
  return issues;
}
