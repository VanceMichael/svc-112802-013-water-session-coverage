import { bootstrapFromFixtures } from './domain/bootstrap.mjs';
import { Codes, DomainError } from './domain/errors.mjs';
import {
  candidateGateView,
  candidateView,
  dutyBoatsView,
  groupView,
  onWaterView,
  personTraceView,
  releaseGapsView,
} from './domain/views.mjs';

const line = (title) => console.log(`\n=== ${title} ===`);
const show = (value) => console.log(JSON.stringify(value, null, 2));
const byId = (records, id) => records.find((record) => record.id === id);
const expectBlocked = (code, fn) => {
  try {
    fn();
    throw new Error('预期被规则拦截却成功了：' + code);
  } catch (error) {
    if (error instanceof DomainError) {
      console.log(`  已拦截 [${error.code}]：${error.message}`);
    } else {
      throw error;
    }
  }
};

const { schedule, rawSignals } = await bootstrapFromFixtures();

line('阶段 1：SIG-7 封航 V-7。封航只阻断进入，R-8 已下水仍在水上');
show(schedule.ingestSignal(byId(rawSignals, 'SIG-7')));
show(onWaterView(schedule));
show(schedule.venueStatus('V-7'));

line('阶段 2：SIG-8 只回来 8 人，原扇区响应人数继续按 10 人计');
show(schedule.ingestSignal(byId(rawSignals, 'SIG-8')));
show(schedule.personHeadcountStatus(schedule.activeSessionByGroup.get('R-8')));

line('阶段 3：SIG-9 宣布 V-8 恢复开放——恢复开放不等于可以马上带人改航');
show(schedule.ingestSignal(byId(rawSignals, 'SIG-9')));
// 按新水域要求补充经验组与活动限制。
schedule.venues.get('V-8').allowedClasses = ['精英'];
schedule.venues.get('V-9').allowedClasses = ['公开', '精英'];
schedule.venues.get('V-9').allowedActivities = ['桨板绕标'];

const r9 = schedule.groups.get('R-9');
const movingKeys = r9.personKeys.slice(0, 10);
const candidate = schedule.createRerouteCandidate({
  groupId: 'R-9',
  targetVenueId: 'V-9',
  personKeys: movingKeys,
});
console.log(`生成改航候选 ${candidate.id}：10 人改 V-9，2 人留在 V-8 原名册`);

line('阶段 4：换区要补当地水域说明；未补前缺口明确');
show(candidateGateView(schedule, candidate.id));
schedule.supplementLocalBrief({ candidateId: candidate.id, brief: 'V-9:v1' });
for (const key of movingKeys) {
  schedule.confirmReroute({ candidateId: candidate.id, personKeys: [key] });
}

line('阶段 5：D8 是湾东的船，跨区到湾西缺接手确认；且 R-8 未返岸占着响应能力');
show(candidateGateView(schedule, candidate.id));
expectBlocked(Codes.BOAT_HANDOFF_MISSING, () =>
  schedule.releaseReroute({ candidateId: candidate.id, leaderId: '领队-林' }));

line('阶段 6：迟到的 SIG-11（时刻 10:24，早于 SIG-8 的 10:19？否——只重复点 SYN-R8-8）');
// SIG-11 是后补的另一个清点点来源：同一人不能算两次。
show(schedule.ingestSignal(byId(rawSignals, 'SIG-11')));
show(schedule.personHeadcountStatus(schedule.activeSessionByGroup.get('R-8')));

line('阶段 7：SIG-10 剩余两人返岸，全部确定返岸才解除 R-8 对 D7 的值守要求');
show(schedule.ingestSignal(byId(rawSignals, 'SIG-10')));
show(onWaterView(schedule));
show(dutyBoatsView(schedule));

line('阶段 8：SIG-12 湾西负责人确认接手 D8，跨区资格成立，缺口清零');
show(schedule.ingestSignal(byId(rawSignals, 'SIG-12')));
show(candidateGateView(schedule, candidate.id));

line('阶段 9：实际放行改航（确认当时事实），随后重新签到');
const reroute = schedule.releaseReroute({ candidateId: candidate.id, leaderId: '领队-林' });
show(reroute);
for (const key of movingKeys) {
  schedule.rerouteRecheckIn({ candidateId: candidate.id, personKeys: [key] });
}
show(candidateView(schedule, candidate.id));

line('阶段 10：留在原地的两人仍在 R-9 原名册；已接手报名不可被场地恢复取消');
show(groupView(schedule, 'R-9'));
expectBlocked(Codes.TAKEOVER_LOCKED, () =>
  schedule.cancelRerouteCandidate({ candidateId: candidate.id }));

line('阶段 11：D8 临时转为处置，不能同时替换原组和新组的值守');
schedule.divertResponder({ responderId: 'D8', incidentId: 'INC-1' });
show(releaseGapsView(schedule));
show(dutyBoatsView(schedule).find((boat) => boat.responderId === 'D8'));
schedule.restoreResponder({ responderId: 'D8' });

line('阶段 12：每人同一时段只能保留一个名额');
expectBlocked(Codes.DOUBLE_BOOKED, () => {
  const clash = schedule.submitGroup({
    className: '公开',
    brief: 'V-9:v1',
    venueId: 'V-9',
    personKeys: [movingKeys[0]],
  });
  schedule.checkIn({ groupId: clash.group.id, personKeys: [movingKeys[0]] });
  schedule.releaseGroup({ groupId: clash.group.id });
});

line('阶段 13：回岸追溯凭实际人和场次，旧场次回执不会放行新场');
show(personTraceView(schedule, 'SYN-R8-8'));
show(personTraceView(schedule, movingKeys[0]));
