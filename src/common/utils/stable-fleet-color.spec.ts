import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FLEET_COLORS, stableFleetColor } from './stable-fleet-color';

describe('stableFleetColor', () => {
  it('keeps the same boat color across repeated and interleaved lookups', () => {
    const boatIds = [
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
      'tekne-İzmir-⛵',
      'long-boat-id-'.repeat(50),
    ];
    const initialColors = boatIds.map(stableFleetColor);

    for (let repeat = 0; repeat < 10; repeat += 1) {
      boatIds.forEach((id, index) => {
        const color = stableFleetColor(id);
        assert.equal(color, initialColors[index]);
        assert.ok(FLEET_COLORS.includes(color));
      });
    }
  });

  it('preserves boat colors when the fleet is reordered, extended or filtered', () => {
    const boatIds = ['boat-a', 'boat-b', 'boat-c', 'boat-d'];
    const initialColors = new Map(boatIds.map((id) => [id, stableFleetColor(id)]));
    const fleets = [
      [...boatIds].reverse(),
      [...boatIds.slice(1), boatIds[0]],
      ['boat-new', ...boatIds],
      [boatIds[1], boatIds[3]],
    ];

    for (const fleet of fleets) {
      const colors = new Map(fleet.map((id) => [id, stableFleetColor(id)]));
      for (const id of boatIds.filter((id) => colors.has(id))) {
        assert.equal(colors.get(id), initialColors.get(id));
      }
    }
  });

  it('distributes different boat ids across the entire finite palette', () => {
    const colors = Array.from({ length: 64 }, (_, index) =>
      stableFleetColor(`00000000-0000-4000-8000-${index.toString().padStart(12, '0')}`),
    );

    assert.deepEqual(new Set(colors), new Set(FLEET_COLORS));
  });

  it('uses the first palette color when no identity is available', () => {
    for (const id of [null, undefined, '']) {
      assert.equal(stableFleetColor(id), FLEET_COLORS[0]);
    }
  });
});
