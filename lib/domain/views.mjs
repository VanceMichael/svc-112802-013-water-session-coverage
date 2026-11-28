import { Codes } from './errors.mjs';
import { evaluateCoverage } from './coverage.mjs';

/**
 * 前台视图：所有查询都从当前事实重算，不消费任何“放行结论”，
 * 这样后补的封航、返岸、接手信号都会立即反映到前台。
 */

/** 按组查出：名册各人状态、可改航人员、当前场次与缺口。 */
export function groupView(schedule, groupId) {
  const group = schedule.groups.get(groupId);
  if (!group) {
    return null;
  }
  const sessionId = schedule.activeSessionByGroup.get(groupId);
  const session = sessionId ? schedule.sessions.get(sessionId) : null;
  const venue = session ? schedule.venues.get(session.venueId) : null;

  const members = group.personKeys.map((personKey) => {
    const onWater = session?.status === 'released'
      && !session.endedAt
      && !isReturned(session, personKey);
    const openCandidate = [...schedule.candidates.values()].find(
      (candidate) => candidate.groupId === groupId
        && candidate.status === 'open'
        && candidate.personKeys.includes(personKey),
    );
    const releasedReroute = [...schedule.candidates.values()].find(
      (candidate) => candidate.groupId === groupId
        && candidate.status === 'released'
        && candidate.confirmedKeys.has(personKey),
    );
    return {
      personKey,
      checkedIn: session ? session.checkedIn.has(personKey) : false,
      onWater,
      returned: session ? isReturned(session, personKey) : false,
      rerouteCandidateId: openCandidate?.id ?? null,
      rerouteConfirmed: openCandidate ? openCandidate.confirmedKeys.has(personKey) : false,
      reroutedSessionId: releasedReroute?.newSessionId ?? null,
    };
  });

  // 仍在原地（未下水或已返岸）、未确认改航、也没有已放行改航的人可以改航；
  // 已在候选里确认过的人随候选走，未确认的人仍可被重新安排。
  const reroutable = members
    .filter((member) => !member.onWater
      && !member.rerouteConfirmed
      && !member.reroutedSessionId)
    .map((member) => member.personKey);

  return {
    groupId: group.id,
    className: group.className,
    activity: group.activity,
    slot: group.slot,
    homeVenueId: group.venueId,
    activeSession: session ? sessionSummary(schedule, session) : null,
    venueStatus: venue ? schedule.venueStatus(venue.id) : null,
    members,
    reroutable,
    candidates: [...schedule.candidates.values()]
      .filter((candidate) => candidate.groupId === groupId)
      .map((candidate) => candidateSummary(candidate)),
  };
}

/** 当前谁仍在水上：按场次/扇区列出未确定返岸的人。 */
export function onWaterView(schedule, { venueId } = {}) {
  const sessions = [...schedule.sessions.values()].filter(
    (session) => session.status === 'released' && !session.endedAt,
  );
  const result = [];
  for (const session of sessions) {
    if (venueId && session.venueId !== venueId) {
      continue;
    }
    const venue = schedule.venues.get(session.venueId);
    const onWater = session.personKeys.filter((key) => !isReturned(session, key));
    if (onWater.length === 0) {
      continue;
    }
    result.push({
      sessionId: session.id,
      groupId: session.groupId,
      venueId: session.venueId,
      sector: venue?.sector ?? null,
      zone: venue?.zone ?? null,
      slot: session.slot,
      heads: session.heads,
      onWaterCount: onWater.length,
      personKeys: onWater,
      coverageBoatId: session.coverageBoatId,
      closedToEntry: schedule.venueStatus(session.venueId).closed,
    });
  }
  return result;
}

/** 哪条船还在值守：处置状态、担责场次、座位占用、跨区接手依据。 */
export function dutyBoatsView(schedule) {
  return [...schedule.boats.values()].map((boat) => {
    const assignments = [];
    for (const session of schedule.sessions.values()) {
      if (session.status !== 'released' || session.endedAt) {
        continue;
      }
      const venue = schedule.venues.get(session.venueId);
      if (!venue || !boat.sectors.includes(venue.sector)) {
        continue;
      }
      assignments.push({
        sessionId: session.id,
        groupId: session.groupId,
        slot: session.slot,
        heads: session.heads,
        sector: venue.sector,
        zone: venue.zone,
        crossZone: Boolean(boat.handoffArea && boat.handoffArea !== venue.zone),
      });
    }
    const loadBySlot = new Map();
    for (const item of assignments) {
      loadBySlot.set(item.slot, (loadBySlot.get(item.slot) ?? 0) + item.heads);
    }
    const handoffs = [...schedule.handoffs.values()].filter(
      (record) => record.responder === boat.id,
    );
    return {
      responderId: boat.id,
      seats: boat.seats,
      sectors: boat.sectors,
      handoffArea: boat.handoffArea,
      releaseStatus: boat.releaseStatus,
      divertedTo: boat.divertedTo,
      available: !boat.divertedTo,
      assignments,
      loadBySlot: [...loadBySlot.entries()].map(([slot, heads]) => ({ slot, heads })),
      handoffs,
    };
  });
}

/** 哪些缺口挡住新的放行：对在册待放行场次和待放行改航候选统一评估。 */
export function releaseGapsView(schedule, { groupId } = {}) {
  const targets = [];
  for (const session of schedule.sessions.values()) {
    if (session.status !== 'pending') {
      continue;
    }
    if (groupId && session.groupId !== groupId) {
      continue;
    }
    targets.push({ kind: 'group', sessionId: session.id, groupId: session.groupId });
  }
  return targets.map((target) => {
    const session = schedule.sessions.get(target.sessionId);
    const gate = evaluatePending(schedule, session);
    return {
      ...target,
      venueId: session.venueId,
      heads: session.heads,
      canRelease: gate.ok,
      blockers: gate.blockers,
    };
  });
}

/** 后补回岸记录凭“实际人 + 场次”追溯解除依据，防止旧场次回执提前放行新场。 */
export function personTraceView(schedule, personKey) {
  const sessions = [...schedule.sessions.values()]
    // 改航放行会把人从旧场当前名册移出，但返岸回执等历史仍要可追溯。
    .filter((session) => session.personKeys.includes(personKey)
      || session.returns?.some((entry) => entry.personKey === personKey))
    .map((session) => {
      const venue = schedule.venues.get(session.venueId);
      const returnEntry = session.returns?.find((entry) => entry.personKey === personKey) ?? null;
      const returnSignal = returnEntry ? schedule.signals.get(returnEntry.signalId) : null;
      return {
        sessionId: session.id,
        groupId: session.groupId,
        venueId: session.venueId,
        sector: venue?.sector ?? null,
        slot: session.slot,
        status: session.status,
        releasedAt: session.releasedAt ?? null,
        endedAt: session.endedAt ?? null,
        onWater: session.status === 'released' && !session.endedAt && !returnEntry,
        returnBasis: returnEntry
          ? {
              signalId: returnEntry.signalId,
              at: returnEntry.at,
              source: returnSignal?.source ?? null,
            }
          : null,
      };
    });

  const reservations = [...(schedule.reservations.get(personKey)?.entries() ?? [])]
    .map(([slot, sessionId]) => ({ slot, sessionId }));
  const candidates = [...schedule.candidates.values()]
    .filter((candidate) => candidate.personKeys.includes(personKey))
    .map((candidate) => candidateSummary(candidate));

  return { personKey, sessions, reservations, candidates };
}

/** 改航候选与确认状态。 */
export function candidateView(schedule, candidateId) {
  const candidate = schedule.candidates.get(candidateId);
  if (!candidate) {
    return null;
  }
  const target = schedule.venues.get(candidate.targetVenueId);
  return {
    ...candidateSummary(candidate),
    targetVenue: target
      ? { id: target.id, sector: target.sector, zone: target.zone, ...schedule.venueStatus(target.id) }
      : null,
    unconfirmed: candidate.personKeys.filter((key) => !candidate.confirmedKeys.has(key)),
  };
}

/** 候选若现在放行会被哪些缺口挡住（使用确认当时事实重算）。 */
export function candidateGateView(schedule, candidateId) {
  const candidate = schedule.candidates.get(candidateId);
  if (!candidate || candidate.status !== 'open') {
    return null;
  }
  const keys = [...candidate.confirmedKeys];
  const probe = {
    id: 'probe:' + candidate.id,
    groupId: candidate.groupId,
    venueId: candidate.targetVenueId,
    slot: candidate.slot,
    heads: keys.length,
    personKeys: keys,
    className: candidate.className,
    activity: candidate.activity,
    brief: candidate.localBrief,
    checkedIn: new Set(keys),
    status: 'pending',
  };
  const gate = evaluatePending(schedule, probe);
  return {
    candidateId,
    confirmedCount: keys.length,
    canRelease: gate.ok && keys.length > 0,
    blockers: keys.length === 0
      ? [{ code: Codes.PARTICIPANT_NOT_CONFIRMED }]
      : gate.blockers,
  };
}

// ---------- 内部辅助 ----------

function evaluatePending(schedule, session) {
  const blockers = [];
  const venue = schedule.venues.get(session.venueId);
  if (!venue) {
    return { ok: false, blockers: [{ code: Codes.VENUE_NOT_FOUND, venueId: session.venueId }] };
  }
  const status = schedule.venueStatus(venue.id);
  if (status.closed) {
    blockers.push({ code: Codes.VENUE_CLOSED, venueId: venue.id, latestSignal: status.latestSignal });
  }
  if (venue.allowedClasses.length && !venue.allowedClasses.includes(session.className)) {
    blockers.push({
      code: Codes.CLASS_NOT_ALLOWED,
      className: session.className,
      allowedClasses: venue.allowedClasses,
    });
  }
  if (session.activity && venue.allowedActivities.length
    && !venue.allowedActivities.includes(session.activity)) {
    blockers.push({ code: Codes.ACTIVITY_NOT_ALLOWED, activity: session.activity });
  }
  if (!session.brief || !session.brief.startsWith(venue.id + ':')) {
    blockers.push({ code: Codes.BRIEF_MISSING_LOCAL, brief: session.brief ?? null });
  }
  if (session.checkedIn.size !== session.personKeys.length) {
    blockers.push({
      code: Codes.CHECKIN_INCOMPLETE,
      checkedIn: session.checkedIn.size,
      required: session.personKeys.length,
      missing: session.personKeys.filter((key) => !session.checkedIn.has(key)),
    });
  }
  const occupied = [...schedule.sessions.values()]
    .filter((other) => other.id !== session.id
      && other.venueId === venue.id
      && other.slot === session.slot
      && other.status === 'released'
      && !other.endedAt)
    .reduce((sum, other) => sum + other.heads, 0);
  if (occupied + session.heads > venue.capacity) {
    blockers.push({
      code: Codes.CAPACITY_EXCEEDED,
      capacity: venue.capacity,
      occupied,
      requested: session.heads,
    });
  }

  const demands = [...schedule.sessions.values()]
    .filter((other) => other.status === 'released' && !other.endedAt)
    .map((other) => {
      const otherVenue = schedule.venues.get(other.venueId);
      return {
        sessionId: other.id,
        groupId: other.groupId,
        venueId: otherVenue.id,
        sector: otherVenue.sector,
        zone: otherVenue.zone,
        slot: other.slot,
        heads: other.heads,
      };
    });
  demands.push({
    sessionId: session.id,
    groupId: session.groupId,
    venueId: venue.id,
    sector: venue.sector,
    zone: venue.zone,
    slot: session.slot,
    heads: session.heads,
  });
  const coverage = evaluateCoverage({
    demands,
    boats: [...schedule.boats.values()],
    handoffs: schedule.handoffs,
  });
  if (!coverage.feasible) {
    blockers.push(...coverage.blockers);
  }
  return { ok: blockers.length === 0, blockers, coverage };
}

function isReturned(session, personKey) {
  return Boolean(session.returns?.some((entry) => entry.personKey === personKey));
}

function sessionSummary(schedule, session) {
  return {
    sessionId: session.id,
    venueId: session.venueId,
    slot: session.slot,
    status: session.status,
    heads: session.heads,
    checkedIn: session.checkedIn.size,
    returnedCount: session.returns?.length ?? 0,
    endedAt: session.endedAt ?? null,
    coverageBoatId: session.coverageBoatId,
  };
}

function candidateSummary(candidate) {
  return {
    candidateId: candidate.id,
    groupId: candidate.groupId,
    sourceSessionId: candidate.sourceSessionId,
    targetVenueId: candidate.targetVenueId,
    status: candidate.status,
    localBrief: candidate.localBrief,
    personKeys: [...candidate.personKeys],
    confirmedKeys: [...candidate.confirmedKeys],
    newSessionId: candidate.newSessionId,
    takenOverBy: candidate.takenOverBy,
  };
}
