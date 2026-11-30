# 共享加速卡告警后的租户隔离和重新调度

本地资料供登记核对使用。姓名、机构、设备、工作负载与证据引用均为合成代号。每份 JSON 为对象数组，`id` 在对应文件内唯一。时间用相对分钟表示。资格到期分钟不计入有效时段，记录时间和实际发生时间按各自字段读取。

- `alerts.json` 存放设备、进程与告警证据边界。
- `jobs.json` 存放租户、物理卡和可迁移检查点。
- `resources.json` 存放替代容量和卡的租户残留观察。

使用 Node.js 22.23.4，无需安装第三方依赖。在项目目录运行：

```sh
npm test
npm run inventory
```

登记索引列出每份资料的原编号。通过 `npm run inventory -- --source <来源名>` 只查看指定资料，可用 `--directory` 指定另一份相同格式的资料目录。

## 本地响应程序

`responder.cjs` 把收到的告警定位到宿主、物理卡或进程，办理停止、隔离、转移、恢复与释放，并给出按租户隔离的待查视图。`responder-cli.cjs` 是本地命令行入口（`npm run respond -- <命令>`）。处理状态写入 `--state` 指定的 JSON 文件，每条事件原子生效，失败不会留下半截状态。

事件类型：

- `alert`：处理一条已核实的告警。用 `alertId` 引用登记资料中的告警，或在 `alert` 字段直接给出新告警（合成证据）。
- `observation`：在同一个处理中补报一次观察，`kind` 为 `job`（`jobId`）或 `clean`（`card`、`cycle`）。
- `dispatch`：把已停止、检查点可迁移的作业转到另一张合格的卡。
- `resume`（别名 `admit`）：在转移目标卡上恢复作业；恢复前重新核对目标卡。
- `release`：释放已停止的作业，留出资源。
- `unquarantine`：按本轮证据解除物理卡隔离。

范围规则：

- 仅进程的告警只终止该进程对应的作业，不隔离物理卡；`scope: undetermined` 按给出的进程、物理卡或宿主定位。
- 物理卡告警隔离该卡并停止卡上全部租户的作业；只有宿主、没有卡或进程的告警作用于该宿主全部卡。
- 一张卡一旦隔离，即使卡上进程全部退出或迁走，也不会被重新分配给新作业，直到正式解除。
- 转移只选择残留明确为 `clear`、没有其他租户作业、且容量足够的卡；未登记残留按状态不明处理。候选位置按租户与检查点筛选，已在目标卡上的同一检查点不重复迁移。
- 解除隔离必须同时满足：隔离之后出现了该卡最新的仅进程告警、隔离之后有本轮的清理轮次、卡上没有仍在运行的作业。更早的清理或更旧的告警不能解锁。

租户隔离：租户只能看到自己的作业、与自己相关的卡和自己的观察历史；被停止的租户可以查询 `next` 中的下一步（`dispatch_or_release`、`release_only`、`resume_on_card` 等），不能看到同机其他租户的告警或作业名。程序不会自动重试被停止的作业。

```sh
npm run respond -- init --state /tmp/incident.json
npm run respond -- apply --state /tmp/incident.json \
  --event '{"type":"alert","alertId":"a"}' --tenant alpha
npm run respond -- apply --state /tmp/incident.json \
  --event '{"type":"alert","alertId":"expand"}'
npm run respond -- pending --state /tmp/incident.json
npm run respond -- apply --state /tmp/incident.json --event-file events.json --tenant alpha
npm run respond -- view --state /tmp/incident.json --tenant alpha
npm run respond -- next --state /tmp/incident.json --tenant alpha
npm run respond -- history --state /tmp/incident.json --tenant alpha
```

`apply` 的 `--event` 可传单个事件或事件数组；`--events`/`--event-file`/`--events-file` 用法相同。带 `--tenant` 时，事件里省略 `actingTenant` 会沿用该租户。`view` 不带 `--tenant` 时列出值班组需要的全部卡、待查视图与动作记录。`card --card <卡> --tenant <租户>` 只返回该租户可见的部分。`--directory` 可指向另一份相同格式的合成资料目录。退出码 `2` 表示请求被规则拒绝（权限、残留、容量、解除条件等），`1` 表示资料读取或格式错误。

## 测试

`npm test` 运行登记索引、响应程序与命令行测试，使用 `records/` 中的合成资料。
