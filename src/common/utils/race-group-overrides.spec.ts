import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { effectiveGroupId, overlayRaceGroups, readGroupOverrides } from './race-group-overrides';

describe('race-group-overrides', () => {
  const app = { id: 'a1', groupId: 'g1' };

  it('falls back to the regatta group without an override', () => {
    assert.equal(effectiveGroupId({ groupOverrides: {} }, app), 'g1');
    assert.equal(effectiveGroupId(null, app), 'g1');
  });

  it('uses the per-race override, including an explicit "no group"', () => {
    assert.equal(effectiveGroupId({ groupOverrides: { a1: 'g2' } }, app), 'g2');
    assert.equal(effectiveGroupId({ groupOverrides: { a1: null } }, app), null);
  });

  it('ignores malformed override values', () => {
    assert.deepEqual(readGroupOverrides({ groupOverrides: { a1: 5, a2: '', a3: 'g3' } }), { a3: 'g3' });
    assert.deepEqual(readGroupOverrides({ groupOverrides: ['x'] }), {});
  });

  it('overlays copies without touching the original application', async () => {
    const g2 = { id: 'g2', name: 'B Grubu' };
    const manager = { getRepository: () => ({ find: async () => [g2] }) } as any;
    const original = { id: 'a1', groupId: 'g1', group: { id: 'g1', name: 'A' } } as any;
    const other = { id: 'a2', groupId: 'g1', group: null } as any;
    const [moved, untouched] = await overlayRaceGroups(
      manager,
      { groupOverrides: { a1: 'g2' } },
      [original, other],
    );
    assert.equal(moved.groupId, 'g2');
    assert.equal(moved.group, g2);
    assert.equal(original.groupId, 'g1');
    assert.equal(untouched, other);
  });
});
