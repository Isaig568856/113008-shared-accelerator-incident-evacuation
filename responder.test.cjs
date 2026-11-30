'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const {
  apply,
  applyBatch,
  board,
  cardView,
  decodeState,
  dispatchCandidates,
  encodeState,
  initialState,
  nextStepFor,
  pending,
} = require('./responder.cjs');
const { ownHistory } = require('./responder-cli.cjs');

const directory = join(__dirname, 'records');
const source = {
  alerts: JSON.parse(readFileSync(join(directory, 'alerts.json'), 'utf8')),
  jobs: JSON.parse(readFileSync(join(directory, 'jobs.json'), 'utf8')),
  resources: JSON.parse(readFileSync(join(directory, 'resources.json'), 'utf8')),
};

function fresh() {
  return initialState(structuredClone(source));
}

function jobOf(view, id) {
  return view.jobs.find((job) => job.job === id);
}

test('范围不明的告警按进程定位，只停止该进程，不扩大为物理卡隔离', () => {
  const state = apply(fresh(), { type: 'alert', alertId: 'a' });
  assert.equal(state.cards.get('g1').quarantined, false);
  assert.equal(state.jobs.get('j1').stopRequested, true);
  assert.equal(state.jobs.get('j2').stopRequested, false);
  const alpha = nextStepFor(state, 'alpha');
  assert.equal(jobOf(alpha, 'j1').status, 'stopped');
  assert.equal(jobOf(alpha, 'j1').reason, 'process_alert');
  assert.equal(jobOf(nextStepFor(state, 'beta'), 'j2').status, 'running');
});

test('物理范围的告警隔离物理卡并停止卡上全部租户的作业', () => {
  let state = apply(fresh(), { type: 'alert', alertId: 'expand' });
  const card = cardView(state, 'g1');
  assert.equal(card.quarantined, true);
  assert.equal(card.quarantineAlert, 'expand');
  assert.deepEqual(card.incidents, ['expand']);
  assert.equal(state.jobs.get('j1').stopRequested, true);
  assert.equal(state.jobs.get('j2').stopRequested, true);
  assert.equal(state.jobs.get('j3').stopRequested, false);
  // 其他仍合格的卡继续运行。
  assert.equal(nextStepFor(state, 'gamma').jobs[0].status, 'running');
  state = apply(state, { type: 'alert', alertId: 'a' });
  assert.equal(state.jobs.get('j1').evacuation.scope, 'card');
});

test('被停止的租户看到终止访问，并区分可否工作接管', () => {
  const state = apply(fresh(), { type: 'alert', alertId: 'expand' });
  const alpha = jobOf(nextStepFor(state, 'alpha'), 'j1');
  assert.equal(alpha.status, 'stopped');
  assert.equal(alpha.reason, 'card_isolation');
  assert.equal(alpha.cardQuarantined, true);
  assert.equal(alpha.next, 'dispatch_or_release');
  const beta = jobOf(nextStepFor(state, 'beta'), 'j2');
  assert.equal(beta.status, 'stopped');
  assert.equal(beta.movable, false);
  assert.equal(beta.next, 'release_only');
  assert.throws(
    () => apply(state, { type: 'dispatch', actingTenant: 'beta', jobId: 'j2', toCard: 'g4' }),
    /检查点不可迁移/,
  );
});

test('租户视图与历史不暴露同机其他租户的作业或告警', () => {
  const state = apply(fresh(), { type: 'alert', alertId: 'expand' });
  const alpha = nextStepFor(state, 'alpha');
  const text = JSON.stringify(alpha);
  for (const secret of ['j2', 'p2', 'beta']) assert.ok(!text.includes(secret), secret);
  assert.ok(!JSON.stringify(alpha.cards).includes('g2'));
  const mine = ownHistory(state, 'alpha');
  assert.ok(mine.actions.length > 0);
  assert.ok(mine.actions.every((action) => action.tenant === 'alpha'));
  assert.deepEqual(mine.observations, []);
  assert.throws(
    () => apply(state, { type: 'observation', actingTenant: 'gamma', kind: 'job', jobId: 'j1' }),
    /无权查询/,
  );
  const card = cardView(state, 'g1', 'alpha');
  assert.deepEqual(card.jobs.map((job) => job.id), ['j1']);
  assert.throws(() => cardView(state, 'g1', 'gamma'), /无权查看/);
});

test('物理卡隔离不会因进程退出而把卡重新分给新作业', () => {
  const records = structuredClone(source);
  records.resources.find((card) => card.id === 'g2').tenants.push('alpha');
  records.jobs.push({ id: 'j4', tenant: 'alpha', card: 'g2', process: 'p4', checkpoint: 'c-d', movable: true });
  let state = initialState(records);
  state = apply(state, { type: 'alert', alertId: 'expand' });
  state = apply(state, { type: 'release', actingTenant: 'beta', jobId: 'j2', at: 60 });
  state = apply(state, { type: 'dispatch', actingTenant: 'alpha', jobId: 'j1', toCard: 'g4', at: 61 });
  // 另一个宿主范围告警让 j4 也进入停止状态，用来试探已隔离的 g1。
  state = apply(state, {
    type: 'alert',
    alert: { id: 'host-wide', host: 'h1', scope: 'physical', card: 'g1', at: 41.5 },
  });
  assert.equal(state.jobs.has('j1'), false);
  assert.equal(state.cards.get('g1').quarantined, true);
  assert.equal(cardView(state, 'g1').jobs.length, 0);
  // 卡上已没有进程，但隔离未解除，仍然不能再接收新作业。
  assert.throws(
    () => apply(state, { type: 'dispatch', actingTenant: 'alpha', jobId: 'j4', toCard: 'g1', at: 62 }),
    /尚未停止|已隔离/,
  );
  assert.equal(state.jobs.get('j4').card, 'g2');
  // 其他仍合格的卡不受影响；g2 的进程告警只终止该进程，不隔离 g2。
  const outsider = apply(state, {
    type: 'alert',
    alert: { id: 'proc-g2', host: 'h1', card: 'g2', process: 'p3', scope: 'process', at: 62 },
  });
  assert.equal(outsider.cards.get('g1').quarantined, true);
  assert.equal(outsider.cards.get('g2').quarantined, false);
  assert.equal(outsider.jobs.get('j4').stopRequested, false);
  assert.equal(outsider.jobs.get('j3').stopRequested, true);
  const gamma = nextStepFor(outsider, 'gamma');
  assert.equal(jobOf(gamma, 'j3').reason, 'process_alert');
  assert.equal(jobOf(gamma, 'j3').cardQuarantined, false);
  // 隔离卡上的作业已全部退出，但仍须满足新的仅进程观察与本轮清理。
  const quarantineOnly = apply(fresh(), { type: 'alert', alertId: 'expand' });
  const cleared = apply(quarantineOnly, { type: 'release', actingTenant: 'beta', jobId: 'j2', at: 60 });
  const moved = apply(cleared, { type: 'dispatch', actingTenant: 'alpha', jobId: 'j1', toCard: 'g4', at: 61 });
  assert.equal(cardView(moved, 'g1').jobs.length, 0);
  assert.deepEqual(pending(moved).quarantinedCards[0].blockers, ['no_new_process_alert', 'no_clean_since_quarantine']);
  assert.equal(pending(moved).quarantinedCards[0].canLift, false);
  assert.throws(
    () => apply(moved, { type: 'dispatch', actingTenant: 'alpha', jobId: 'j1', toCard: 'g1' }),
    /没有活动作业/,
  );
});

test('重调度只接手残留明确且无其他租户作业的卡', () => {
  let state = apply(fresh(), { type: 'alert', alertId: 'expand' });
  assert.throws(
    () => apply(state, { type: 'dispatch', actingTenant: 'alpha', jobId: 'j1', toCard: 'g3' }),
    /残留未确认/,
  );
  // g2 的残留为默认 clear，但卡上仍有 gamma 的作业，alpha 不能接手。
  assert.throws(
    () => apply(state, { type: 'dispatch', actingTenant: 'alpha', jobId: 'j1', toCard: 'g2' }),
    /其他租户的作业/,
  );
  state = apply(state, { type: 'dispatch', actingTenant: 'alpha', jobId: 'j1', toCard: 'g4', at: 61 });
  assert.equal(state.dispatched.get('j1').card, 'g4');
  const alpha = jobOf(nextStepFor(state, 'alpha'), 'j1');
  assert.equal(alpha.status, 'dispatched');
  assert.equal(alpha.next, 'resume_on_card');
  // 原卡不再保留该作业，且原卡隔离状态与卡上其他租户无关。
  assert.deepEqual(cardView(state, 'g1').jobs.map((job) => job.id), ['j2']);
});

test('解除隔离需要本轮新的仅进程观察与清理，缺一不可', () => {
  let state = apply(fresh(), { type: 'alert', alertId: 'expand' });
  assert.throws(() => apply(state, { type: 'unquarantine', card: 'g1' }), /暂不能解除隔离/);
  state = apply(state, { type: 'observation', actingTenant: 'alpha', kind: 'clean', card: 'g1', cycle: 'cycle-1', at: 50 });
  assert.deepEqual(pending(state).quarantinedCards[0].blockers, ['no_new_process_alert']);
  // 被隔离前登记的 clean-old 不能作为本轮清理。
  assert.throws(
    () => apply(state, { type: 'unquarantine', card: 'g1' }),
    /no_new_process_alert/,
  );
  state = apply(state, {
    type: 'alert',
    alert: { id: 'narrow', host: 'h1', card: 'g1', process: 'p1', scope: 'process', at: 51 },
  });
  assert.deepEqual(pending(state).quarantinedCards[0].blockers, []);
  state = apply(state, { type: 'unquarantine', card: 'g1', alertId: 'narrow', at: 52 });
  assert.equal(state.cards.get('g1').quarantined, false);
  assert.equal(state.cards.get('g1').lastLiftAlert, 'narrow');
  assert.equal(state.cards.get('g1').lastLiftClean, 'cycle-1');
});

test('同一处理中可同时报新的作业观察与清理观察', () => {
  let state = apply(fresh(), { type: 'alert', alertId: 'expand' });
  state = applyBatch(state, [
    { type: 'alert', alert: { id: 'narrow', host: 'h1', card: 'g1', process: 'p1', scope: 'process', at: 50 } },
    { type: 'observation', actingTenant: 'alpha', kind: 'job', jobId: 'j1', at: 51 },
    { type: 'observation', actingTenant: 'alpha', kind: 'clean', card: 'g1', cycle: 'cycle-1', at: 51 },
  ]);
  const observed = state.observations.filter((entry) => entry.applied);
  assert.deepEqual(observed.map((entry) => entry.kind), ['job', 'clean']);
  assert.equal(observed[0].result.next, 'dispatch_or_release');
  assert.deepEqual(pending(state).quarantinedCards[0].blockers, []);
  assert.doesNotThrow(() => apply(state, { type: 'unquarantine', card: 'g1', at: 52 }));
});

test('清理观察按实际发生时间判定，迟到的旧轮次不会覆盖新轮次', () => {
  let state = apply(fresh(), { type: 'alert', alertId: 'expand' });
  state = apply(state, { type: 'observation', actingTenant: 'alpha', kind: 'clean', card: 'g1', cycle: 'cycle-2', at: 55 });
  state = apply(state, { type: 'observation', actingTenant: 'alpha', kind: 'clean', card: 'g1', cycle: 'cycle-1', at: 52 });
  assert.equal(state.cards.get('g1').cleanCycle, 'cycle-2');
  assert.equal(state.cards.get('g1').cleanCycleAt, 55);
  const late = state.observations.find((entry) => entry.cycle === 'cycle-1');
  assert.equal(late.applied, false);
  assert.equal(late.result.applied, false);
  assert.equal(late.reason, 'older_than_registered_clean');
  assert.throws(
    () => apply(state, { type: 'observation', actingTenant: 'alpha', kind: 'clean', card: 'g1', cycle: 'cycle-1' }),
    /已登记/,
  );
  // 未给实际发生时间的清理按最新登记处理。
  state = apply(state, { type: 'observation', actingTenant: 'alpha', kind: 'clean', card: 'g1', cycle: 'cycle-3' });
  assert.equal(state.cards.get('g1').cleanCycle, 'cycle-3');
  assert.equal(state.cards.get('g1').cleanCycleAt, null);
});

test('有作业仍在卡上或未清理时不能解除隔离', () => {
  let state = apply(fresh(), { type: 'alert', alertId: 'expand' });
  state = apply(state, { type: 'alert', alert: { id: 'narrow', host: 'h1', card: 'g1', process: 'p1', scope: 'process', at: 50 } });
  assert.deepEqual(pending(state).quarantinedCards[0].blockers, ['no_clean_since_quarantine']);
  assert.throws(
    () => apply(state, { type: 'unquarantine', card: 'g1' }),
    /no_clean_since_quarantine/,
  );
  assert.equal(state.cards.get('g1').quarantined, true);
});

test('处理事件原子生效，失败不会留下半截状态', () => {
  const state = apply(fresh(), { type: 'alert', alertId: 'expand' });
  const before = JSON.stringify(encodeState(state));
  assert.throws(
    () => apply(state, { type: 'dispatch', actingTenant: 'alpha', jobId: 'j1', toCard: 'g3' }),
    /残留未确认/,
  );
  assert.equal(JSON.stringify(encodeState(state)), before);
  assert.equal(state.jobs.get('j1').card, 'g1');
});

test('已处理告警不能重复处理，登记时缺少位置或重复编号会拒绝', () => {
  const state = apply(fresh(), { type: 'alert', alertId: 'expand' });
  assert.throws(() => apply(state, { type: 'alert', alertId: 'expand' }), /已处理/);
  assert.throws(() => apply(state, {
    type: 'alert',
    alert: { id: 'expand', host: 'h1', card: 'g1', scope: 'physical', at: 45 },
  }), /已登记/);
  assert.throws(() => apply(state, {
    type: 'alert',
    alert: { id: 'nowhere', scope: 'undetermined', at: 45 },
  }), /无法定位/);
});

test('租户只能使用自己的下一步，不能以其他租户身份操作', () => {
  const state = apply(fresh(), { type: 'alert', alertId: 'expand' });
  assert.throws(
    () => apply(state, { type: 'dispatch', actingTenant: 'gamma', jobId: 'j1', toCard: 'g4' }),
    /无权转移/,
  );
  assert.throws(
    () => apply(state, { type: 'release', actingTenant: 'gamma', jobId: 'j1' }),
    /无权转移|无权/,
  );
  assert.throws(
    () => apply(state, { type: 'observation', actingTenant: 'gamma', kind: 'clean', card: 'g1', cycle: 'x' }),
    /不是物理卡/,
  );
  // 停止状态按租户分别可见。
  const alpha = nextStepFor(state, 'alpha');
  assert.equal(state.jobs.get('j2').stopRequested, true);
  assert.ok(!JSON.stringify(alpha).includes('j2'));
});

test('候选位置按残留、其他租户与检查点筛选，只列出可安全接手的卡', () => {
  let state = apply(fresh(), { type: 'alert', alertId: 'expand' });
  const alpha = jobOf(nextStepFor(state, 'alpha'), 'j1');
  assert.deepEqual(alpha.candidates, ['g4']);
  const all = dispatchCandidates(state, 'alpha', 'j1');
  assert.deepEqual(all.map((candidate) => candidate.card), ['g1', 'g2', 'g3', 'g4']);
  assert.deepEqual(all.find((candidate) => candidate.card === 'g1').blockers,
    ['same_card', 'quarantined', 'residue_unknown', 'other_tenant_jobs', 'checkpoint_present']);
  assert.deepEqual(all.find((candidate) => candidate.card === 'g2').blockers,
    ['residue_unknown', 'other_tenant_jobs']);
  assert.deepEqual(all.find((candidate) => candidate.card === 'g3').blockers, ['residue_unconfirmed']);
  assert.deepEqual(all.find((candidate) => candidate.card === 'g4').blockers, []);
  state = apply(state, { type: 'dispatch', actingTenant: 'alpha', jobId: 'j1', toCard: 'g4', at: 61 });
  const moved = jobOf(nextStepFor(state, 'alpha'), 'j1');
  assert.equal(moved.status, 'dispatched');
  assert.equal(moved.candidates, undefined);
  assert.deepEqual(pending(state).dispatchedJobs[0].blockers, []);
});

test('转移后的作业要在目标卡上恢复，恢复前重新核对目标卡', () => {
  let state = apply(fresh(), { type: 'alert', alertId: 'expand' });
  state = apply(state, { type: 'dispatch', actingTenant: 'alpha', jobId: 'j1', toCard: 'g4', at: 61 });
  assert.throws(
    () => apply(state, { type: 'admit', actingTenant: 'beta', jobId: 'j1', card: 'g4' }),
    /无权接管/,
  );
  assert.throws(
    () => apply(state, { type: 'admit', actingTenant: 'alpha', jobId: 'j1', card: 'g3' }),
    /原目标卡/,
  );
  const admitted = apply(state, { type: 'admit', actingTenant: 'alpha', jobId: 'j1', card: 'g4', at: 62 });
  assert.equal(admitted.jobs.get('j1').card, 'g4');
  assert.equal(admitted.jobs.get('j1').stopRequested, false);
  assert.equal(jobOf(nextStepFor(admitted, 'alpha'), 'j1').status, 'running');
  // 目标卡在恢复前被隔离时不能恢复。
  const blocked = apply(state, {
    type: 'alert', alert: { id: 'g4-bad', host: 'h4', card: 'g4', scope: 'physical', at: 62 },
  });
  assert.deepEqual(pending(blocked).dispatchedJobs[0].blockers, ['quarantined']);
  assert.throws(
    () => apply(blocked, { type: 'admit', actingTenant: 'alpha', jobId: 'j1', card: 'g4' }),
    /已隔离/,
  );
});

test('宿主告警落到该宿主全部卡，仅有宿主无卡或进程时不能直接隔离单卡', () => {
  const hostOnly = apply(fresh(), {
    type: 'alert', alert: { id: 'h1-wide', host: 'h1', scope: 'undetermined', at: 70 },
  });
  assert.equal(hostOnly.cards.get('g1').quarantined, true);
  assert.equal(hostOnly.cards.get('g2').quarantined, true);
  assert.equal(hostOnly.cards.get('g3').quarantined, false);
  assert.equal(hostOnly.jobs.get('j1').stopRequested, true);
  assert.equal(hostOnly.jobs.get('j3').stopRequested, true);
  assert.throws(() => apply(hostOnly, {
    type: 'alert', alert: { id: 'ghost', host: 'h9', scope: 'undetermined', at: 71 },
  }), /没有登记资源/);
});

test('恢复时的重申仅限该卡最新的仅进程观察，更旧的观察不能解锁', () => {
  let state = apply(fresh(), { type: 'alert', alertId: 'a' });
  state = apply(state, { type: 'alert', alertId: 'expand' });
  assert.throws(
    () => apply(state, { type: 'unquarantine', card: 'g1', alertId: 'a' }),
    /不是该卡最新的仅进程观察/,
  );
  assert.throws(
    () => apply(state, { type: 'unquarantine', card: 'g1', alertId: 'expand' }),
    /不是该卡最新的仅进程观察/,
  );
});

test('隔离期间出现新的物理告警会重置解除条件', () => {
  let state = apply(fresh(), { type: 'alert', alertId: 'expand' });
  state = apply(state, {
    type: 'alert', alert: { id: 'narrow', host: 'h1', card: 'g1', process: 'p1', scope: 'process', at: 50 },
  });
  state = apply(state, { type: 'observation', actingTenant: 'alpha', kind: 'clean', card: 'g1', cycle: 'cycle-1', at: 51 });
  assert.deepEqual(pending(state).quarantinedCards[0].blockers, []);
  state = apply(state, {
    type: 'alert', alert: { id: 'again', host: 'h1', card: 'g1', process: 'p1', scope: 'physical', at: 52 },
  });
  assert.deepEqual(pending(state).quarantinedCards[0].blockers,
    ['no_new_process_alert', 'no_clean_since_quarantine']);
  assert.equal(state.cards.get('g1').quarantineAlert, 'expand');
  assert.deepEqual(state.cards.get('g1').incidents, ['expand', 'again']);
});

test('租户只看到自己的作业与卡，资源留待无关联业务', () => {
  let state = apply(fresh(), { type: 'alert', alertId: 'expand' });
  // beta 的作业不可迁移，只能释放，释放后卡上只剩 alpha 的停止作业。
  state = apply(state, { type: 'release', actingTenant: 'beta', jobId: 'j2', at: 60 });
  const beta = nextStepFor(state, 'beta');
  assert.deepEqual(beta.jobs.map((job) => [job.job, job.status]), [['j2', 'released']]);
  const text = JSON.stringify(beta);
  for (const secret of ['j1', 'p1', 'alpha']) assert.ok(!text.includes(secret), secret);
  // beta 只看到自己曾经用过的 g1，看不到 alpha 已迁往的 g4 或 gamma 的 g2。
  assert.deepEqual(beta.cards.map((card) => card.id), ['g1']);
  assert.ok(!text.includes('g4') && !text.includes('g2'));
  // gamma 的卡与作业完全不受 h1 事件影响。
  const gamma = nextStepFor(state, 'gamma');
  assert.deepEqual(gamma.jobs.map((job) => job.status), ['running']);
  assert.deepEqual(gamma.cards.map((card) => card.id), ['g2']);
  assert.ok(!JSON.stringify(gamma).includes('g1'));
});

test('状态可持久化并还原', () => {
  let state = apply(fresh(), { type: 'alert', alertId: 'expand' });
  state = apply(state, { type: 'dispatch', actingTenant: 'alpha', jobId: 'j1', toCard: 'g4', at: 61 });
  const restored = decodeState(JSON.parse(JSON.stringify(encodeState(state))));
  assert.deepEqual(board(restored), board(state));
});

test('待查视图汇总隔离卡、已停止作业与转移结果', () => {
  let state = apply(fresh(), { type: 'alert', alertId: 'expand' });
  state = apply(state, { type: 'dispatch', actingTenant: 'alpha', jobId: 'j1', toCard: 'g4', at: 61 });
  const view = pending(state);
  assert.deepEqual(view.quarantinedCards.map((card) => card.card), ['g1']);
  assert.deepEqual(view.stoppedJobs.map((job) => job.job), ['j2']);
  assert.deepEqual(view.dispatchedJobs.map((job) => job.job), ['j1']);
  assert.ok(board(state).actions.some((action) => action.kind === 'dispatch'));
});
