import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bootstrapFromFixtures } from '../lib/domain/bootstrap.mjs';
import { onWaterView } from '../lib/domain/views.mjs';

test('fixture 全量装载：重复清点不重复计数，全员返岸后水面清空', async () => {
  const { schedule, signalResults } = await bootstrapFromFixtures({ ingestSignals: true });

  const sig11 = signalResults.find((item) => item.id === 'SIG-11');
  assert.deepEqual(sig11.duplicate, ['SYN-R8-8']);
  assert.deepEqual(sig11.applied, []);

  const headcount = schedule.personHeadcountStatus(schedule.activeSessionByGroup.get('R-8'));
  assert.equal(headcount.total, 10);
  assert.equal(headcount.returnedCount, 10);
  assert.equal(headcount.onWaterCount, 0);
  assert.equal(onWaterView(schedule).length, 0);

  const handoff = schedule.handoffs.get('D8@湾西');
  assert.equal(handoff.signalId, 'SIG-12');
  assert.equal(handoff.source, '湾西负责人');
});

test('fixture 不装载信号时保留封航前的中间态，可逐条喂入', async () => {
  const { schedule, rawSignals } = await bootstrapFromFixtures();
  assert.equal(schedule.signals.size, 0);

  const closure = rawSignals.find((signal) => signal.id === 'SIG-7');
  schedule.ingestSignal(closure);
  assert.equal(schedule.venueStatus('V-7').closed, true);
  assert.equal(onWaterView(schedule)[0].onWaterCount, 10);
});
