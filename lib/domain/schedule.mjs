import { Codes, DomainError } from './errors.mjs';
import { evaluateCoverage } from './coverage.mjs';
import { toMillis } from './time.mjs';

const fail = (code, message, details = {}) => {
  throw new DomainError(code, message, details);
};

const requireKey = (map, key, code, message) => {
  const value = map.get(key);
  if (!value) {
    fail(code, message);
  }
  return value;
};

/**
 * 调度聚合：把赛区开放状态、活动名册、个人名额、值守船、
 * 封航/恢复/返岸/接手信号和改航候选串成一个可信的可出发状态。
 *
 * 所有写命令先校验不变量再改状态；查询永远基于当前事实重算，
 * 不缓存“可放行”结论，因为信号可能后补。
 */
export class Schedule {
  constructor() {
    this.venues = new Map();
    this.groups = new Map();
    this.sessions = new Map();
    this.activeSessionByGroup = new Map();
    this.boats = new Map();
    /** key: personKey -> slot -> sessionId（每人每时段只保留一个活动名额） */
    this.reservations = new Map();
    /** key: boatId@zone -> handoff 记录（跨区设备接手确认） */
    this.handoffs = new Map();
    this.signals = new Map();
    this.candidates = new Map();
    this._sequence = 0;
  }

  nextId(prefix) {
    this._sequence += 1;
    return `${prefix}-${this._sequence}`;
  }

  // ---------- 主办方与领队登记 ----------

  publishVenue(input) {
    const venue = {
      id: input.id,
      zone: input.zone,
      sector: input.sector,
      capacity: input.capacity,
      backupWindow: input.backupWindow ?? null,
      allowedClasses: [...(input.allowedClasses ?? [])],
      allowedActivities: [...(input.allowedActivities ?? [])],
    };
    this.venues.set(venue.id, venue);
    return venue;
  }

  registerResponder(input) {
    const boat = {
      id: input.id,
      seats: input.seats,
      sectors: [...input.sectors],
      handoffArea: input.handoffArea ?? null,
      releaseStatus: input.releaseStatus ?? '可值守',
      onDutyFor: [...(input.onDutyFor ?? [])],
      divertedTo: null,
    };
    this.boats.set(boat.id, boat);
    return boat;
  }

  submitGroup(input) {
    const venue = requireKey(
      this.venues,
      input.venueId,
      Codes.VENUE_NOT_FOUND,
      `报名指向未发布水域：${input.venueId}`,
    );
    const personKeys = [...input.personKeys];
    if (new Set(personKeys).size !== personKeys.length) {
      fail(Codes.PERSON_DUPLICATE, '名册中存在重复人员代号', { personKeys });
    }
    const id = input.id ?? this.nextId('R');
    const group = {
      id,
      className: input.className,
      activity: input.activity ?? null,
      venueId: venue.id,
      brief: input.brief ?? null,
      slot: input.slot ?? '默认时段',
      people: personKeys.length,
      personKeys,
    };
    this.groups.set(id, group);

    const session = {
      id: this.nextId('S'),
      groupId: id,
      venueId: venue.id,
      slot: group.slot,
      heads: personKeys.length,
      personKeys: [...personKeys],
      className: group.className,
      activity: group.activity,
      brief: group.brief,
      checkedIn: new Set(),
      status: 'pending',
      releasedAt: null,
      endedAt: null,
      coverageBoatId: null,
    };
    this.sessions.set(session.id, session);
    this.activeSessionByGroup.set(id, session.id);
    return { group, session };
  }

  // ---------- 签到与名额 ----------

  checkIn({ groupId, personKeys }) {
    const group = requireKey(
      this.groups,
      groupId,
      Codes.GROUP_NOT_FOUND,
      `没有该活动组：${groupId}`,
    );
    const session = this.#activeSession(groupId);
    for (const key of personKeys) {
      if (!group.personKeys.includes(key)) {
        fail(Codes.PERSON_NOT_ON_ROSTER, `${key} 不在组 ${groupId} 的名册上`, { groupId });
      }
      session.checkedIn.add(key);
    }
    return { sessionId: session.id, checkedIn: [...session.checkedIn] };
  }

  /** 每人在同一时段只能为一个已确认场次保留名额。 */
  #assertNoConflictingReservation(session, personKeys) {
    for (const key of personKeys) {
      const perSlot = this.reservations.get(key);
      if (perSlot) {
        const held = perSlot.get(session.slot);
        if (held && held !== session.id) {
          fail(Codes.DOUBLE_BOOKED, `${key} 在该时段已为另一场次保留名额`, {
            personKey: key,
            slot: session.slot,
            heldSession: held,
          });
        }
      }
    }
  }

  #holdReservations(session) {
    for (const key of session.personKeys) {
      if (!this.reservations.has(key)) {
        this.reservations.set(key, new Map());
      }
      this.reservations.get(key).set(session.slot, session.id);
    }
  }

  #releaseReservations(session) {
    for (const key of session.personKeys) {
      const perSlot = this.reservations.get(key);
      if (perSlot && perSlot.get(session.slot) === session.id) {
        perSlot.delete(session.slot);
      }
    }
  }

  // ---------- 改航候选 ----------

  createRerouteCandidate({ groupId, targetVenueId, personKeys }) {
    const group = requireKey(
      this.groups,
      groupId,
      Codes.GROUP_NOT_FOUND,
      `没有该活动组：${groupId}`,
    );
    const target = requireKey(
      this.venues,
      targetVenueId,
      Codes.VENUE_NOT_FOUND,
      `改航目标水域未发布：${targetVenueId}`,
    );
    if (target.id === group.venueId) {
      fail(Codes.ACTIVITY_NOT_ALLOWED, '改航目标与原水域相同', { targetVenueId });
    }
    const sourceSession = this.#activeSession(groupId);
    const chosen = personKeys ? [...personKeys] : [...group.personKeys];

    for (const key of chosen) {
      if (!group.personKeys.includes(key)) {
        fail(Codes.PERSON_NOT_ON_ROSTER, `${key} 不在组 ${groupId} 的原名册上`);
      }
      // 封航只阻断进入：已下水未返岸的人不能改航，仍在原名册上。
      if (sourceSession.status === 'released' && !sourceSession.endedAt
        && !this.#isReturned(sourceSession, key)) {
        fail(Codes.PERSON_ON_WATER, `${key} 仍在水上，不能列入改航候选`, { groupId });
      }
      for (const candidate of this.candidates.values()) {
        if (candidate.groupId === groupId
          && candidate.status === 'open'
          && candidate.confirmedKeys.has(key)) {
          fail(Codes.PERSON_ALREADY_MOVING, `${key} 已确认另一份待放行改航候选`, {
            candidateId: candidate.id,
          });
        }
      }
    }

    const candidate = {
      id: this.nextId('C'),
      groupId,
      sourceSessionId: sourceSession.id,
      targetVenueId: target.id,
      personKeys: chosen,
      confirmedKeys: new Set(),
      localBrief: null,
      activity: group.activity,
      className: group.className,
      slot: group.slot,
      status: 'open',
      takenOverBy: null,
      newSessionId: null,
      createdAt: Date.now(),
    };
    this.candidates.set(candidate.id, candidate);
    return candidate;
  }

  supplementLocalBrief({ candidateId, brief }) {
    const candidate = requireKey(
      this.candidates,
      candidateId,
      Codes.CANDIDATE_NOT_FOUND,
      `没有该改航候选：${candidateId}`,
    );
    candidate.localBrief = brief;
    return candidate;
  }

  confirmReroute({ candidateId, personKeys }) {
    const candidate = requireKey(
      this.candidates,
      candidateId,
      Codes.CANDIDATE_NOT_FOUND,
      `没有该改航候选：${candidateId}`,
    );
    if (candidate.status !== 'open') {
      fail(Codes.TAKEOVER_LOCKED, '候选已放行或已取消，不能再确认', { candidateId });
    }
    for (const key of personKeys) {
      if (!candidate.personKeys.includes(key)) {
        fail(Codes.PERSON_NOT_ON_ROSTER, `${key} 不在该改航候选名册上`, { candidateId });
      }
      candidate.confirmedKeys.add(key);
    }
    return { candidateId, confirmedKeys: [...candidate.confirmedKeys] };
  }

  /** 场地恢复不能取消已被领队正式接手的报名；只有尚未放行的安排可重新协商。 */
  cancelRerouteCandidate({ candidateId, reason }) {
    const candidate = requireKey(
      this.candidates,
      candidateId,
      Codes.CANDIDATE_NOT_FOUND,
      `没有该改航候选：${candidateId}`,
    );
    if (candidate.status === 'released') {
      fail(Codes.TAKEOVER_LOCKED, '改航已放行并被领队接手，不能取消', { candidateId });
    }
    candidate.status = 'cancelled';
    candidate.cancelReason = reason ?? null;
    return candidate;
  }

  /** 改航放行使用确认当时的水域开放、响应配额，并要求重新签到。 */
  releaseReroute({ candidateId, leaderId }) {
    const candidate = requireKey(
      this.candidates,
      candidateId,
      Codes.CANDIDATE_NOT_FOUND,
      `没有该改航候选：${candidateId}`,
    );
    if (candidate.status !== 'open') {
      fail(Codes.TAKEOVER_LOCKED, '候选已放行或已取消', { candidateId });
    }
    const keys = [...candidate.confirmedKeys];
    if (keys.length === 0) {
      fail(Codes.PARTICIPANT_NOT_CONFIRMED, '还没有参加者确认改航', { candidateId });
    }

    const session = {
      id: this.nextId('S'),
      groupId: candidate.groupId,
      venueId: candidate.targetVenueId,
      slot: candidate.slot,
      heads: keys.length,
      personKeys: keys,
      className: candidate.className,
      activity: candidate.activity,
      brief: candidate.localBrief,
      // 改航确认即按确认当时事实重新签到；放行后还可用 rerouteRecheckIn 做到场复核。
      checkedIn: new Set(keys),
      status: 'pending',
      releasedAt: null,
      endedAt: null,
      coverageBoatId: null,
      fromCandidateId: candidate.id,
    };

    const gate = this.#evaluateGate(session, { requireCheckIn: true });
    if (!gate.ok) {
      fail(Codes.CHECKIN_INCOMPLETE, '改航放行条件未满足', gate.blockers);
    }

    // 同组改航：确认者先释放原场次旧名额，再由新场次持有；未确认者留在原名册。
    // 跨组占用同一时段名额仍会被 #assertNoConflictingReservation 拦截。
    const sourceSession = this.sessions.get(candidate.sourceSessionId);
    const moved = new Set(session.personKeys);
    if (sourceSession) {
      sourceSession.personKeys = sourceSession.personKeys.filter((key) => !moved.has(key));
      sourceSession.heads = sourceSession.personKeys.length;
      for (const key of moved) {
        sourceSession.checkedIn.delete(key);
        const perSlot = this.reservations.get(key);
        if (perSlot && perSlot.get(sourceSession.slot) === sourceSession.id) {
          perSlot.delete(sourceSession.slot);
        }
      }
    }
    this.#assertNoConflictingReservation(session, session.personKeys);

    this.sessions.set(session.id, session);
    this.#holdReservations(session);
    session.status = 'released';
    session.releasedAt = Date.now();
    session.coverageBoatId = gate.coverage.assignments.get(session.id);
    candidate.status = 'released';
    candidate.takenOverBy = leaderId ?? null;
    candidate.newSessionId = session.id;
    return { session, blockers: gate.blockers };
  }

  rerouteRecheckIn({ candidateId, personKeys }) {
    const candidate = requireKey(
      this.candidates,
      candidateId,
      Codes.CANDIDATE_NOT_FOUND,
      `没有该改航候选：${candidateId}`,
    );
    if (candidate.status !== 'released' || !candidate.newSessionId) {
      fail(Codes.TAKEOVER_LOCKED, '候选尚未放行，不能重新签到', { candidateId });
    }
    const session = requireKey(
      this.sessions,
      candidate.newSessionId,
      Codes.SESSION_NOT_FOUND,
      '改航场次不存在',
    );
    for (const key of personKeys) {
      if (!session.personKeys.includes(key)) {
        fail(Codes.PERSON_NOT_ON_ROSTER, `${key} 不在改航后的名册上`);
      }
      session.checkedIn.add(key);
    }
    return { sessionId: session.id, checkedIn: [...session.checkedIn] };
  }

  // ---------- 普通放行 ----------

  releaseGroup({ groupId }) {
    const session = this.#activeSession(groupId);
    const gate = this.#evaluateGate(session, { requireCheckIn: true });
    if (!gate.ok) {
      fail(Codes.CHECKIN_INCOMPLETE, `组 ${groupId} 暂不可放行`, gate.blockers);
    }
    this.#assertNoConflictingReservation(session, session.personKeys);
    this.#holdReservations(session);
    session.status = 'released';
    session.releasedAt = Date.now();
    session.coverageBoatId = gate.coverage.assignments.get(session.id);
    return { sessionId: session.id, blockers: gate.blockers };
  }

  // ---------- 信号：封航 / 恢复 / 返岸 / 跨区接手 ----------

  ingestSignal(record) {
    if (this.signals.has(record.id)) {
      fail(Codes.SIGNAL_DUPLICATE, `信号编号重复：${record.id}`, { signalId: record.id });
    }
    const stored = { ...record, effectiveMs: toMillis(record.effectiveAt) };
    this.signals.set(record.id, stored);

    switch (record.kind) {
      case '封航':
      case '恢复':
        return stored;
      case '返岸':
        return this.#applyReturn(stored);
      case '值守接手':
        return this.#applyHandoff(stored);
      default:
        fail(Codes.UNKNOWN_SIGNAL_KIND, `未知信号类型：${record.kind}`, { signalId: record.id });
    }
  }

  #applyReturn(signal) {
    const group = this.groups.get(signal.group);
    const venue = this.venues.get(signal.venue);
    if (!group || !venue) {
      return { ...signal, outcome: 'orphan', reason: '组或水域未登记' };
    }
    // 旧场次的回执不能动新场次：按“实际人 + 场次”追到当时的活动场次。
    const sessionId = this.activeSessionByGroup.get(signal.group);
    const session = sessionId ? this.sessions.get(sessionId) : null;
    if (!session || session.venueId !== signal.venue || session.status !== 'released') {
      return { ...signal, outcome: 'orphan', reason: '没有对应的已放行场次' };
    }

    const seen = [];
    const applied = [];
    const unknown = [];
    for (const key of signal.personKeys ?? []) {
      if (!session.personKeys.includes(key)) {
        unknown.push(key);
        continue;
      }
      const already = this.#isReturned(session, key);
      if (already) {
        // 重复清点不能把同一人算两次，也不能释放另一小组名额。
        seen.push(key);
        continue;
      }
      if (!session.returns) {
        session.returns = [];
      }
      session.returns.push({ personKey: key, signalId: signal.id, at: signal.effectiveMs });
      applied.push(key);
    }

    const allBack = session.personKeys.every((key) => this.#isReturned(session, key));
    if (allBack && !session.endedAt) {
      // 全部确定返岸，才解除该组对原值守船的要求。
      session.endedAt = signal.effectiveMs;
    }

    return {
      ...signal,
      outcome: 'recorded',
      sessionId: session.id,
      applied,
      duplicate: seen,
      unknown,
      sessionEnded: Boolean(session.endedAt),
    };
  }

  #applyHandoff(signal) {
    const boat = this.boats.get(signal.responder);
    const venue = this.venues.get(signal.venue);
    if (!boat || !venue) {
      return { ...signal, outcome: 'orphan', reason: '船或水域未登记' };
    }
    if (!boat.sectors.includes(venue.sector)) {
      fail(Codes.BOAT_SECTOR_MISMATCH, `${boat.id} 的服务扇区不覆盖 ${venue.sector}`, {
        responder: boat.id,
        sector: venue.sector,
      });
    }
    const key = boat.id + '@' + venue.zone;
    const record = {
      responder: boat.id,
      zone: venue.zone,
      venueId: venue.id,
      signalId: signal.id,
      at: signal.effectiveMs,
      source: signal.source ?? null,
    };
    this.handoffs.set(key, record);
    return { ...signal, outcome: 'recorded', handoffKey: key };
  }

  // ---------- 值守船临时转处置 ----------

  divertResponder({ responderId, incidentId }) {
    const boat = requireKey(
      this.boats,
      responderId,
      Codes.BOAT_NOT_FOUND,
      `没有该值守船：${responderId}`,
    );
    if (boat.divertedTo) {
      fail(Codes.RESPONDER_ALREADY_DIVERTED, `${responderId} 已转为处置任务`, {
        incident: boat.divertedTo,
      });
    }
    boat.divertedTo = incidentId ?? this.nextId('INC');
    return boat;
  }

  restoreResponder({ responderId }) {
    const boat = requireKey(
      this.boats,
      responderId,
      Codes.BOAT_NOT_FOUND,
      `没有该值守船：${responderId}`,
    );
    boat.divertedTo = null;
    return boat;
  }

  // ---------- 判定与视图 ----------

  venueStatus(venueId) {
    const venue = requireKey(
      this.venues,
      venueId,
      Codes.VENUE_NOT_FOUND,
      `没有该水域：${venueId}`,
    );
    const latest = [...this.signals.values()]
      .filter((signal) => signal.venue === venueId
        && (signal.kind === '封航' || signal.kind === '恢复'))
      .sort((a, b) => b.effectiveMs - a.effectiveMs)[0];
    const closed = latest?.kind === '封航';
    return {
      venueId,
      sector: venue.sector,
      zone: venue.zone,
      closed,
      latestSignal: latest ? { id: latest.id, kind: latest.kind, effectiveAt: latest.effectiveAt } : null,
    };
  }

  personHeadcountStatus(sessionId) {
    const session = requireKey(
      this.sessions,
      sessionId,
      Codes.SESSION_NOT_FOUND,
      `没有该场次：${sessionId}`,
    );
    const returned = session.personKeys.filter((key) => this.#isReturned(session, key));
    const onWater = session.personKeys.filter((key) => !this.#isReturned(session, key));
    return {
      sessionId,
      total: session.personKeys.length,
      returnedCount: returned.length,
      onWaterCount: onWater.length,
      returned,
      onWater,
      ended: Boolean(session.endedAt),
    };
  }

  /**
   * 可出发状态：水域开放、经验组/活动匹配、当地说明、重新签到、
   * 人数上限、个人名额、同扇区同时段值守覆盖，全部通过才 ok。
   */
  #evaluateGate(session, { requireCheckIn = false } = {}) {
    const blockers = [];
    const venue = this.venues.get(session.venueId);
    if (!venue) {
      blockers.push({ code: Codes.VENUE_NOT_FOUND, venueId: session.venueId });
      return { ok: false, blockers, coverage: null };
    }
    const status = this.venueStatus(venue.id);
    if (status.closed) {
      blockers.push({
        code: Codes.VENUE_CLOSED,
        venueId: venue.id,
        latestSignal: status.latestSignal,
      });
    }
    if (venue.allowedClasses.length
      && !venue.allowedClasses.includes(session.className)) {
      blockers.push({
        code: Codes.CLASS_NOT_ALLOWED,
        venueId: venue.id,
        className: session.className,
        allowedClasses: venue.allowedClasses,
      });
    }
    if (session.activity && venue.allowedActivities.length
      && !venue.allowedActivities.includes(session.activity)) {
      blockers.push({
        code: Codes.ACTIVITY_NOT_ALLOWED,
        venueId: venue.id,
        activity: session.activity,
      });
    }
    // 改航名册必须补上目标水域的当地说明（brief 以“水域编号:版本”登记）。
    if (!session.brief || !session.brief.startsWith(venue.id + ':')) {
      blockers.push({
        code: Codes.BRIEF_MISSING_LOCAL,
        venueId: venue.id,
        brief: session.brief ?? null,
      });
    }
    if (requireCheckIn && session.checkedIn.size !== session.personKeys.length) {
      blockers.push({
        code: Codes.CHECKIN_INCOMPLETE,
        checkedIn: session.checkedIn.size,
        required: session.personKeys.length,
        missing: session.personKeys.filter((key) => !session.checkedIn.has(key)),
      });
    }

    // 同一时段该水域人数上限：本场合计已放行且未结束的人数。
    const sameVenueSlot = [...this.sessions.values()]
      .filter((other) => other.id !== session.id
        && other.venueId === venue.id
        && other.slot === session.slot
        && other.status === 'released'
        && !other.endedAt);
    const occupied = sameVenueSlot.reduce((sum, other) => sum + other.heads, 0);
    if (occupied + session.heads > venue.capacity) {
      blockers.push({
        code: Codes.CAPACITY_EXCEEDED,
        venueId: venue.id,
        capacity: venue.capacity,
        occupied,
        requested: session.heads,
      });
    }

    // 值守需求：已放行未返岸的封航组继续计入原扇区响应人数。
    const demands = this.#coverageDemands(session);
    const coverage = evaluateCoverage({
      demands,
      boats: [...this.boats.values()],
      handoffs: this.handoffs,
    });
    if (!coverage.feasible) {
      blockers.push(...coverage.blockers);
    }

    return { ok: blockers.length === 0, blockers, coverage, venue };
  }

  #coverageDemands(extra) {
    const demands = [];
    for (const other of this.sessions.values()) {
      if (other.status !== 'released' || other.endedAt) {
        continue;
      }
      const venue = this.venues.get(other.venueId);
      if (!venue) {
        continue;
      }
      demands.push({
        sessionId: other.id,
        groupId: other.groupId,
        venueId: venue.id,
        sector: venue.sector,
        zone: venue.zone,
        slot: other.slot,
        heads: other.heads,
      });
    }
    if (extra && extra.status !== 'released') {
      const venue = this.venues.get(extra.venueId);
      if (venue) {
        demands.push({
          sessionId: extra.id,
          groupId: extra.groupId,
          venueId: venue.id,
          sector: venue.sector,
          zone: venue.zone,
          slot: extra.slot,
          heads: extra.heads,
        });
      }
    }
    return demands;
  }

  #isReturned(session, personKey) {
    return Boolean(session.returns?.some((entry) => entry.personKey === personKey));
  }

  #activeSession(groupId) {
    const sessionId = this.activeSessionByGroup.get(groupId);
    const session = sessionId ? this.sessions.get(sessionId) : null;
    if (!session) {
      fail(Codes.SESSION_NOT_FOUND, `组 ${groupId} 没有活动场次`, { groupId });
    }
    return session;
  }
}
