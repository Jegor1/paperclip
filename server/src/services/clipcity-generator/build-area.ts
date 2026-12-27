// Vendored from Jegor1/clipcity packages/generator/src/build-area.ts @ 7f2e67e. Do not edit here: change it in clipcity and copy it again.
/**
 * Build area (FR-019): a fenced yard east of the city, with a road from the city ring to its gate. Its surface is
 * proportional to the build disk; every Docker container is a square lot proportional to its size, packed in
 * shelves with one free cell between lots.
 */
import { placeholderSprite } from "./inventory.js";
import type { BuildArea, BuildInput, CityObject, ContainerInput, ContainerLink, RoadCell } from "./types.js";

const GiB = 1024 ** 3;
export const AREA_BYTES_PER_CELL = 2 * GiB;
export const CONTAINER_BYTES_PER_CELL = 4 * GiB;
/** Cells of gate road between the city ring and the fence. */
export const BUILD_GAP = 3;
/** Networks every container shares by default: they do not make two containers linked. */
export const DEFAULT_NETWORKS: readonly string[] = ["bridge", "host", "none", "default"];

export const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const bytes = (v: number) => (Number.isFinite(v) && v > 0 ? v : 0);
export const containerSide = (sizeBytes: number) => Math.max(1, Math.round(Math.sqrt(bytes(sizeBytes) / CONTAINER_BYTES_PER_CELL)));

export interface PlannedBuildArea {
  area: BuildArea;
  objects: CityObject[];
  gateRoad: RoadCell[];
  links: ContainerLink[];
}

export function planBuildArea(build: BuildInput, cityCols: number, cityRows: number): PlannedBuildArea {
  const areaCells = Math.max(1, Math.ceil(bytes(build.diskTotalBytes) / AREA_BYTES_PER_CELL));
  // the yard is at least as wide as the largest container plus the free cell on each side
  const widest = Math.max(0, ...build.containers.map((c) => containerSide(c.sizeBytes)));
  const width = Math.max(3, Math.ceil(Math.sqrt(areaCells)), widest + 2);
  let height = Math.max(3, Math.ceil(areaCells / width));
  const col = cityCols + BUILD_GAP;
  const row = 0;

  const sorted = [...build.containers].sort((a, b) => containerSide(b.sizeBytes) - containerSide(a.sizeBytes) || bytes(b.sizeBytes) - bytes(a.sizeBytes) || cmp(a.id, b.id));
  const objects: CityObject[] = [];
  // shelves inside the fence, one free cell from the fence and between lots
  let x = 1;
  let y = 1;
  let shelf = 0;
  for (const c of sorted) {
    const s = containerSide(c.sizeBytes);
    if (x + s > width - 1) {
      x = 1;
      y += shelf + 1;
      shelf = 0;
    }
    objects.push({
      id: `container:${c.id}`,
      kind: "container",
      entityType: "container",
      entityId: c.id,
      zone: "build",
      anchorCol: col + x,
      anchorRow: row + y,
      width: s,
      depth: s,
      floors: 1,
      spriteKey: placeholderSprite("container"),
      locked: false,
    });
    x += s + 1;
    shelf = Math.max(shelf, s);
  }
  // the yard grows south when the containers do not fit the surface owed to the disk
  height = Math.max(height, y + shelf + 1);

  const gateRow = Math.min(row + Math.floor(height / 2), cityRows - 1);
  const gateRoad: RoadCell[] = [];
  for (let c = cityCols; c < col; c++) gateRoad.push({ col: c, row: gateRow, kind: "gate_road" });
  return {
    area: { col, row, width, height, areaCells, diskTotalBytes: bytes(build.diskTotalBytes), gateCol: col, gateRow },
    objects,
    gateRoad,
    links: containerLinks(build.containers),
  };
}

/** Lines only between linked containers: depends_on, then same compose project, then a shared non-default network. */
export function containerLinks(containers: readonly ContainerInput[]): ContainerLink[] {
  const list = [...containers].sort((a, b) => cmp(a.id, b.id));
  const out: ContainerLink[] = [];
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i]!;
      const b = list[j]!;
      if (a.dependsOn.includes(b.id)) out.push({ from: a.id, to: b.id, reason: "depends_on" });
      else if (b.dependsOn.includes(a.id)) out.push({ from: b.id, to: a.id, reason: "depends_on" });
      else if (a.composeProject && a.composeProject === b.composeProject) out.push({ from: a.id, to: b.id, reason: "compose" });
      else if (a.networks.some((n) => !DEFAULT_NETWORKS.includes(n) && b.networks.includes(n))) out.push({ from: a.id, to: b.id, reason: "network" });
    }
  }
  return out.sort((p, q) => cmp(p.from, q.from) || cmp(p.to, q.to));
}
