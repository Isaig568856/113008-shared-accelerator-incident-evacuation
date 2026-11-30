'use strict';

// 本地响应程序命令行。读取合成登记资料，可选地把处理状态存入 --state 文件。
// 用法见 README.md。

const { existsSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { parseArgs } = require('node:util');
const {
  applyBatch,
  board,
  cardView,
  encodeState,
  initialState,
  loadStateFile,
  nextStepFor,
  pending,
} = require('./responder.cjs');

function loadRecords(directory) {
  return {
    alerts: JSON.parse(readFileSync(join(directory, 'alerts.json'), 'utf8')),
    jobs: JSON.parse(readFileSync(join(directory, 'jobs.json'), 'utf8')),
    resources: JSON.parse(readFileSync(join(directory, 'resources.json'), 'utf8')),
  };
}

function loadState(options) {
  if (!options.state) return initialState(loadRecords(options.directory));
  if (!existsSync(options.state)) {
    throw new Error(`状态文件 ${options.state} 不存在；先运行 init --state <文件>`);
  }
  return loadStateFile(options.state);
}

function saveState(options, state) {
  if (!options.state) throw new Error('写入处理结果需要 --state <文件>');
  // 先写临时文件再改名，避免中途失败留下损坏的状态文件。
  const temporary = `${options.state}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(encodeState(state), null, 2)}\n`);
  renameSync(temporary, options.state);
}

function parseEvents(values) {
  const raw = values.event ?? values.events;
  const text = raw !== undefined
    ? raw
    : values['event-file'] !== undefined
      ? readFileSync(values['event-file'], 'utf8')
      : values['events-file'] !== undefined
        ? readFileSync(values['events-file'], 'utf8')
        : undefined;
  if (text === undefined) throw new Error('需要 --event、--events 或对应文件');
  const parsed = JSON.parse(text);
  const events = Array.isArray(parsed) ? parsed : [parsed];
  // --tenant 是当前办理租户的上下文；事件里没写 actingTenant 时沿用它。
  return events.map((event) => (event && typeof event === 'object'
    && event.actingTenant === undefined && values.tenant !== undefined
    ? { ...event, actingTenant: values.tenant }
    : event));
}

function ownHistory(state, tenant) {
  return {
    observations: state.observations.filter((observation) => observation.tenant === tenant),
    actions: state.actions.filter((action) => action.tenant === tenant),
  };
}

function run(command, values) {
  if (command === 'init') {
    const state = initialState(loadRecords(values.directory));
    saveState(values, state);
    return board(state);
  }
  const state = loadState(values);
  switch (command) {
    case 'view': {
      if (values.tenant === undefined) return board(state);
      // 租户视图按租户过滤：只保留本租户的作业、可见的卡与自己的观察历史。
      const own = nextStepFor(state, values.tenant);
      const cardIds = new Set(own.cards.map((card) => card.id));
      for (const job of own.jobs) cardIds.add(job.card);
      return {
        tenant: values.tenant,
        jobs: own.jobs,
        cards: [...cardIds].sort().map((cardId) => cardView(state, cardId, values.tenant)),
        observations: state.observations
          .filter((observation) => observation.tenant === values.tenant),
      };
    }
    case 'card':
      return cardView(state, values.card, values.tenant);
    case 'pending':
      return pending(state);
    case 'next':
      return nextStepFor(state, values.tenant);
    case 'history':
      return ownHistory(state, values.tenant);
    case 'apply': {
      const next = applyBatch(state, parseEvents(values));
      saveState(values, next);
      const result = {
        tenant: values.tenant,
        // 同一处理中新增的观察与动作，便于值班组核对“报了一次新观察”。
        observations: next.observations.filter((entry) => !state.observations
          .some((before) => before.id === entry.id)),
        actions: next.actions.filter((action) => !state.actions
          .some((before) => before.seq === action.seq)),
      };
      return values.tenant === undefined ? result : { ...result, view: nextStepFor(next, values.tenant) };
    }
    default:
      throw new Error(`未知命令 ${command}`);
  }
}

if (require.main === module) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        directory: { type: 'string', default: join(__dirname, 'records') },
        state: { type: 'string' },
        tenant: { type: 'string' },
        card: { type: 'string' },
        event: { type: 'string' },
        events: { type: 'string' },
        'event-file': { type: 'string' },
        'events-file': { type: 'string' },
      },
    });
    const [command] = positionals;
    if (!command) throw new Error('需要命令：init、view、card、pending、next、history、apply');
    console.log(JSON.stringify(run(command, values), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.status && error.status < 500 ? 2 : 1;
  }
}

module.exports = { loadRecords, loadState, ownHistory, parseEvents, run, saveState };
