import { EntityManager, In } from 'typeorm';
import { TrophyGroup } from '../../entities/trophy-group.entity';

/**
 * Per-race group membership overrides.
 *
 * Applications belong to a group at regatta (leg) level via `application.groupId`.
 * A race can move a boat to another group for that race only; the mapping lives in
 * `race.groupOverrides` as `{ [applicationId]: groupId | null }` (null = no group).
 */
export type RaceGroupOverrides = Record<string, string | null>;

type RaceLike = { groupOverrides?: unknown } | null | undefined;
type AppLike = { id: string; groupId?: string | null };

export function readGroupOverrides(race: RaceLike): RaceGroupOverrides {
  const raw = race?.groupOverrides;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: RaceGroupOverrides = {};
  for (const [appId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string' && value) out[appId] = value;
    else if (value === null) out[appId] = null;
  }
  return out;
}

/** Group the application races in for this race (override, else regatta group). */
export function effectiveGroupId(race: RaceLike, app: AppLike | null | undefined): string | null {
  if (!app) return null;
  const overrides = readGroupOverrides(race);
  if (Object.prototype.hasOwnProperty.call(overrides, app.id)) return overrides[app.id];
  return app.groupId ?? null;
}

/**
 * Returns copies of `apps` with `groupId` / `group` replaced by this race's overrides.
 * Copies keep the entity prototype; never save them back (they carry race-only data).
 */
export async function overlayRaceGroups<T extends AppLike & { group?: TrophyGroup | null }>(
  manager: EntityManager,
  race: RaceLike,
  apps: T[],
): Promise<T[]> {
  const overrides = readGroupOverrides(race);
  const touched = apps.filter((a) => Object.prototype.hasOwnProperty.call(overrides, a.id));
  if (touched.length === 0) return apps;

  const ids = [...new Set(touched.map((a) => overrides[a.id]).filter((id): id is string => Boolean(id)))];
  const groups = ids.length
    ? await manager.getRepository(TrophyGroup).find({ where: { id: In(ids) } })
    : [];
  const byId = new Map(groups.map((g) => [g.id, g]));

  return apps.map((app) => {
    if (!Object.prototype.hasOwnProperty.call(overrides, app.id)) return app;
    const groupId = overrides[app.id];
    const clone = Object.assign(Object.create(Object.getPrototypeOf(app)), app) as T;
    clone.groupId = groupId;
    clone.group = groupId ? byId.get(groupId) ?? null : null;
    return clone;
  });
}
