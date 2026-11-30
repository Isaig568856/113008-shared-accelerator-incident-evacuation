'use strict';

// 共享加速卡告警的本地响应程序：把已核实告警落到宿主 / 物理卡 / 进程，
// 办理停止、隔离、转移、恢复与释放，并给出按租户隔离的待查视图。
// 所有资料均为合成登记内容。

const { readFileSync } = require('node:fs');

const ALERT_SCOPES = new Set(['process', 'physical', 'undetermined']);
const EVENT_TYPES = new Set([
  'alert', 'observation', 'dispatch', 'admit', 'resume', 'release', 'unquarantine',
]);
const OBSERVATION_KINDS = new Set(['job', 'clean']);

function fail(message, status = 409) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

function requireString(value, name) {
  if (typeof value !== 'string' || value.length === 0) fail(`${name} 缺失或无效`, 400);
  return value;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

// 记录时间与实际发生时间分别存放；排序、比较一律取实际发生时间。
// 缺少实际发生时间返回 -Infinity，因此不能作为“本轮”证据。
function timeOf(record) {
  return record && Number.isFinite(record.at) ? record.at : Number.NEGATIVE_INFINITY;
}

function nextSeq(state) {
  state.seq += 1;
  return state.seq;
}

// 告警范围：明确的 physical 优先；process 次之；undetermined 按给出的位置推断。
function scopeOf(alert) {
  if (!alert || typeof alert !== 'object') fail('告警记录无效', 400);
  if (alert.scope !== undefined && !ALERT_SCOPES.has(alert.scope)) {
    fail(`告警 ${alert.id} 的范围无效`, 400);
  }
  // 有进程定位时按进程处理，不扩大到物理卡；只有明确 physical 的告警才隔离。
  if (alert.scope === 'physical') {
    if (!nonEmptyString(alert.card)) fail(`告警 ${alert.id} 缺少物理卡`, 400);
    return 'card';
  }
  if (nonEmptyString(alert.process)) return 'process';
  if (alert.scope === 'process') fail(`告警 ${alert.id} 缺少进程`, 400);
  if (nonEmptyString(alert.card)) return 'card';
  if (nonEmptyString(alert.host)) return 'host';
  fail(`告警 ${alert.id} 无法定位到宿主、物理卡或进程`, 400);
}

function validateAlert(alert) {
  requireString(alert.id, '告警编号');
  // 告警必须带实际发生时间，否则不能用来确定“隔离之后”的证据顺序。
  if (!Number.isFinite(alert.at)) fail(`告警 ${alert.id} 缺少有效的实际发生时间`, 400);
  scopeOf(alert);
  return alert;
}

function validateJob(job, cards, alerts, jobs) {
  requireString(job.id, '作业编号');
  requireString(job.tenant, '作业租户');
  requireString(job.process, '作业进程');
  requireString(job.card, '作业物理卡');
  if (!cards.has(job.card)) fail(`作业 ${job.id} 的物理卡 ${job.card} 未登记`, 400);
  if (jobs.some((other) => other.process === job.process)) {
    fail(`进程 ${job.process} 被多个作业共用`, 400);
  }
  // 作业所属的卡必须真有该租户；否则任何转移或定位都会错乱。
  if (!cards.get(job.card).tenants.includes(job.tenant)) {
    fail(`物理卡 ${job.card} 未登记租户 ${job.tenant}`, 400);
  }
  // 已核实的告警要能对上位置，否则说明登记资料自相矛盾。
  for (const alert of alerts) {
    if (alert.card !== undefined && alert.card !== job.card
      && alert.process === job.process) {
      fail(`告警 ${alert.id} 的物理卡与作业 ${job.id} 不一致`, 400);
    }
  }
  if (job.checkpoint !== undefined && typeof job.checkpoint !== 'string') {
    fail(`作业 ${job.id} 的检查点无效`, 400);
  }
  if (job.movable !== undefined && typeof job.movable !== 'boolean') {
    fail(`作业 ${job.id} 的迁移标记无效`, 400);
  }
  return job;
}

function validateCard(card) {
  requireString(card.id, '物理卡编号');
  requireString(card.host, '物理卡宿主');
  if (card.capacity !== undefined && (!Number.isInteger(card.capacity) || card.capacity < 0)) {
    fail(`物理卡 ${card.id} 的容量无效`, 400);
  }
  if (card.residue !== undefined && card.residue !== 'clear' && card.residue !== 'unconfirmed') {
    fail(`物理卡 ${card.id} 的残留状态无效`, 400);
  }
  if (card.tenants !== undefined && !Array.isArray(card.tenants)) {
    fail(`物理卡 ${card.id} 的租户记录无效`, 400);
  }
  return card;
}

function initialState(records) {
  if (!records || !Array.isArray(records.alerts) || !Array.isArray(records.jobs)
    || !Array.isArray(records.resources)) {
    fail('登记资料需要 alerts、jobs、resources 三个数组', 400);
  }
  const state = {
    version: 1,
    seq: 0,
    alerts: [],
    observations: [],
    actions: [],
    cards: new Map(),
    jobs: new Map(),
    dispatched: new Map(),
    released: new Map(),
  };

  for (const raw of records.resources) {
    const card = validateCard(raw);
    if (state.cards.has(card.id)) fail(`重复的物理卡编号 ${card.id}`, 400);
    state.cards.set(card.id, {
      id: card.id,
      host: card.host,
      tenants: [...new Set(card.tenants ?? [])].sort(),
      capacity: card.capacity === undefined ? null : card.capacity,
      residue: card.residue === 'unconfirmed' || card.residue === 'clear' ? card.residue : 'unknown',
      quarantined: false,
      quarantineAlert: null,
      quarantinedAt: null,
      cleanCycle: null,
      cleanCycleAt: null,
      cleanBy: null,
      unquarantinedAt: null,
      incidents: [],
    });
  }

  for (const raw of records.alerts) {
    const alert = validateAlert(structuredClone(raw));
    if (state.alerts.some(({ id }) => id === alert.id)) fail(`重复的告警编号 ${alert.id}`, 400);
    state.alerts.push({
      ...alert,
      seq: nextSeq(state),
      handled: false,
    });
  }

  for (const raw of records.jobs) {
    const job = validateJob(structuredClone(raw), state.cards, state.alerts, [...state.jobs.values()]);
    if (state.jobs.has(job.id)) fail(`重复的作业编号 ${job.id}`, 400);
    state.jobs.set(job.id, {
      id: job.id,
      tenant: job.tenant,
      process: job.process,
      card: job.card,
      checkpoint: job.checkpoint ?? null,
      movable: job.movable === true,
      stopRequested: false,
      evacuation: null,
      originCard: null,
    });
  }

  // 历史观察只登记，不计入本轮处理。实际发生时间决定其后能否作为“本轮”证据。
  for (const raw of Array.isArray(records.observations) ? records.observations : []) {
    requireString(raw?.id, '观察编号');
    if (state.observations.some(({ id }) => id === raw.id)) fail(`重复的观察编号 ${raw.id}`, 400);
    state.observations.push({ ...structuredClone(raw), seq: nextSeq(state), applied: false });
  }

  return state;
}

function encodeState(state) {
  return {
    version: state.version,
    seq: state.seq,
    alerts: state.alerts,
    observations: state.observations,
    actions: state.actions,
    cards: [...state.cards.values()],
    jobs: [...state.jobs.values()],
    dispatched: [...state.dispatched.values()],
    released: [...state.released.values()],
  };
}

function decodeState(data) {
  if (!data || typeof data !== 'object') fail('状态文件无效', 400);
  const state = {
    version: data.version ?? 1,
    seq: Number.isInteger(data.seq) ? data.seq : 0,
    alerts: data.alerts ?? [],
    observations: data.observations ?? [],
    actions: data.actions ?? [],
    cards: new Map((data.cards ?? []).map((card) => [card.id, card])),
    jobs: new Map((data.jobs ?? []).map((job) => [job.id, job])),
    dispatched: new Map((data.dispatched ?? []).map((job) => [job.id, job])),
    released: new Map((data.released ?? []).map((job) => [job.id, job])),
  };
  return state;
}

function loadStateFile(path) {
  return decodeState(JSON.parse(readFileSync(path, 'utf8')));
}

function activeJobsOnCard(state, cardId) {
  return [...state.jobs.values()].filter((job) => job.card === cardId);
}

function cardsOnHost(state, host) {
  return [...state.cards.values()].filter((card) => card.host === host);
}

function tenantOnCard(state, card, tenant) {
  if (card.tenants.includes(tenant)) return true;
  return activeJobsOnCard(state, card.id).some((job) => job.tenant === tenant);
}

function assertCanSeeCard(state, cardId, tenant) {
  const card = state.cards.get(cardId);
  if (!card) fail(`没有物理卡 ${cardId}`, 404);
  if (!tenantOnCard(state, card, tenant)) fail(`租户 ${tenant} 无权查看物理卡 ${cardId}`, 403);
  return card;
}

function pushAction(state, action) {
  const recorded = { ...action, seq: nextSeq(state) };
  state.actions.push(recorded);
  return recorded;
}

function quarantineCard(state, card, alert) {
  const first = !card.quarantined;
  if (first) {
    card.quarantined = true;
    card.quarantineAlert = alert.id;
    card.quarantinedAt = timeOf(alert);
    card.unquarantinedAt = null;
  } else {
    // 隔离期间又确认了物理范围的告警：解除条件从这次告警重新起算。
    card.quarantinedAt = Math.max(card.quarantinedAt ?? timeOf(alert), timeOf(alert));
    card.lastQuarantineAlert = alert.id;
  }
  if (!card.incidents.includes(alert.id)) card.incidents.push(alert.id);
  return first;
}

function stopJob(state, job, alert, scope) {
  const first = !job.stopRequested;
  if (first) {
    job.stopRequested = true;
    job.evacuation = {
      scope,
      requester: scope === 'process' ? job.process : job.card,
      alert: alert.id,
      card: job.card,
      stoppedAt: timeOf(alert),
    };
    return true;
  }
  // 已有进程级的停止记录时，物理卡隔离仍要如实记为卡级。
  if (scope === 'card' && job.evacuation?.scope !== 'card') {
    job.evacuation.scope = 'card';
    job.evacuation.requester = job.card;
    job.evacuation.alert = alert.id;
    job.evacuation.card = job.card;
    job.evacuation.stoppedAt = timeOf(alert);
    return true;
  }
  return false;
}

function resolveAlert(state, event) {
  if (event.alert !== undefined) {
    const alert = validateAlert(structuredClone(event.alert));
    if (state.alerts.some(({ id }) => id === alert.id)) fail(`告警 ${alert.id} 已登记`, 409);
    return { ...alert, seq: nextSeq(state), handled: false, inline: true };
  }
  const alertId = requireString(event.alertId, '告警编号');
  const alert = state.alerts.find(({ id }) => id === alertId);
  if (!alert) fail(`没有登记告警 ${alertId}`, 404);
  return alert;
}

function reduceAlert(state, event) {
  const alert = resolveAlert(state, event);
  if (alert.handled) fail(`告警 ${alert.id} 已处理`, 409);
  const scope = scopeOf(alert);
  const job = scope === 'process'
    ? [...state.jobs.values()].find((candidate) => candidate.process === alert.process)
    : undefined;
  if (scope === 'process') {
    if (job && nonEmptyString(alert.card) && job.card !== alert.card) {
      fail(`告警 ${alert.id} 的位置与作业 ${job.id} 不一致`, 400);
    }
    // 告警只给了进程时，按作业当前位置补全物理卡与宿主，便于后续按卡复核。
    if (job && !nonEmptyString(alert.card)) alert.card = job.card;
    if (job && !nonEmptyString(alert.host)) alert.host = state.cards.get(job.card)?.host ?? null;
  }
  alert.handled = true;
  alert.resolvedScope = scope;
  pushAction(state, {
    kind: 'alert_handled',
    alert: alert.id,
    scope,
    card: alert.card ?? null,
    host: alert.host ?? null,
    process: alert.process ?? null,
    at: timeOf(alert),
  });

  if (scope === 'process') {
    // 进程范围的告警只终止该进程对应的作业；进程已退出或已迁走时只登记证据，
    // 不据此扩大为物理卡隔离。
    if (job && stopJob(state, job, alert, 'process')) {
      pushAction(state, {
        kind: 'process_stop',
        alert: alert.id,
        job: job.id,
        tenant: job.tenant,
        card: job.card,
        at: timeOf(alert),
      });
    }
  } else {
    const targets = scope === 'host'
      ? cardsOnHost(state, alert.host)
      : [state.cards.get(alert.card)];
    if (targets.length === 0 || targets.some((card) => card === undefined)) {
      fail(`告警 ${alert.id} 的位置没有登记资源`, 400);
    }
    for (const card of targets) {
      const newlyQuarantined = quarantineCard(state, card, alert);
      pushAction(state, {
        kind: newlyQuarantined ? 'card_quarantine' : 'card_quarantine_extended',
        alert: alert.id,
        card: card.id,
        host: card.host,
        at: timeOf(alert),
      });
      for (const job of activeJobsOnCard(state, card.id)) {
        if (stopJob(state, job, alert, 'card')) {
          pushAction(state, {
            kind: 'job_stop',
            alert: alert.id,
            job: job.id,
            tenant: job.tenant,
            card: card.id,
            at: timeOf(alert),
          });
        }
      }
    }
  }

  if (!state.alerts.includes(alert)) state.alerts.push(alert);
  return state;
}

function observationTime(state, event) {
  const at = Number.isFinite(event.at) ? event.at : null;
  nextSeq(state); // 每条观察都占用一个序位，即使未给实际发生时间也保持顺序。
  return at;
}

function reduceJobObservation(state, event, tenant, at) {
  const job = state.jobs.get(event.jobId);
  const dispatched = state.dispatched.get(event.jobId);
  const released = state.released.get(event.jobId);
  const record = job ?? dispatched ?? released;
  if (!record) fail(`没有作业 ${event.jobId}`, 404);
  if (record.tenant !== tenant) fail(`租户 ${tenant} 无权查询作业 ${event.jobId}`, 403);

  let result;
  if (released) {
    result = {
      status: 'released',
      card: released.card,
      checkpoint: released.checkpoint ?? null,
      next: 'released',
    };
  } else if (dispatched) {
    result = {
      status: 'dispatched',
      card: dispatched.card,
      checkpoint: dispatched.checkpoint,
      next: 'resume_on_card',
    };
  } else {
    const card = state.cards.get(job.card);
    const stopped = job.stopRequested;
    const reason = !stopped ? 'none'
      : job.evacuation?.scope === 'process' ? 'process_alert' : 'card_isolation';
    result = {
      status: stopped ? 'stopped' : 'running',
      card: job.card,
      process: job.process,
      checkpoint: job.checkpoint,
      movable: job.movable,
      cardQuarantined: Boolean(card?.quarantined),
      reason,
      // 不自动重试；被停止的租户只能从这些下一步里选。
      next: !stopped ? 'running'
        : job.movable ? 'dispatch_or_release' : 'release_only',
      candidates: stopped && job.movable
        ? dispatchCandidates(state, tenant, job.id).filter((candidate) => candidate.eligible)
          .map((candidate) => candidate.card)
        : [],
    };
  }

  state.observations.push({
    id: `obs-${nextSeq(state)}`,
    kind: 'job',
    tenant,
    job: event.jobId,
    at,
    applied: true,
    result: { ...result },
  });
  return { state, result };
}

function reduceCleanObservation(state, event, tenant, at) {
  const card = state.cards.get(requireString(event.card, '清理观察的物理卡'));
  if (!card) fail(`没有物理卡 ${event.card}`, 404);
  if (!tenantOnCard(state, card, tenant)) {
    fail(`租户 ${tenant} 不是物理卡 ${card.id} 的使用者`, 403);
  }
  const cycle = requireString(event.cycle, '清理轮次');
  if (state.observations.some((observation) => observation.kind === 'clean'
    && observation.card === card.id && observation.cycle === cycle)) {
    fail(`物理卡 ${card.id} 的清理轮次 ${cycle} 已登记`, 409);
  }
  // 实际发生时间更早的清理记录不能覆盖已经登记的轮次。
  const applied = card.cleanCycleAt === null || at === null || at >= card.cleanCycleAt;
  if (applied) {
    card.cleanCycle = cycle;
    card.cleanCycleAt = at;
    card.cleanBy = tenant;
  }
  const result = {
    status: 'observed',
    card: card.id,
    cycle,
    applied,
    cardQuarantined: card.quarantined,
    next: card.quarantined ? 'await_review' : 'none',
  };
  state.observations.push({
    id: `obs-${nextSeq(state)}`,
    kind: 'clean',
    tenant,
    card: card.id,
    cycle,
    at,
    applied,
    reason: applied ? null : 'older_than_registered_clean',
    result: { ...result },
  });
  return { state, result };
}

function reduceObservation(state, event) {
  const tenant = requireString(event.actingTenant, '观察租户');
  const kind = requireString(event.kind, '观察类型');
  if (!OBSERVATION_KINDS.has(kind)) fail(`观察类型 ${kind} 无效`, 400);
  const at = observationTime(state, event);
  if (kind === 'job') {
    return reduceJobObservation(state, event, tenant, at);
  }
  return reduceCleanObservation(state, event, tenant, at);
}

function dispatchCandidates(state, tenant, jobId) {
  const job = state.jobs.get(requireString(jobId, '作业编号'));
  if (!job) fail(`没有活动作业 ${jobId}`, 404);
  if (job.tenant !== tenant) fail(`租户 ${tenant} 无权转移作业 ${jobId}`, 403);
  return [...state.cards.values()]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((card) => {
      const blockers = [];
      if (card.id === job.card) blockers.push('same_card');
      if (card.quarantined) blockers.push('quarantined');
      if (card.residue === 'unconfirmed') blockers.push('residue_unconfirmed');
      if (card.residue === 'unknown') blockers.push('residue_unknown');
      // 目标卡上的既有作业必须全部属于本租户；非本租户残留或状态不明时不能接手。
      if (activeJobsOnCard(state, card.id).some((other) => other.tenant !== tenant)) {
        blockers.push('other_tenant_jobs');
      }
      if (activeJobsOnCard(state, card.id).some((other) => other.checkpoint === job.checkpoint)) {
        blockers.push('checkpoint_present');
      }
      if (card.capacity !== null && activeJobsOnCard(state, card.id).length + 1 > card.capacity) {
        blockers.push('capacity');
      }
      if (!job.stopRequested) blockers.push('job_not_stopped');
      if (!job.movable) blockers.push('checkpoint_not_movable');
      return { card: card.id, host: card.host, eligible: blockers.length === 0, blockers };
    });
}

function reduceDispatch(state, event) {
  const tenant = requireString(event.actingTenant, '发起租户');
  const jobId = requireString(event.jobId, '作业编号');
  const toCardId = requireString(event.toCard, '目标物理卡');
  const job = state.jobs.get(jobId);
  if (!job) fail(`没有活动作业 ${jobId}`, 404);
  if (job.tenant !== tenant) fail(`租户 ${tenant} 无权转移作业 ${jobId}`, 403);
  if (!job.stopRequested) fail(`作业 ${jobId} 尚未停止，不能转移`, 409);
  if (!job.movable) fail(`作业 ${jobId} 的检查点不可迁移`, 409);
  if (!job.checkpoint) fail(`作业 ${jobId} 没有可用检查点`, 409);

  const target = state.cards.get(toCardId);
  if (!target) fail(`没有物理卡 ${toCardId}`, 404);
  if (target.id === job.card) fail('目标卡与原卡相同', 400);
  if (target.quarantined) {
    fail(`物理卡 ${target.id} 已隔离，不能接收新作业`, 409);
  }
  // 未登记残留状态按“状态不明”处理；只有明确 clear 的卡才能接收其他租户的作业。
  if (target.residue !== 'clear') {
    const reason = target.residue === 'unconfirmed' ? '未确认' : '状态不明';
    fail(`物理卡 ${target.id} 的租户残留${reason}，不能接收其他租户的作业`, 409);
  }
  // 目标卡上的既有作业必须全部属于本租户；非本租户残留或状态不明时不能接手。
  const foreign = activeJobsOnCard(state, target.id).filter((other) => other.tenant !== tenant);
  if (foreign.length > 0) {
    fail(`物理卡 ${target.id} 上仍有其他租户的作业，不能接手`, 409);
  }
  // 重调度按检查点范围：同租户同检查点已在目标卡上时不重复迁移。
  const duplicate = activeJobsOnCard(state, target.id)
    .find((other) => other.checkpoint === job.checkpoint);
  if (duplicate) fail(`目标卡 ${target.id} 已有检查点 ${job.checkpoint} 的作业`, 409);
  if (target.capacity !== null && activeJobsOnCard(state, target.id).length + 1 > target.capacity) {
    fail(`物理卡 ${target.id} 容量不足`, 409);
  }

  const fromCard = job.card;
  job.originCard = fromCard;
  job.card = target.id;
  job.evacuation = {
    ...(job.evacuation ?? {}),
    scope: job.evacuation?.scope ?? 'operator',
    requester: job.evacuation?.requester ?? tenant,
    alert: job.evacuation?.alert ?? null,
    card: fromCard,
    dispatch: { to: target.id, by: tenant, at: Number.isFinite(event.at) ? event.at : null },
  };
  state.jobs.delete(job.id);
  state.dispatched.set(job.id, job);
  if (!target.tenants.includes(tenant)) {
    target.tenants.push(tenant);
    target.tenants.sort();
  }
  pushAction(state, {
    kind: 'dispatch',
    job: job.id,
    tenant,
    from: fromCard,
    to: target.id,
    checkpoint: job.checkpoint,
    at: Number.isFinite(event.at) ? event.at : null,
  });
  return state;
}

function reduceRelease(state, event) {
  const tenant = requireString(event.actingTenant, '发起租户');
  const jobId = requireString(event.jobId, '作业编号');
  const job = state.jobs.get(jobId);
  if (!job) fail(`没有活动作业 ${jobId}`, 404);
  if (job.tenant !== tenant) fail(`租户 ${tenant} 无权释放作业 ${jobId}`, 403);
  if (!job.stopRequested) fail(`作业 ${jobId} 尚未停止，不能释放`, 409);
  const released = { ...job, releasedBy: tenant, releasedAt: Number.isFinite(event.at) ? event.at : null };
  state.jobs.delete(job.id);
  state.released.set(job.id, released);
  pushAction(state, {
    kind: 'release',
    job: job.id,
    tenant,
    card: job.card,
    checkpoint: job.checkpoint,
    at: released.releasedAt,
  });
  return state;
}

function cardAlerts(state, card) {
  return state.alerts.filter((alert) => {
    if (!alert.handled) return false;
    if (alert.card === card.id) return true;
    // 只登记了宿主、没有具体卡或进程的告警才适用于该宿主的所有卡；
    // 仅进程的告警不能当作某张卡的隔离观察。
    return !nonEmptyString(alert.card) && alert.host === card.host
      && scopeOf(alert) !== 'process';
  });
}

function latestCardAlert(state, card) {
  let latest = null;
  for (const alert of cardAlerts(state, card)) {
    if (latest === null || timeOf(alert) >= timeOf(latest)) latest = alert;
  }
  return latest;
}

function latestClean(state, cardId) {
  let latest = null;
  for (const observation of state.observations) {
    if (observation.kind !== 'clean' || observation.card !== cardId) continue;
    // 只采信本轮登记且确实生效的清理轮次；历史资料里的清理不能解锁。
    if (observation.applied !== true) continue;
    if (latest === null || timeOf(observation) >= timeOf(latest)) latest = observation;
  }
  return latest;
}

function liftBlockers(state, card) {
  if (!card.quarantined) return [];
  const blockers = [];
  const at = card.quarantinedAt;
  const alert = latestCardAlert(state, card);
  // 最新的告警必须晚于隔离起点，且只是进程范围；更早的或卡级告警都不能解锁。
  if (!alert || scopeOf(alert) !== 'process' || !(timeOf(alert) > at)) {
    blockers.push('no_new_process_alert');
  }
  const clean = latestClean(state, card.id);
  if (!clean || !(timeOf(clean) > at)) blockers.push('no_clean_since_quarantine');
  if (activeJobsOnCard(state, card.id).some((job) => !job.stopRequested)) {
    blockers.push('running_jobs_remain');
  }
  return blockers;
}

function reduceUnquarantine(state, event) {
  const card = state.cards.get(requireString(event.card, '解除隔离的物理卡'));
  if (!card) fail(`没有物理卡 ${event.card}`, 404);
  if (!card.quarantined) fail(`物理卡 ${card.id} 未被隔离`, 409);
  const blockers = liftBlockers(state, card);
  if (event.alertId !== undefined) {
    const alert = state.alerts.find(({ id }) => id === event.alertId);
    if (!alert) fail(`没有告警 ${event.alertId}`, 404);
    const latest = latestCardAlert(state, card);
    if (!latest || latest.id !== alert.id || scopeOf(alert) !== 'process') {
      fail(`告警 ${alert.id} 不是该卡最新的仅进程观察`, 409);
    }
  }
  if (blockers.length > 0) {
    fail(`物理卡 ${card.id} 暂不能解除隔离：${blockers.join(', ')}`, 409);
  }
  const alert = latestCardAlert(state, card);
  const clean = latestClean(state, card.id);
  const at = Number.isFinite(event.at) ? event.at : nextSeq(state);
  card.quarantined = false;
  card.quarantineAlert = null;
  card.unquarantinedAt = at;
  // 恢复后该卡的残留由本轮清理确认，可以重新接收作业。
  card.lastLiftAlert = alert.id;
  card.lastLiftClean = clean.cycle;
  card.residue = 'clear';
  pushAction(state, {
    kind: 'unquarantine',
    card: card.id,
    alert: alert.id,
    cycle: clean.cycle,
    by: event.actingTenant ?? null,
    at: card.unquarantinedAt,
  });
  return state;
}

// `admit` 是 `resume` 的别名：在转移目标卡上恢复作业。
function reduceResume(state, event) {
  const tenant = requireString(event.actingTenant, '发起租户');
  const jobId = requireString(event.jobId, '作业编号');
  const cardId = requireString(event.card, '目标物理卡');
  const dispatched = state.dispatched.get(jobId);
  if (!dispatched) fail(`作业 ${jobId} 不在待接管列表`, 409);
  if (dispatched.tenant !== tenant) fail(`租户 ${tenant} 无权接管作业 ${jobId}`, 403);
  const card = state.cards.get(cardId);
  if (!card) fail(`没有物理卡 ${cardId}`, 404);
  if (card.id !== dispatched.card) {
    fail(`作业 ${jobId} 的检查点已在 ${dispatched.card}，只能在原目标卡上恢复`, 409);
  }
  if (card.quarantined) fail(`物理卡 ${card.id} 已隔离，不能恢复作业`, 409);
  const blockers = admitBlockers(state, dispatched);
  if (blockers.length > 0) {
    fail(`作业 ${jobId} 暂不能恢复：${blockers.join(', ')}`, 409);
  }
  const admitted = {
    ...dispatched,
    stopRequested: false,
    admittedAt: Number.isFinite(event.at) ? event.at : null,
  };
  state.dispatched.delete(jobId);
  state.jobs.set(jobId, admitted);
  pushAction(state, {
    kind: 'admit',
    job: jobId,
    tenant,
    card: card.id,
    checkpoint: admitted.checkpoint,
    at: admitted.admittedAt,
  });
  return state;
}

// 事件按传入顺序处理；每次处理从一个完整副本开始，失败时不会留下半截状态。
function apply(state, event) {
  if (!event || typeof event !== 'object') fail('处理事件无效', 400);
  if (!EVENT_TYPES.has(event.type)) fail(`事件类型 ${event.type} 无效`, 400);
  const next = structuredClone(state);
  switch (event.type) {
    case 'alert': return reduceAlert(next, event);
    case 'observation': return reduceObservation(next, event).state;
    case 'dispatch': return reduceDispatch(next, event);
    case 'release': return reduceRelease(next, event);
    case 'unquarantine': return reduceUnquarantine(next, event);
    case 'resume':
    case 'admit': return reduceResume(next, event);
    default: fail(`事件类型 ${event.type} 无效`, 400);
  }
}

function applyBatch(state, events) {
  if (!Array.isArray(events) || events.length === 0) fail('处理事件应为非空数组', 400);
  let next = state;
  for (const event of events) next = apply(next, event);
  return next;
}

function jobNextStep(state, job, tenant) {
  const card = state.cards.get(job.card);
  const stopped = job.stopRequested;
  return {
    job: job.id,
    status: stopped ? 'stopped' : 'running',
    card: job.card,
    process: job.process,
    checkpoint: job.checkpoint,
    movable: job.movable,
    reason: !stopped ? 'none'
      : job.evacuation?.scope === 'process' ? 'process_alert' : 'card_isolation',
    cardQuarantined: Boolean(card?.quarantined),
    // 只能选择列出的下一步，程序不会自动重试。
    next: !stopped ? 'running'
      : job.movable ? 'dispatch_or_release' : 'release_only',
    candidates: stopped && job.movable
      ? dispatchCandidates(state, tenant, job.id).filter((candidate) => candidate.eligible)
        .map((candidate) => candidate.card)
      : [],
  };
}

function nextStepFor(state, tenant) {
  requireString(tenant, '租户');
  const jobs = [];
  for (const job of state.jobs.values()) {
    if (job.tenant !== tenant) continue;
    const step = jobNextStep(state, job, tenant);
    jobs.push(step);
  }
  for (const job of state.dispatched.values()) {
    if (job.tenant !== tenant) continue;
    jobs.push({
      job: job.id,
      status: 'dispatched',
      card: job.card,
      checkpoint: job.checkpoint,
      movable: job.movable,
      reason: 'evacuated',
      cardQuarantined: false,
      next: 'resume_on_card',
    });
  }
  for (const job of state.released.values()) {
    if (job.tenant !== tenant) continue;
    jobs.push({
      job: job.id,
      status: 'released',
      card: job.card,
      checkpoint: job.checkpoint,
      movable: job.movable,
      reason: 'released',
      cardQuarantined: false,
      next: 'released',
    });
  }
  jobs.sort((left, right) => left.job.localeCompare(right.job));

  const cards = [...state.cards.values()]
    .filter((card) => tenantOnCard(state, card, tenant))
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((card) => ({
      id: card.id,
      host: card.host,
      quarantined: card.quarantined,
      residue: card.residue,
      // 不暴露同卡其他租户的名单、告警或作业名；
      // 待接管的作业尚未落在卡上，不显示给该卡的其他租户。
      ownStoppedJobs: activeJobsOnCard(state, card.id)
        .filter((job) => job.tenant === tenant && job.stopRequested)
        .map((job) => job.id),
    }));
  return { tenant, jobs, cards };
}

function cardView(state, cardId, tenant) {
  const card = state.cards.get(requireString(cardId, '物理卡'));
  if (!card) fail(`没有物理卡 ${cardId}`, 404);
  if (tenant !== undefined) {
    assertCanSeeCard(state, card.id, tenant);
    return {
      id: card.id,
      host: card.host,
      quarantined: card.quarantined,
      residue: card.residue,
      jobs: activeJobsOnCard(state, card.id)
        .filter((job) => job.tenant === tenant)
        .map((job) => ({ id: job.id, status: job.stopRequested ? 'stopped' : 'running' })),
    };
  }
  return {
    id: card.id,
    host: card.host,
    quarantined: card.quarantined,
    quarantineAlert: card.quarantineAlert,
    quarantinedAt: card.quarantinedAt,
    cleanCycle: card.cleanCycle,
    cleanBy: card.cleanBy,
    unquarantinedAt: card.unquarantinedAt,
    lastLiftAlert: card.lastLiftAlert ?? null,
    residue: card.residue,
    capacity: card.capacity,
    tenants: [...card.tenants],
    incidents: [...card.incidents],
    jobs: activeJobsOnCard(state, card.id).map((job) => ({
      id: job.id,
      tenant: job.tenant,
      process: job.process,
      stopped: job.stopRequested,
      movable: job.movable,
    })),
  };
}

function pending(state) {
  const quarantinedCards = [...state.cards.values()]
    .filter((card) => card.quarantined)
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((card) => {
      const blockers = liftBlockers(state, card);
      return {
        card: card.id,
        host: card.host,
        quarantineAlert: card.quarantineAlert,
        quarantinedAt: card.quarantinedAt,
        cleanCycle: card.cleanCycle,
        latestAlert: latestCardAlert(state, card)?.id ?? null,
        blockers,
        canLift: blockers.length === 0,
      };
    });
  const stoppedJobs = [...state.jobs.values()]
    .filter((job) => job.stopRequested)
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((job) => ({
      job: job.id,
      tenant: job.tenant,
      card: job.card,
      checkpoint: job.checkpoint,
      movable: job.movable,
      alert: job.evacuation?.alert ?? null,
    }));
  const dispatchedJobs = [...state.dispatched.values()]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((job) => ({
      job: job.id,
      tenant: job.tenant,
      card: job.card,
      checkpoint: job.checkpoint,
      // 恢复前再次核对目标卡仍然合格且没有其他租户的作业。
      blockers: admitBlockers(state, job),
    }));
  return { quarantinedCards, stoppedJobs, dispatchedJobs };
}

function admitBlockers(state, job) {
  const card = state.cards.get(job.card);
  const blockers = [];
  if (!card) return ['card_missing'];
  if (card.quarantined) blockers.push('quarantined');
  if (activeJobsOnCard(state, card.id).some((other) => other.tenant !== job.tenant)) {
    blockers.push('other_tenant_jobs');
  }
  if (card.capacity !== null && activeJobsOnCard(state, card.id).length + 1 > card.capacity) {
    blockers.push('capacity');
  }
  return blockers;
}

function board(state) {
  return {
    cards: [...state.cards.values()]
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((card) => cardView(state, card.id)),
    pending: pending(state),
    alerts: state.alerts.map((alert) => ({
      id: alert.id,
      scope: alert.resolvedScope ?? scopeOf(alert),
      card: alert.card ?? null,
      host: alert.host ?? null,
      process: alert.process ?? null,
      at: alert.at ?? null,
      handled: alert.handled,
    })),
    observations: state.observations,
    actions: state.actions,
  };
}

module.exports = {
  apply,
  applyBatch,
  board,
  cardView,
  decodeState,
  encodeState,
  admitBlockers,
  initialState,
  latestCardAlert,
  liftBlockers,
  loadStateFile,
  dispatchCandidates,
  nextStepFor,
  pending,
  scopeOf,
  timeOf,
};
