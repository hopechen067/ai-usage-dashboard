# Codex 周报 v1

在本地看板点击「导出上周周报」，或访问回环服务的 `GET /api/reports/weekly`，下载 `codex-weekly-YYYY-MM-DD.json`。文件名使用统计周的起始日。区间从北京时间上周一 00:00 开始，至本周一 00:00 结束，包含起点。看板的日期、平台和时区筛选不参与导出。

周报只扫描本机 Codex 目录的 `sessions` 和 `archived_sessions` 中留存的 JSONL。设置了 `CODEX_HOME` 时使用该目录，否则使用用户目录下的 `.codex`。每次导出按需从日志按文件顺序建立会话内基线。活动日志与归档副本中的相同记录只计一次。

## JSON 字段

| 字段 | 取值与含义 |
| --- | --- |
| `schemaVersion` | 固定为数字 `1` |
| `platform` | 固定为 `codex` |
| `methodology` | 固定为 `codex-rollout-v1` |
| `period` | `timeZone` 固定为 `Asia/Shanghai`。 `startDate` 和 `endDate` 为北京时间日期，`startInclusive` 和 `endExclusive` 为带 `+08:00` 偏移的 ISO 时间 |
| `plan` | `id` 为受控的套餐标识。计入量均有一致的历史套餐证据时，`reason` 为 `null`。其余情况下 `id` 为 `unknown`，`reason` 为 `noUsage`、`missingEvidence` 或 `inconsistentEvidence` |
| `totals` | 已计入的全周 Token 总量及其分项 |
| `byModelAndSpeed` | 每项含 `model`、`speedTier` 和与 `totals` 同结构的 `tokens` |
| `quotaSnapshots` | 每个已知额度池、套餐和窗口的周内最新有效观察 |
| `coverage` | 本机日志范围、计入方式和读取情况 |

模型使用代码中受控的 OpenAI 模型标识。历史 `service_tier` 中，`default` 和 `standard` 归为 `standard`，`priority` 和 `fast` 归为 `fast`，`ultra_fast` 和 `ultrafast` 归为 `ultrafast`，`flex` 和 `batch` 归为 `batch`。相应会话开始至事件位置缺乏证据，或日志值无法识别时，模型、速度或套餐使用 `unknown`。例如历史 `self_serve_business_prolite` 归为 `business_premium`。累计差值跨越上下文变化时，变化的维度标为 `unknown`。

### Token

每个 Token 对象含 `totalTokens`、`inputTokens`、`cachedInputTokens`、`outputTokens`、`reasoningOutputTokens`。总量取日志的 `total_tokens` 或可归周的累计总量差。缓存属于输入，推理属于输出，两个子项各自单列。日志明确标记输出未含推理时，只有原始输入、输出与推理三项之和等于总量，才将推理并入输出一次。实测零值填 `0`。某项缺失、数值矛盾或缺少部分计入事件的证据时，该范围内的对应分项填 `null`。

- 可确认的 `last_token_usage` 按事件时间计入。单次和累计同时出现时，用连续累计变化核对增量。累计未变且携带正的上次用量属于重发，仍可提供最新配额观察。
- 只有累计观测连续且两端均在周内时，才按累计差值计入。先前已经计入的单次量会从后续可对账的累计变化中扣除。两个字段同时出现且连贯的累计增量大于单次量时，周内区间使用累计差值。跨周区间只计可辨认的单次量，剩余变化记为 `crossWeek`。
- 缺少累计基线、计数回退、读到破损行、累计与单次矛盾或时间失序时，无法证明归属的用量记入覆盖原因。导入外部会话的估算 Token 有独立的覆盖原因。现有看板使用的 SQLite 累计、估算拆分和实时接口数据均在周报范围之外。

### 配额观察

每项含 `pool`、`plan`、`window`、`observedAt`、`resetsAt` 和 `usedPercent`。额度池由受控的 `limit_id` 标识，旧日志省略 ID 时使用 `codex`。未知额度池只计入覆盖次数。配额与模型明细相互独立。

`window.minutes` 为日志记录的窗口分钟数，缺失时填 `null`。已知时长按实际分钟数分组，缺少时长时按 `window.slot` 的 `primary` 或 `secondary` 区分。 `window.policy` 为日志明示的 `fixed`、`rolling` 或 `unknown`。 `observedAt` 和 `resetsAt` 使用 UTC ISO 时间，重置时间缺失时填 `null`。重置前后各是一次观察。本周最新有效观察的 `usedPercent` 保留原值。

### 覆盖

| 字段 | 含义 |
| --- | --- |
| `scope` | 固定为 `local_codex_jsonl` |
| `status` | `observed` 表示有可用用量或配额观察。 `partial` 表示存在无法归周的用量，或有可用观察且遇到读取异常。 `empty` 表示未发现可用观察且没有读取异常。 `unavailable` 表示遇到读取异常且没有可用观察 |
| `events` | `lastUsage` 为采用实测单次用量的事件数，`cumulativeDelta` 为采用累计差值的事件数，`unattributed` 为全部或部分无法归周的事件数。跨周事件有可计单次量和无法归周的差额时，会同时计入 `lastUsage` 和 `unattributed` |
| `reasons` | 无法归周的原因和次数。 `missingBaseline` 缺少连续基线，`crossWeek` 为累计变化跨越周界，`counterReset` 为计数回退，`readGap` 为基线被读取断点切断，`missingTotal` 为没有有效总量，`invalidTimestamp` 为没有有效时间，`outOfOrder` 为用量观测时间倒序，`counterMismatch` 为单次与累计量无法对账，`estimatedUsage` 为已标记的外部会话估算量 |
| `read` | `filesRead` 为读完的去重日志数，`duplicateFiles` 为识别出的完整副本数，`malformedLines` 为无法解析的 JSONL 行数，`fileErrors` 和 `directoryErrors` 分别为文件和目录读取异常次数。坏行缺少可靠时间，按扫描范围记录 |
| `unknownQuotaPools` | 未识别为已知额度池的周内观察事件数 |

空周也会下载有效 JSON，Token 值为 `null`，明细为空数组。导出字段按白名单创建，只包含统计区间、汇总、配额及覆盖信息。会话标识、提示词、标题、路径、账号和凭据均留在原始日志。

## 合成示例与测试

[示例 JSON](./codex-weekly-2026-11-23.json) 由 `test/fixtures/weekly-report.mjs` 的合成日志和固定时钟生成。样例记录周总量 111，分为标准档 80、快档 20、未知模型与速度档 11。后者缺少缓存和推理分项，因此周级对应值为 `null`。覆盖记录含 3 次单次观测、1 次累计差值、1 次跨周缺口和 1 份归档副本。三个配额观察的已用比例原值为 3.25%、62.5% 和 18.5%。

```sh
node --test
```

日志重发行为和历史套餐值可查阅 Codex 上游的 [TokenCount 记录说明](https://github.com/openai/codex/issues/14489) 和 [套餐枚举](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/account.rs)。导入日志中的估算量使用 [Codex 外部会话迁移标记](https://github.com/openai/codex/blob/main/codex-rs/external-agent-migration/src/sessions/export.rs) 识别。
