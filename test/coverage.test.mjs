import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateCoverage } from '../lib/domain/coverage.mjs';

const boat = (id, sectors, seats, handoffArea) => ({
  id,
  sectors,
  seats,
  handoffArea: handoffArea ?? null,
  divertedTo: null,
});
const demand = (sessionId, sector, zone, heads, slot = 't1', groupId = sessionId) => ({
  sessionId, groupId, sector, zone, heads, slot,
});

test('同船可共享多场，但同时段累计人数受座位上限约束', () => {
  const result = evaluateCoverage({
    demands: [
      demand('s1', 'east-out', '湾东', 10),
      demand('s2', 'east-out', '湾东', 10),
    ],
    boats: [boat('D8', ['east-out'], 16)],
    handoffs: new Map(),
  });
  assert.equal(result.feasible, false);
  assert.equal(result.blockers[0].code, 'BOAT_CAPACITY');
  assert.equal(result.blockers[0].shortage, 4);

  const ok = evaluateCoverage({
    demands: [
      demand('s1', 'east-out', '湾东', 10, '上午'),
      demand('s2', 'east-out', '湾东', 10, '下午'),
    ],
    boats: [boat('D8', ['east-out'], 16)],
    handoffs: new Map(),
  });
  assert.equal(ok.feasible, true);
  assert.deepEqual([...ok.assignments.values()], ['D8', 'D8']);
});

test('扇区不覆盖与跨区缺接手确认分别报出原因', () => {
  const result = evaluateCoverage({
    demands: [demand('s1', 'west-in', '湾西', 6)],
    boats: [boat('D7', ['east-in'], 14, '湾东')],
    handoffs: new Map(),
  });
  assert.equal(result.feasible, false);
  assert.deepEqual(result.blockers[0].reasons.sort(),
    ['BOAT_HANDOFF_MISSING', 'BOAT_SECTOR_MISMATCH']);

  const crossZone = evaluateCoverage({
    demands: [demand('s1', 'west-in', '湾西', 6)],
    boats: [boat('D8', ['east-out', 'west-in'], 16, '湾东')],
    handoffs: new Map(),
  });
  assert.equal(crossZone.feasible, false);
  assert.ok(crossZone.blockers[0].reasons.includes('BOAT_HANDOFF_MISSING'));

  const handoffs = new Map([['D8@湾西', { responder: 'D8', zone: '湾西' }]]);
  const accepted = evaluateCoverage({
    demands: [demand('s1', 'west-in', '湾西', 6)],
    boats: [boat('D8', ['east-out', 'west-in'], 16, '湾东')],
    handoffs,
  });
  assert.equal(accepted.feasible, true);
});

test('临时转处置的船不进入值守候选', () => {
  const d8 = boat('D8', ['west-in'], 16);
  d8.divertedTo = 'INC-1';
  const result = evaluateCoverage({
    demands: [demand('s1', 'west-in', '湾西', 6)],
    boats: [d8],
    handoffs: new Map(),
  });
  assert.equal(result.feasible, false);
  assert.ok(result.blockers[0].reasons.includes('BOAT_DIVERTED'));
});
