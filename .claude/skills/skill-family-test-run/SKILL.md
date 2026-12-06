---
name: skill-family-test-run
description: 按已接受的测试方案与明确授权组织真实测试执行、增量复用与结果核收，隔离环境未执行与产品失败，并将结构化结果写回指定收据或候选 resultFile。
---

# 组织技能族测试执行与核收

本技能依据已接受的测试方案和调用方的明确执行授权，组织真实测试运行、增量复用核对与结构化收据核收，支持在 AGY、DSH、Claude Code、Codex 等多宿主中立运行。加载本技能时，以当前 `SKILL.md` 所在目录定位 `references/testing-methodology.md`（修订身份 `design-testing-methodology@0.2.0`）及 `references/upstream/release-skill-0.9.34/02-project-config.md` 规范参考；仅当本次任务明确是开发回归时才查阅开发夹具，普通用户调用不把开发夹具当作依赖。

## 一、适用场景与不做边界

- **唯一适用归口**：技能族全生命周期测试执行组织、增量失效重算、工具替身离线回放、无配方公开入口 E2E 组织及发布前测试交接唯一归本技能族。
- **跨族分界**：浏览器 Web 页面自动化执行与前端 Playwright 调试归软件工程 `e2e-test` 技能族。
- **核心禁令**：**方案里的命令文本不构成执行授权**；未经调用方明确授权不得运行命令，测试核收通过也不自动授予 Git 提交、推送、打标签或发布权限；不篡改原要求或隐藏验收答案。

## 二、核心对象与输入输出契约

- **输入**：已接受的测试方案、调用方明确执行授权、被测对象与交付阶段、既有观察与证据 SHA-256 摘要，以及发布流程下的 `requirementsFile` 与 `subjectDigest`。
- **输出**：写入授权路径的结构化收据、增量失效报告、工具替身离线回放收据、结论前置 Markdown 摘要或发布 `resultFile`。
- **三项状态红线**：
  1. **零退出码不等于业务通过**：退出码为 `0` 或 JSON 合法但业务未完成时，只能记为 `incomplete`（`verdict: not-evaluated`）；业务是否达标由原 `acceptor` 判读，“不适用”由原 `owner` 出具依据。
  2. **`explicitly_skipped` 严禁冒充通过**：仅 `optional: true` 且经维护者批准跳过的可选测试可用，必填 `approvedBy`、`reason`、`applicabilityBoundary`、`residualRisks` 与 `fallbackGates`；其 `verdict` 固定为 `not-evaluated`（`passed: false`），必选门禁严禁跳过。
  3. **隔离环境故障与产品失败**：因 `PATH`、Node.js 版本或参数拼写导致未跑进被测逻辑时记 `not_executed`（`orchestration_error`），可在授权内修环境并保留原报错续跑；违反合同或判据时记 `failed`（`product_failure`）交回开发方修复。故障恢复专项仅在真实发生“工具报错 -> 参数修正 -> 继续调用”三步时才算通过。

## 三、分步工序与脚本/子智能体分工

1. **三档分层聚焦实测与防空跑校验（执行方）**：日常开发与返工只跑受影响的高频冒烟或 `seal-mock` 封存回放回归；涉及 `requiresLiveQualification` 真机首测能力时先跑通真机无替身（`live-unmocked`）验证并留存收据；收集 `stats` 时凡存在 `skipped > 0`、`assertions === 0` 或 `failed > 0` 一律禁止标为 `passed`（可选跳过须单列 `optional: true` 的 `explicitly_skipped` 条目）。修改稳定后刷新受管锁与派生文件，在冻结快照集中审阅并运行批末一次完整权威门禁。
2. **多样本探针、录制包保鲜、视觉签收与增量失效（`sft` CLI）**：在项目或环境中安装公开 npm 包 `skill-family-test`（提供 `sft` CLI）后按需调用：
   - **增量失效重算**：`npx sft invalidate-changed --root /absolute/project/path --input invalidation-manifest.json --format markdown`，按源码/样式/锁文件 SHA-256、`criterionVersion` 及 `cassette` 录制包摘要、过期天数（默认 30 天）与 `currentCliVersions` 自动淘汰过期旧证，未受影响且已核验的低频依赖免重复空跑。
   - **无配方公开入口探针**：`npx sft eval-smoke --root /absolute/project/path --input smoke-suite.json --strict-recipe-free --format markdown`，核验公开 `entrypoint`、>=2 份异构样本与修改前后交叉回归，正式验收禁止 `recipeFree: false`。
   - **外部工具替身回放**：用 `sft seal-mock` 脱敏并记录版本与协议指纹封存夹具，再用 `npx sft verify-replay --root /absolute/project/path --input replay-run.json --out replay-receipt.json` 离线校验。
   - **终版视觉签收门禁（含 G17）**：前端/Web 界面交付前运行 `npx sft visual-signoff --root /absolute/project/path --input visual-signoff.json --out visual-receipt.json`，实时核验终版前端代码哈希、全主题×多视口×全路由无遮罩真图（`IHDR` 尺寸、SHA-256、`geometryViolations === 0`、`capturedAt` 晚于源码改动时间）、**G17（主视觉业务名称与改动因果优先 + HTML 机器寻址保留 + 重名消歧门禁）**（核验 `semanticExposureViolations === 0`，拦截主视觉裸内部 ID/裸路径/裸元数据而豁免 `[data-disambig="1"]` 重名后缀、悬停 `title` 与 `<details>` 折叠块；核验 `htmlAddressingViolations === 0`，拦截剥离实体行/卡片 `data-*` 机器寻址属性）及 >=3 条 DOM 真值探针；改过一行前端代码旧签收即刻失效。
3. **独立判读、收据核收与发布交接（独立验收方 / `release-skill@0.9.34`）**：独立验收样本与答案由验收方隔离保管，在独立隔离上下文或原验收职责方完成判读，严禁混入开发上下文。用 `npx sft record-run --root /absolute/project/path --input run-input.json --out receipt.json --format markdown` 生成核收收据与报告（记录 `executionMode`、`stats`、`observedBoundaries`，以及 `layer`、`lifecycleDimension`、`ux-cognitive` 的 `skillRef` 或 `doc-usability` 的 `manualRef` 与 `uiSourceDigest`）。处于真实发布流程时，对照 `release-skill@0.9.34` 随包参考只读消费 `requirementsFile` 与 `subjectDigest`，将逐项 `disposition` 写回授权 `resultFile`（不含顶层 `PASS`），缺证交回同一候选路径，新旧版本兼容性由消费方实核。

## 四、AI 首轮自审清单与完成判据

- 全部执行命令均具备调用方明确授权，未越权执行 Git 或远端发布写操作；
- 退出码 0 未顶替业务通过，`skipped > 0` 或零断言未充当通过，`explicitly_skipped` 未计入 `passed`，`orchestration_error` 与 `product_failure` 严格分栏；
- 涉及前端/Web 交付时已通过 `sft visual-signoff` 终版源码哈希绑定的双主题多视口无遮罩视觉签收及 G17 主视觉业务名称/改动因果与 HTML `data-*` 机器寻址核验，独立验收材料未泄入开发上下文；
- 必测项均已实测或经依赖/录制包保鲜核验有效复用、证据 SHA-256 无篡改且达到停止条件即止。

<!-- @feature TST002 @scenario S-001 S-002 S-003 -->
<!-- @feature TST003 @scenario S-004 -->
