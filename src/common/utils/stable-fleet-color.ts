/** Shared palette for map markers / trails. Index must stay stable per boat id. */
export const FLEET_COLORS = [
  '#0ea5e9',
  '#8b5cf6',
  '#f59e0b',
  '#10b981',
  '#ef4444',
  '#ec4899',
  '#6366f1',
  '#14b8a6',
];

/** Deterministic color from boat/application id so fleet order never reshuffles colors. */
export function stableFleetColor(id: string | null | undefined): string {
  const key = String(id || '');
  if (!key) return FLEET_COLORS[0];
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return FLEET_COLORS[hash % FLEET_COLORS.length];
}
