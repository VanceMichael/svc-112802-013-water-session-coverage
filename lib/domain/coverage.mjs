import { Codes } from './errors.mjs';

/**
 * 值守覆盖判定（纯函数）。
 *
 * 一条船可同时为多个场次值守，但必须同时满足：
 *  1. 船的 sectors 覆盖场次所在扇区；
 *  2. 跨区（船属 handoffArea 与场次 zone 不同）时，接手地负责人已确认；
 *  3. 同一时段（slot）累计责任人数不超过船的 seats；
 *  4. 被临时转为处置（divertedTo）的船不再承担任何值守。
 *
 * @returns {{ feasible: boolean, assignments: Map, blockers: Array, boatLoads: Map }}
 */
export function evaluateCoverage({ demands, boats, handoffs }) {
  const blockers = [];
  const prepared = demands.map((demand) => {
    const candidates = [];
    const reasons = new Set();
    for (const boat of boats) {
      let eligible = true;
      if (boat.divertedTo) {
        // 转处置的船不进入候选；它身上的其他缺口不再叠加。
        reasons.add(Codes.BOAT_DIVERTED);
        continue;
      }
      if (!boat.sectors.includes(demand.sector)) {
        reasons.add(Codes.BOAT_SECTOR_MISMATCH);
        eligible = false;
      }
      const crossZone = boat.handoffArea && boat.handoffArea !== demand.zone;
      if (crossZone && !handoffs.has(boat.id + '@' + demand.zone)) {
        // 即使扇区不匹配也照实记录接手缺口，避免一个原因掩盖另一个。
        reasons.add(Codes.BOAT_HANDOFF_MISSING);
        eligible = false;
      }
      if (eligible) {
        candidates.push(boat);
      }
    }
    return { demand, candidates, reasons: [...reasons] };
  });

  // 硬性资格缺口：扇区不覆盖、缺跨区接手确认、船已转处置。
  for (const { demand, candidates, reasons } of prepared) {
    if (candidates.length === 0) {
      blockers.push({
        code: reasons[0] ?? Codes.BOAT_SECTOR_MISMATCH,
        reasons,
        sessionId: demand.sessionId,
        groupId: demand.groupId,
        sector: demand.sector,
        zone: demand.zone,
      });
    }
  }

  // loads: boatId -> slot -> 已担责任人数
  const loads = new Map();
  const assignments = new Map();

  const remaining = (boat, slot) => {
    const used = loads.get(boat.id)?.get(slot) ?? 0;
    return boat.seats - used;
  };
  const apply = (boat, demand, sign) => {
    if (!loads.has(boat.id)) {
      loads.set(boat.id, new Map());
    }
    const perSlot = loads.get(boat.id);
    perSlot.set(demand.slot, (perSlot.get(demand.slot) ?? 0) + sign * demand.heads);
  };

  function search(index) {
    if (index === prepared.length) {
      return true;
    }
    const { demand, candidates } = prepared[index];
    if (candidates.length === 0) {
      return false;
    }
    for (const boat of candidates) {
      if (remaining(boat, demand.slot) < demand.heads) {
        continue;
      }
      apply(boat, demand, +1);
      assignments.set(demand.sessionId, boat.id);
      if (search(index + 1)) {
        return true;
      }
      assignments.delete(demand.sessionId);
      apply(boat, demand, -1);
    }
    return false;
  }

  const feasible = blockers.length === 0 && search(0);

  // 资格都满足但座位/同时值守不足：贪心复跑，定位挡路的场次与缺口人数。
  if (!feasible && blockers.length === 0) {
    const greedyLoads = new Map();
    for (const { demand, candidates } of prepared) {
      let placed = false;
      for (const boat of candidates) {
        const used = greedyLoads.get(boat.id)?.get(demand.slot) ?? 0;
        if (used + demand.heads <= boat.seats) {
          if (!greedyLoads.has(boat.id)) {
            greedyLoads.set(boat.id, new Map());
          }
          greedyLoads.get(boat.id).set(demand.slot, used + demand.heads);
          placed = true;
          break;
        }
      }
      if (!placed) {
        const seats = candidates.map((boat) => ({
          boatId: boat.id,
          remaining: Math.max(0, boat.seats - (greedyLoads.get(boat.id)?.get(demand.slot) ?? 0)),
        }));
        const bestRemaining = Math.max(...seats.map((item) => item.remaining));
        blockers.push({
          code: Codes.BOAT_CAPACITY,
          sessionId: demand.sessionId,
          groupId: demand.groupId,
          slot: demand.slot,
          shortage: demand.heads - bestRemaining,
          candidates: seats,
        });
      }
    }
  }

  return { feasible, assignments, blockers, boatLoads: loads };
}
