---
name: skill-family-test-plan
description: 根据技能族本轮变更、业务承诺与既有证据制定有边界的测试方案，划分本次执行、有效复用、可选显式跳过与未覆盖项；只出方案，不擅自运行被测产品。
---

# 制定技能族测试方案

本技能只负责制定和核验测试方案，支持在 AGY、DSH、Claude Code、Codex 等多宿主中立运行。读取参考一律以当前 `SKILL.md` 所在目录的 `references/testing-methodology.md`（修订身份 `design-testing-methodology@0.2.0`）为基准；仅当本次任务明确是开发回归时才查阅开发夹具，普通用户调用不把开发夹具当作依赖，也不按夹具名筛选结论。

## 一、适用场景与不做边界

- **唯一归口**：技能族全生命周期测试规划与选测（含基于公开 `SKILL.md` 的无配方 E2E 规划、多样本防过拟合方案、开发回归与发布前候选计划）唯一归本技能族。
- **跨族分界**：浏览器 Web 页面交互与前端 E2E 归软件工程 `e2e-test` 技能族。
- **核心禁令**：**绝不在规划阶段运行被测产品、执行测试命令、修改代码、预填 `passed` 或签发发布授权**；方案中的命令文本仅作计划记录，须经授权后交 `skill-family-test-run` 运行。

## 二、核心对象与输入输出契约

- **输入五要素**：交付阶段（`development-baseline` / `candidate-delivery` / `stable-acceptance`）、本轮变更范围、业务承诺与验收条件（`AC-*`，支持字符串或 `{ id, description, requireDirectBehavior }`）、既有证据及被测资产与判据路径。面向终端人类用户产品时应声明 `targetProductKind: "end-user-human"`，在计划中显式覆盖 `lifecycleDimension: "L0"`（Day-0 冷启动安装、CLI 与插件闭包供应链）与 `lifecycleDimension: "L1"`（Day-1 首次运行显性引导与锚点双射），纯底层库可标 `library-or-internal` 或经独立授权标为 `not-applicable`。
- **三支柱防混同契约**：支柱二零先验认知盲测（`layer: "ux-cognitive"`）固定为咨询性 `indirect`，执行或复用必绑 `skillRef`（`SKILL.md` SHA-256），严禁标为 `direct` 替代确定性直接行为覆盖；支柱三照文档可用性（`layer: "doc-usability"`）默认 `indirect`（仅附 `hasMachineTerminalAssertions: true` 时可升格 `direct`），必绑 `manualRef` 与 `uiSourceDigest`，稳定验收阶段须覆盖 `docUsabilityFixtures: ["raw-dir", "mature-repo"]` 双夹具。
- **输出产物**：绑定设计/需求原件 SHA-256 摘要（`bindings`）、明确 `stopCondition` 与逐项条目（写明层级、对象、入口、判据持有人），每项唯一归入下列互斥状态：

| 材料状态 | 适用边界与核验条件 |
| --- | --- |
| `execute`（本次执行） | 无可复用证据且授权、入口、输入、判据齐备的适用必测项。 |
| `reuse`（有效复用） | 对象身份、形态、工具版本、判据版本、环境与范围六要素一致，原通过、非纯历史读取且证据未篡改。 |
| `policy-accept`（按政策接受） | 政策名与公开覆盖非空且匹配（公开覆盖为空时拒绝对政策复用，转执行或未覆盖）。 |
| `historical-read`（仅历史读取） | 仅有过往记录而六要素未核验，不得冒充有效复用。 |
| `explicitly_skipped`（可选跳过） | 仅 `optional: true` 经维护者批准跳过，必填 `approvedBy` 与 `applicabilityBoundary`；必选门禁严禁跳过。 |
| `uncovered`（未覆盖） | 缺前提、预算耗尽、仅锁图说明节点（`graphNoteOnly: true`），或存在未映射、缺判据、要求冲突（退回原权威）。 |
| `not-applicable`（不适用） | 须原要求持有方范围排除依据；宿主未变但无基线不得标为不适用。 |

## 三、分步工序与脚本/子智能体分工

1. **核定交付阶段、三档分层与路由台账（主控规划）**：开发基线验证开发风险；候选交付可保留披露的未验证项；稳定验收自动开启严格直接行为阻断且禁止未覆盖项。首次基线必含正常（`normal`）与风险失败（`risk-failure`）双路径。局部迭代按三档分层选测：第一档高频单测与冒烟（不碰外部边界）；第二档常规行为回归（允许用 `sft seal-mock` 封存回放夹具替代手写假桩，命中 `stub` 特征且未绑定有效 `sealedReplayRef` 一律降级为 `mock`）；第三档真机首测与低频重边界（凡标有 `requiresLiveQualification: true` 的外部 CLI/LLM、跨技能子进程、桌面壳、宿主会话库、局域网或浏览器边界，缺有效 `liveQualificationRef` 时严禁复用或跳过）。涉及界面、服务端或 CLI 公开入口时，须附公开路由 100% 覆盖台账；面向前端或 Web 界面交付时，须将 **G17（主视觉业务名称与改动因果优先 + HTML 机器寻址保留 + 重名消歧门禁）** 纳入视觉签收计划，要求主视觉列表/标签/卡片展示业务名称及改动动因与能力范围摘要（豁免 `[data-disambig="1"]` 重名后缀、悬停 `title` 与 `<details>` 诊断折叠块）且保留实体 `data-*` 机器寻址属性；`not-applicable` 与 `policy-accept` 仅作豁免（`exempted`）不计入直接行为覆盖且严禁自签字豁免。
2. **原型防过拟合与无配方 E2E 规划（`sft eval-smoke`）**：原型阶段或遇“换材料失效”时，准备 >=2 份异构真实样本与只读断言，推荐声明公开 `entrypoint`（如 `skills/<skill>/SKILL.md`）与 `recipeFree: true`，严禁向被测 Skill 塞入内部通关配方；普通任务与故障恢复专项分开规划。
3. **独立隔离与 `sft validate-plan` 校验（独立子智能体 / CLI）**：独立验收材料由验收方隔离保管，不混入开发调试或外部润色；需独立审阅方案边界时在全新隔离上下文启动只读子智能体。安装公开 npm 包 `skill-family-test`（提供 `sft` CLI）后，交付前运行：
   `npx sft validate-plan --root /absolute/project/path --input test-plan.json --strict-ac-behavior --format markdown`
   核验每条 `AC-*`（无论字符串还是对象形态）至少绑定一条真实行为层用例，以及 `sealedReplayRef` / `liveQualificationRef` / `reuseReceiptRef` 磁盘摘要。未装 CLI 时按上表人工逐项核对。

## 四、AI 首轮自审清单与完成判据

- 未运行被测代码、未预标 `passed`，材料状态互斥、无自签字豁免且未用假桩测试冒充直接行为覆盖；
- 独立验收材料与开发夹具严格分库，多阶段对象未用工作区结论顶替后阶段产物；
- 每条 `AC-*` 均具备直接行为验证绑定，`requiresLiveQualification` 项未缺真机收据跳过或复用，公开路由全量入账，界面交付已规划 G17 语义与 `data-*` 机器寻址门禁；
- 写明停止条件与获准降级差距（不折算虚构成功率），`sft validate-plan` 通过即停。

<!-- @feature TST001 @scenario S-001 S-003 -->
<!-- @feature TST003 @scenario S-004 -->
