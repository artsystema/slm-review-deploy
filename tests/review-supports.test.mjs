import assert from 'node:assert/strict';
import { it } from 'node:test';
import { estimatedSupports } from '../public/assets/review-3d.js';

// A raised frame and a separate island in one quantised mesh.
function fixture(height) {
  const positions = [];
  const indices = [];
  function box(x, y, w, h) {
    const i = positions.length / 3;
    positions.push(x, y, 0, x + w, y, 0, x + w, y + h, 0, x, y + h, 0);
    indices.push(i, i + 1, i + 2, i, i + 3, i + 2); // mixed winding
  }
  box(0, 0, 40000, 10000);
  box(0, 30000, 40000, 10000);
  box(0, 10000, 10000, 20000);
  box(30000, 10000, 10000, 20000);
  box(50000, 10000, 10000, 10000);
  return { origin: [9, 25, height], step: [0.001, 0.001, 0.001],
    positions: Uint16Array.from(positions), indices: Uint32Array.from(indices) };
}

it('projects the footprint including holes and separate islands, from plate to each part base', () => {
  const [frame, other] = estimatedSupports([fixture(6), fixture(0), fixture(7.5)]);
  assert.deepEqual(frame.origin, [9, 25, 0]);
  assert.equal(frame.step[2], 6);
  assert.equal(other.step[2], 7.5);
  // Each horizontal strip has four corners at the same height.
  const covers = (x, y) => {
    const p = frame.positions;
    for (let i = 0; i < p.length; i += 12) {
      if (p[i + 2] !== p[i + 8]) continue;
      if (p[i] * frame.step[0] <= x && x < p[i + 6] * frame.step[0]
        && p[i + 1] * frame.step[1] <= y && y < p[i + 7] * frame.step[1]) return true;
    }
    return false;
  };
  assert.ok(covers(5, 20) && covers(20, 5) && covers(55, 15));
  assert.ok(!covers(20, 20) && !covers(45, 15));
});

it('leaves published supports, plate contact, invalid heights and empty projections alone', () => {
  assert.deepEqual(estimatedSupports([fixture(6), { isSupport: true }]), []);
  assert.deepEqual(estimatedSupports([fixture(0), fixture(-1), fixture(NaN)]), []);
  assert.deepEqual(estimatedSupports([{ ...fixture(5), indices: [0, 1, 1] }]), []);
});

it('drops the estimate instead of displaying a partial footprint over budget', () => {
  // Many narrow, disconnected strips generate more than 25,000 quads.
  const positions = [];
  const indices = [];
  for (let x = 0; x < 64000; x += 1000) {
    const i = positions.length / 3;
    positions.push(x, 0, 0, x + 500, 0, 0, x + 500, 65535, 0, x, 65535, 0);
    indices.push(i, i + 1, i + 2, i, i + 2, i + 3);
  }
  const dense = { ...fixture(6), positions: Uint16Array.from(positions), indices: Uint32Array.from(indices) };
  assert.deepEqual(estimatedSupports([fixture(5), dense]), []);
});
