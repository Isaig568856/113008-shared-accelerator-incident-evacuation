'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const cli = join(__dirname, 'responder-cli.cjs');

function cliRun(args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function parse(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('命令行完成一次处理并留下可查询状态', () => {
  const temporary = mkdtempSync(join(tmpdir(), 'responder-cli-'));
  const state = join(temporary, 'state.json');
  try {
    parse(cliRun(['init', '--state', state]));
    const missing = cliRun(['pending', '--state', join(temporary, 'missing.json')]);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /不存在/);
    parse(cliRun(['apply', '--state', state, '--event', '{"type":"alert","alertId":"expand"}']));
    const pending = parse(cliRun(['pending', '--state', state]));
    assert.deepEqual(pending.quarantinedCards.map((card) => card.card), ['g1']);

    const events = JSON.stringify([
      { type: 'alert', alert: { id: 'narrow', host: 'h1', card: 'g1', process: 'p1', scope: 'process', at: 50 } },
      { type: 'observation', actingTenant: 'alpha', kind: 'job', jobId: 'j1', at: 51 },
      { type: 'observation', actingTenant: 'alpha', kind: 'clean', card: 'g1', cycle: 'cycle-1', at: 51 },
    ]);
    const applied = parse(cliRun([
      'apply', '--state', state, '--event', events, '--tenant', 'alpha',
    ]));
    assert.deepEqual(applied.observations.map((entry) => entry.kind), ['job', 'clean']);
    assert.ok(applied.view.jobs.some((job) => job.job === 'j1'));

    // 省略 actingTenant 时沿用 --tenant。
    // 先释放 beta 的作业，解除隔离时卡上不能还有未停止的作业。
    parse(cliRun([
      'apply', '--state', state, '--tenant', 'beta',
      '--event', '{"type":"release","jobId":"j2","at":52}',
    ]));
    const moved = parse(cliRun([
      'apply', '--state', state, '--tenant', 'alpha',
      '--event', '{"type":"dispatch","jobId":"j1","toCard":"g4","at":52}',
    ]));
    assert.equal(moved.view.jobs[0].status, 'dispatched');
    const resumed = parse(cliRun([
      'apply', '--state', state, '--tenant', 'alpha',
      '--event', '{"type":"resume","jobId":"j1","card":"g4","at":53}',
    ]));
    assert.equal(resumed.view.jobs[0].status, 'running');
    assert.equal(resumed.view.jobs[0].card, 'g4');

    const lifted = parse(cliRun(['apply', '--state', state, '--event', '{"type":"unquarantine","card":"g1","at":54}']));
    assert.ok(lifted.actions.some((action) => action.kind === 'unquarantine'));
    const card = parse(cliRun(['card', '--state', state, '--card', 'g1', '--tenant', 'alpha']));
    assert.equal(card.quarantined, false);
    assert.deepEqual(card.jobs, []);

    const denied = cliRun(['card', '--state', state, '--card', 'g1', '--tenant', 'gamma']);
    assert.equal(denied.status, 2);
    assert.match(denied.stderr, /无权查看/);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
});
