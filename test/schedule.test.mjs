import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Schedule } from '../lib/domain/schedule.mjs';
import { Codes, DomainError } from '../lib/domain/errors.mjs';
import {
  candidateGateView,
  dutyBoatsView,
  groupView,
  onWaterView,
  personTraceView,
  releaseGapsView,
} from '../lib/domain/views.mjs';

const keys = (prefix, n) => Array.from({ length: n }, (_x, i) => `${prefix}-${i + 1}`);

function buildScenario() {
  const schedule = new Schedule();
  schedule.publishVenue({
    id: 'V-7', zone: '湾东', sector: 'east-in', capacity: 16,
    allowedClasses: ['公开', '精英'], allowedActivities: ['桨板绕标'],
  });
  schedule.publishVenue({
    id: 'V-8', zone: '湾东', sector: 'east-out', capacity: 14,
    allowedClasses: ['公开', '精英'], allowedActivities: ['桨板绕标'],
  });
  schedule.publishVenue({
    id: 'V-9', zone: '湾西', sector: 'west-in', capacity: 16,
    allowedClasses: ['公开', '精英'], allowedActivities: ['桨板绕标'],
  });
  schedule.registerResponder({
    id: 'D7', seats: 14, sectors: ['east-in', 'east-out'], handoffArea: '湾东',
  });
  schedule.registerResponder({
    id: 'D8', seats: 16, sectors: ['east-out', 'west-in'], handoffArea: '湾东',
  });
  return schedule;
}

const expectError = (code, fn) => {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof DomainError);
    assert.equal(error.code, code);
    return true;
  });
};

test('封航只阻断进入：已下水组继续计入原扇区响应人数，全部返岸才解除', () => {
  const schedule = buildScenario();
  const { group } = schedule.submitGroup({
    id: 'R-8', className: '公开', brief: 'V-7:v1', venueId: 'V-7',
    personKeys: keys('P', 10),
  });
  schedule.checkIn({ groupId: group.id, personKeys: group.personKeys });
  schedule.releaseGroup({ groupId: group.id });

  schedule.ingestSignal({
    id: 'SIG-7', kind: '封航', venue: 'V-7', effectiveAt: '2026-12-05T10:03+08:00',
  });
  assert.equal(schedule.venueStatus('V-7').closed, true);
  assert.equal(onWaterView(schedule).length, 1);
  assert.equal(onWaterView(schedule)[0].onWaterCount, 10);

  schedule.ingestSignal({
    id: 'SIG-8', kind: '返岸', venue: 'V-7', group: 'R-8',
    personKeys: keys('P', 8), effectiveAt: '2026-12-05T10:19+08:00',
  });
  const sessionId = schedule.activeSessionByGroup.get('R-8');
  let session = schedule.sessions.get(sessionId);
  assert.equal(session.endedAt, null);
  assert.equal(schedule.personHeadcountStatus(sessionId).onWaterCount, 2);

  schedule.ingestSignal({
    id: 'SIG-10', kind: '返岸', venue: 'V-7', group: 'R-8',
    personKeys: ['P-9', 'P-10'], effectiveAt: '2026-12-05T10:37+08:00',
  });
  session = schedule.sessions.get(sessionId);
  assert.ok(session.endedAt);
  assert.equal(onWaterView(schedule).length, 0);
  assert.equal(dutyBoatsView(schedule)[0].assignments.length, 0);
});

test('重复清点同一人不计数两次，也不释放另一小组名额', () => {
  const schedule = buildScenario();
  const { group } = schedule.submitGroup({
    id: 'R-8', className: '公开', brief: 'V-7:v1', venueId: 'V-7',
    personKeys: keys('P', 10),
  });
  schedule.checkIn({ groupId: group.id, personKeys: group.personKeys });
  schedule.releaseGroup({ groupId: group.id });

  const first = schedule.ingestSignal({
    id: 'SIG-8', kind: '返岸', venue: 'V-7', group: 'R-8',
    personKeys: keys('P', 8), effectiveAt: '2026-12-05T10:19+08:00',
  });
  assert.deepEqual(first.duplicate, []);

  // 后补来源重复点 P-8：applied 为空、duplicate 命中，返岸数仍是 8。
  const repeat = schedule.ingestSignal({
    id: 'SIG-11', kind: '返岸', venue: 'V-7', group: 'R-8',
    personKeys: ['P-8'], effectiveAt: '2026-12-05T10:24:00+08:00',
    source: '西浮桥清点员',
  });
  assert.deepEqual(repeat.applied, []);
  assert.deepEqual(repeat.duplicate, ['P-8']);
  const status = schedule.personHeadcountStatus(schedule.activeSessionByGroup.get('R-8'));
  assert.equal(status.returnedCount, 8);
  assert.equal(status.onWaterCount, 2);

  // 同编号信号不可重复入账。
  expectError(Codes.SIGNAL_DUPLICATE, () => schedule.ingestSignal({
    id: 'SIG-8', kind: '返岸', venue: 'V-7', group: 'R-8',
    personKeys: ['P-1'], effectiveAt: '2026-12-05T10:20+08:00',
  }));
});

test('改航需过新水域经验组、当地说明、签到与值守四道关', () => {
  const schedule = buildScenario();
  schedule.venues.get('V-9').allowedClasses = ['公开'];
  const { group } = schedule.submitGroup({
    id: 'R-9', className: '精英', brief: 'V-8:v1', venueId: 'V-8',
    personKeys: keys('E', 12),
  });

  const candidate = schedule.createRerouteCandidate({
    groupId: group.id, targetVenueId: 'V-9', personKeys: keys('E', 10),
  });
  schedule.confirmReroute({ candidateId: candidate.id, personKeys: keys('E', 10) });

  let gate = candidateGateView(schedule, candidate.id);
  const codes = gate.blockers.map((blocker) => blocker.code);
  assert.ok(codes.includes(Codes.CLASS_NOT_ALLOWED));
  assert.ok(codes.includes(Codes.BRIEF_MISSING_LOCAL));
  const coverageBlocker = gate.blockers.find((blocker) => blocker.reasons);
  assert.ok(coverageBlocker.reasons.includes(Codes.BOAT_HANDOFF_MISSING));

  schedule.venues.get('V-9').allowedClasses = ['公开', '精英'];
  schedule.supplementLocalBrief({ candidateId: candidate.id, brief: 'V-9:v1' });

  // 接手确认前跨区船不可用。
  expectError(Codes.CHECKIN_INCOMPLETE, () =>
    schedule.releaseReroute({ candidateId: candidate.id }));
  schedule.ingestSignal({
    id: 'SIG-12', kind: '值守接手', venue: 'V-9', responder: 'D8',
    effectiveAt: '2026-12-05T10:38:00+08:00', source: '湾西负责人',
  });
  gate = candidateGateView(schedule, candidate.id);
  assert.equal(gate.canRelease, true);

  const { session } = schedule.releaseReroute({ candidateId: candidate.id, leaderId: '领队' });
  assert.equal(session.venueId, 'V-9');
  assert.equal(session.checkedIn.size, 10);

  // 未改航的两人仍在原名册；已放行改航的十人归属新场次，不再列为可改航。
  const view = groupView(schedule, 'R-9');
  assert.deepEqual(view.reroutable, ['E-11', 'E-12']);
  assert.equal(view.members.length, 12);

  // 已接手报名不能因场地恢复被取消。
  expectError(Codes.TAKEOVER_LOCKED, () =>
    schedule.cancelRerouteCandidate({ candidateId: candidate.id }));
  schedule.ingestSignal({
    id: 'SIG-13', kind: '恢复', venue: 'V-8', effectiveAt: '2026-12-05T11:00+08:00',
  });
  assert.equal(schedule.candidates.get(candidate.id).status, 'released');
});

test('仍在水上的人不能改航，未放行候选可以重新协商', () => {
  const schedule = buildScenario();
  const { group } = schedule.submitGroup({
    id: 'R-8', className: '公开', brief: 'V-7:v1', venueId: 'V-7',
    personKeys: keys('P', 4),
  });
  schedule.checkIn({ groupId: group.id, personKeys: group.personKeys });
  schedule.releaseGroup({ groupId: group.id });
  schedule.ingestSignal({
    id: 'SIG-7', kind: '封航', venue: 'V-7', effectiveAt: '2026-12-05T10:03+08:00',
  });

  expectError(Codes.PERSON_ON_WATER, () => schedule.createRerouteCandidate({
    groupId: group.id, targetVenueId: 'V-8', personKeys: ['P-1'],
  }));

  // 返岸一人后，该人可改航；候选在放行前允许取消重谈。
  schedule.ingestSignal({
    id: 'SIG-8', kind: '返岸', venue: 'V-7', group: 'R-8',
    personKeys: ['P-1'], effectiveAt: '2026-12-05T10:19+08:00',
  });
  const candidate = schedule.createRerouteCandidate({
    groupId: group.id, targetVenueId: 'V-8', personKeys: ['P-1'],
  });
  schedule.cancelRerouteCandidate({ candidateId: candidate.id, reason: '人数重排' });
  assert.equal(schedule.candidates.get(candidate.id).status, 'cancelled');
});

test('只确认部分人时，未确认者留在原名册且不占新场名额', () => {
  const schedule = buildScenario();
  const { group } = schedule.submitGroup({
    id: 'R-1', className: '公开', brief: 'V-8:v1', venueId: 'V-8',
    personKeys: keys('P', 5),
  });
  const candidate = schedule.createRerouteCandidate({
    groupId: group.id, targetVenueId: 'V-9', personKeys: keys('P', 5),
  });
  schedule.supplementLocalBrief({ candidateId: candidate.id, brief: 'V-9:v1' });
  schedule.ingestSignal({
    id: 'H-1', kind: '值守接手', venue: 'V-9', responder: 'D8',
    effectiveAt: '2026-12-05T09:00+08:00', source: '湾西负责人',
  });
  // 只有前三人确认。
  schedule.confirmReroute({ candidateId: candidate.id, personKeys: keys('P', 3) });
  const { session } = schedule.releaseReroute({ candidateId: candidate.id });

  assert.deepEqual(session.personKeys, ['P-1', 'P-2', 'P-3']);
  const view = groupView(schedule, group.id);
  assert.deepEqual(view.reroutable, ['P-4', 'P-5']);
  // 未确认者没有新场名额保留。
  assert.equal(schedule.reservations.get('P-4')?.get(session.slot) ?? null, null);
  assert.equal(schedule.reservations.get('P-1').get(session.slot), session.id);
});

test('每人同一时段只保留一个名额，不同时段互不影响', () => {
  const schedule = buildScenario();
  const first = schedule.submitGroup({
    id: 'R-1', className: '公开', brief: 'V-8:v1', venueId: 'V-8',
    personKeys: ['P-1', 'P-2'], slot: '上午',
  });
  schedule.checkIn({ groupId: first.group.id, personKeys: ['P-1', 'P-2'] });
  schedule.releaseGroup({ groupId: first.group.id });

  const clash = schedule.submitGroup({
    id: 'R-2', className: '公开', brief: 'V-8:v1', venueId: 'V-8',
    personKeys: ['P-1'], slot: '上午',
  });
  schedule.checkIn({ groupId: clash.group.id, personKeys: ['P-1'] });
  expectError(Codes.DOUBLE_BOOKED, () => schedule.releaseGroup({ groupId: clash.group.id }));

  const otherSlot = schedule.submitGroup({
    id: 'R-3', className: '公开', brief: 'V-8:v1', venueId: 'V-8',
    personKeys: ['P-1'], slot: '下午',
  });
  schedule.checkIn({ groupId: otherSlot.group.id, personKeys: ['P-1'] });
  assert.doesNotThrow(() => schedule.releaseGroup({ groupId: otherSlot.group.id }));
});

test('人数上限与签到缺口挡住放行，缺口视图可被前台读取', () => {
  const schedule = buildScenario();
  schedule.venues.get('V-8').capacity = 3;
  const { group } = schedule.submitGroup({
    id: 'R-1', className: '公开', brief: 'V-8:v1', venueId: 'V-8',
    personKeys: keys('P', 5),
  });
  const gaps = releaseGapsView(schedule, { groupId: group.id });
  const codes = gaps[0].blockers.map((blocker) => blocker.code);
  assert.ok(codes.includes(Codes.CHECKIN_INCOMPLETE));
  assert.ok(codes.includes(Codes.CAPACITY_EXCEEDED));
  assert.equal(gaps[0].canRelease, false);
});

test('待命船转处置期间不承担任何值守，恢复后重新可用', () => {
  const schedule = buildScenario();
  const { group } = schedule.submitGroup({
    id: 'R-1', className: '公开', brief: 'V-9:v1', venueId: 'V-9',
    personKeys: keys('P', 6),
  });
  schedule.ingestSignal({
    id: 'H-1', kind: '值守接手', venue: 'V-9', responder: 'D8',
    effectiveAt: '2026-12-05T09:00+08:00', source: '湾西负责人',
  });
  schedule.checkIn({ groupId: group.id, personKeys: group.personKeys });
  assert.doesNotThrow(() => schedule.releaseGroup({ groupId: group.id }));

  schedule.divertResponder({ responderId: 'D8', incidentId: 'INC-1' });
  const boat = dutyBoatsView(schedule).find((item) => item.responderId === 'D8');
  assert.equal(boat.available, false);
  assert.equal(boat.divertedTo, 'INC-1');

  // 新场次在唯一可用船转处置后无法获得覆盖。
  const next = schedule.submitGroup({
    id: 'R-2', className: '公开', brief: 'V-9:v1', venueId: 'V-9',
    personKeys: keys('Q', 4),
  });
  schedule.checkIn({ groupId: next.group.id, personKeys: next.group.personKeys });
  expectError(Codes.CHECKIN_INCOMPLETE, () => schedule.releaseGroup({ groupId: next.group.id }));

  schedule.restoreResponder({ responderId: 'D8' });
  assert.doesNotThrow(() => schedule.releaseGroup({ groupId: next.group.id }));
});

test('旧场次回执不能放行新场：追溯按实际人和场次隔离', () => {
  const schedule = buildScenario();
  const first = schedule.submitGroup({
    id: 'R-1', className: '公开', brief: 'V-7:v1', venueId: 'V-7',
    personKeys: ['P-1', 'P-2'],
  });
  schedule.checkIn({ groupId: first.group.id, personKeys: ['P-1', 'P-2'] });
  schedule.releaseGroup({ groupId: first.group.id });
  schedule.ingestSignal({
    id: 'B-1', kind: '返岸', venue: 'V-7', group: 'R-1',
    personKeys: ['P-1', 'P-2'], effectiveAt: '2026-12-05T10:20+08:00',
  });

  // 同一组改到 V-8 形成新场次；旧 V-7 回执对新场次无效。
  const candidate = schedule.createRerouteCandidate({
    groupId: 'R-1', targetVenueId: 'V-8', personKeys: ['P-1', 'P-2'],
  });
  schedule.supplementLocalBrief({ candidateId: candidate.id, brief: 'V-8:v1' });
  schedule.confirmReroute({ candidateId: candidate.id, personKeys: ['P-1', 'P-2'] });
  const { session } = schedule.releaseReroute({ candidateId: candidate.id });

  const trace = personTraceView(schedule, 'P-1');
  assert.equal(trace.sessions.length, 2);
  const newSession = trace.sessions.find((item) => item.sessionId === session.id);
  assert.equal(newSession.onWater, true);
  assert.equal(newSession.returnBasis, null);
  const oldSession = trace.sessions.find((item) => item.venueId === 'V-7');
  assert.equal(oldSession.returnBasis.signalId, 'B-1');

  // 旧信号编号再报一次新场次也不会被接受（编号幂等 + 场次不匹配双重防护）。
  expectError(Codes.SIGNAL_DUPLICATE, () => schedule.ingestSignal({
    id: 'B-1', kind: '返岸', venue: 'V-8', group: 'R-1',
    personKeys: ['P-1'], effectiveAt: '2026-12-05T11:00+08:00',
  }));
});

test('返岸信号乱序到达时，去重只认“人+场次”，不依赖接收顺序', () => {
  const schedule = buildScenario();
  const { group } = schedule.submitGroup({
    id: 'R-8', className: '公开', brief: 'V-7:v1', venueId: 'V-7',
    personKeys: keys('P', 3),
  });
  schedule.checkIn({ groupId: group.id, personKeys: group.personKeys });
  schedule.releaseGroup({ groupId: group.id });

  // 先收到时刻较晚的补点来源（10:24 点 P-1），再收到时刻较早的正式清点（10:19 含 P-1）。
  schedule.ingestSignal({
    id: 'LATE', kind: '返岸', venue: 'V-7', group: 'R-8',
    personKeys: ['P-1'], effectiveAt: '2026-12-05T10:24:00+08:00', source: '西浮桥',
  });
  const early = schedule.ingestSignal({
    id: 'EARLY', kind: '返岸', venue: 'V-7', group: 'R-8',
    personKeys: ['P-1', 'P-2', 'P-3'], effectiveAt: '2026-12-05T10:19+08:00',
  });
  assert.deepEqual(early.duplicate, ['P-1']);
  assert.deepEqual(early.applied.sort(), ['P-2', 'P-3']);

  const status = schedule.personHeadcountStatus(schedule.activeSessionByGroup.get('R-8'));
  assert.equal(status.returnedCount, 3);
  assert.equal(status.onWaterCount, 0);
  assert.ok(status.ended);
});

test('值守共享只在覆盖、座位、同时值守都满足时放行', () => {
  const schedule = buildScenario();
  const a = schedule.submitGroup({
    id: 'R-1', className: '公开', brief: 'V-8:v1', venueId: 'V-8',
    personKeys: keys('A', 10),
  });
  const b = schedule.submitGroup({
    id: 'R-2', className: '公开', brief: 'V-8:v1', venueId: 'V-8',
    personKeys: keys('B', 10),
  });
  schedule.checkIn({ groupId: a.group.id, personKeys: a.group.personKeys });
  schedule.checkIn({ groupId: b.group.id, personKeys: b.group.personKeys });
  schedule.releaseGroup({ groupId: a.group.id });
  // D8 只剩 6 个座位，D7 不覆盖 east-out：第二场被容量缺口挡住。
  expectError(Codes.CHECKIN_INCOMPLETE, () => schedule.releaseGroup({ groupId: b.group.id }));
});
