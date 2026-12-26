// Vendored from Jegor1/clipcity packages/generator/src/inventory.ts @ 7b41c7c. Do not edit here: change it in clipcity and copy it again.
import { CIVIC_KINDS, type EntityInput, type ObjectKind, type Zone } from "./types.js";

/** What the server reads from the Paperclip DB to populate the city (plan, generator step 1). */
export interface PaperclipInventory {
  agents: { id: string; role: string }[];
  clients: { id: string }[];
  products: { id: string }[];
  providers: { id: string }[];
}

export const PERSONAL_FACTORY_ID = "__personal";

/**
 * Agents → offices (grouped by role), clients → factories plus one factory for personal projects, products →
 * towers, token providers → one dorm each, plus the fixed civic buildings. Projects are building sites inside
 * their client's factory (interiors, Phase 4), not buildings of their own.
 */
export function inventoryFromPaperclip(src: PaperclipInventory): EntityInput[] {
  return [
    ...CIVIC_KINDS.map((kind): EntityInput => ({ entityType: "civic", entityId: kind, kind })),
    ...src.agents.map((a): EntityInput => ({ entityType: "agent", entityId: a.id, kind: "office", group: a.role })),
    ...src.clients.map((c): EntityInput => ({ entityType: "client", entityId: c.id, kind: "factory" })),
    { entityType: "client", entityId: PERSONAL_FACTORY_ID, kind: "personal_factory" },
    ...src.products.map((p): EntityInput => ({ entityType: "product", entityId: p.id, kind: "product_tower" })),
    ...src.providers.map((p): EntityInput => ({ entityType: "provider", entityId: p.id, kind: "dorm" })),
  ];
}

export function zoneOf(kind: ObjectKind): Zone {
  switch (kind) {
    case "product_tower":
      return "downtown";
    case "office":
      return "offices";
    case "factory":
    case "personal_factory":
      return "industrial";
    case "dorm":
      return "residential";
    case "container":
      return "build";
    default:
      return "civic";
  }
}

/** Footprint in cells; every city building fits a 3×3 lot. */
export function footprintOf(kind: ObjectKind): { width: number; depth: number } {
  switch (kind) {
    case "civic_hall":
    case "court":
    case "factory":
    case "personal_factory":
      return { width: 3, depth: 3 };
    default:
      return { width: 2, depth: 2 };
  }
}

export const objectId = (e: Pick<EntityInput, "entityType" | "entityId">) => `${e.entityType}:${e.entityId}`;
export const placeholderSprite = (kind: ObjectKind) => `placeholder/${kind}`;
