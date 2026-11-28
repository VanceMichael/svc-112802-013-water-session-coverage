import { readRecords } from '../records.mjs';
import { Schedule } from './schedule.mjs';

/**
 * 用 fixtures/ 下的来源资料构建一个可运行的调度实例。
 * 装载只做字段映射，不做推断决策：开放状态、返岸计数等一律由领域对象重算。
 * 信号默认不装载，调用方可按时间逐条 ingestSignal，观察封航后的中间态。
 */
export async function bootstrapFromFixtures({ ingestSignals = false } = {}) {
  const [venues, rosters, responders, signals] = await Promise.all([
    readRecords('venue'),
    readRecords('roster'),
    readRecords('responder'),
    readRecords('signal'),
  ]);

  const schedule = new Schedule();
  for (const venue of venues) {
    schedule.publishVenue({
      id: venue.id,
      zone: venue.zone,
      sector: venue.sector,
      capacity: venue.capacity,
      backupWindow: venue.backupWindow,
    });
  }
  for (const boat of responders) {
    schedule.registerResponder({
      id: boat.id,
      seats: boat.seats,
      sectors: boat.sectors,
      handoffArea: boat.handoffArea,
      releaseStatus: boat.releaseStatus,
      onDutyFor: boat.onDutyFor,
    });
  }

  const groupSession = new Map();
  for (const roster of rosters) {
    // 部分来源只报人数：按 SYN-<组号>-<序号> 合成人员代号，与 R-8 同一规则。
    const personKeys = roster.personKeys
      ?? Array.from({ length: roster.people }, (_unused, index) => {
        const seq = roster.id.replace(/^R-/, '');
        return `SYN-R${seq}-${index + 1}`;
      });
    const { group, session } = schedule.submitGroup({
      id: roster.id,
      className: roster.className,
      brief: roster.brief,
      venueId: roster.venue,
      personKeys,
    });
    groupSession.set(group.id, session.id);
    if (roster.departedAt) {
      // 资料里已出发的组：全员签到后按当时事实放行。
      schedule.checkIn({ groupId: group.id, personKeys: roster.personKeys });
      schedule.releaseGroup({ groupId: group.id });
    }
  }

  let signalResults = [];
  if (ingestSignals) {
    signalResults = signals.map((signal) => {
      try {
        return schedule.ingestSignal(signal);
      } catch (error) {
        return { signalId: signal.id, rejected: true, code: error.code, message: error.message };
      }
    });
  }

  return { schedule, groupSession, signalResults, rawSignals: signals };
}
