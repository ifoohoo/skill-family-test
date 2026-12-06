// @feature TST001 @scenario S-001 S-003
// 测试计划结构、分层覆盖、验收条件直接行为映射、候选/设计输入绑定与复用前提校验器（覆盖 US-018、US-028、US-033）。

import { createSftError, SFT_ERROR_CODES } from "./errors.mjs";
import { normalizeRelativePath, readContainedBytesAndDigest, SHA256_HEX_REGEX, sha256Hex } from "./fs-utils.mjs";
import { hasMatchingReuseFactors, REUSE_KEYS, validateContractByDefinition } from "./schema-validator.mjs";
import { verifyToolMockFixtureSeal } from "./tool-mock-replay.mjs";

const STAGE_MAP = Object.freeze({
  "development-baseline": "development-baseline",
  "开发基线": "development-baseline",
  "candidate-delivery": "candidate-delivery",
  "候选交付": "candidate-delivery",
  "stable-acceptance": "stable-acceptance",
  "稳定业务验收": "stable-acceptance",
});

const DISPOSITION_MAP = Object.freeze({
  execute: "execute",
  "本次执行": "execute",
  reuse: "reuse",
  "有效复用": "reuse",
  "policy-accept": "policy-accept",
  "按版本政策接受": "policy-accept",
  "historical-read": "historical-read",
  "历史记录读取": "historical-read",
  uncovered: "uncovered",
  "未覆盖": "uncovered",
  "not-applicable": "not-applicable",
  "不适用": "not-applicable",
  explicitly_skipped: "explicitly_skipped",
});

const DIRECT_BEHAVIOR_LAYERS = new Set([
  "integration",
  "e2e",
  "cli-smoke",
  "direct-behavior",
  "host",
  "payload",
  "scenario",
  "acceptance",
]);
const MOCK_ONLY_LAYERS = new Set(["unit-mock", "mock", "stub"]);
const VALID_VERIFICATION_DEPTHS = new Set(["direct", "indirect", "mock"]);
const STUB_SIGNATURES = Object.freeze([
  "startMockLoopbackLlmServer",
  "fake-claude",
  "mock-codex",
  "mock-kimi",
  "mock-dsh",
  "mockRunner",
  "stubRunner",
  "fakeCli",
]);
const SELF_EXEMPTION_IDENTITIES = new Set(["agent", "self", "ai"]);

function extractEntryFilePaths(entryText) {
  if (typeof entryText !== "string" || entryText.trim() === "") return [];
  const results = new Set();
  const re = /(?:^|[\s"'=])((?:\.\/)?(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.(?:mjs|cjs|js|ts|mts|cts))(?=$|[\s"'])/g;
  let match;
  while ((match = re.exec(entryText)) !== null) {
    const raw = match[1];
    if (!raw || raw.startsWith("/") || raw.includes("..")) continue;
    try {
      results.add(normalizeRelativePath(raw, "entry"));
    } catch {
      // 忽略无法规范化的路径片段
    }
  }
  return [...results];
}

async function scanEntryStubSignatures(entryText, root) {
  if (!root || typeof entryText !== "string") return { scannedFiles: [], matchedSignatures: [] };
  const candidates = extractEntryFilePaths(entryText);
  const scannedFiles = [];
  const matched = new Set();
  for (const relPath of candidates) {
    try {
      const loaded = await readContainedBytesAndDigest(root, relPath, "entry");
      scannedFiles.push(relPath);
      const source = loaded.bytes.toString("utf8");
      for (const sig of STUB_SIGNATURES) {
        if (source.includes(sig)) {
          matched.add(sig);
        }
      }
    } catch {
      // entry 中引用的命令或虚拟路径在磁盘不存在时静默跳过，仅检查真实存在的仓库测试文件
    }
  }
  return { scannedFiles, matchedSignatures: [...matched] };
}

function isSelfExemption(authorizedBy, criterionHolder) {
  if (typeof authorizedBy !== "string" || authorizedBy.trim() === "") return true;
  const authNorm = authorizedBy.trim().toLowerCase();
  if (SELF_EXEMPTION_IDENTITIES.has(authNorm)) return true;
  if (typeof criterionHolder === "string" && criterionHolder.trim() !== "") {
    if (authNorm === criterionHolder.trim().toLowerCase()) return true;
  }
  return false;
}

async function verifySealedReplayRef(ref, label, itemId, root, findings) {
  if (!ref || typeof ref !== "object" || typeof ref.path !== "string" || !SHA256_HEX_REGEX.test(String(ref.sha256 ?? ""))) {
    return false;
  }
  const relPath = normalizeRelativePath(ref.path, `${label}.path`);
  if (!root) {
    throw createSftError(
      SFT_ERROR_CODES.INVALID_ARGS,
      `${label} 引用了封存回放夹具 "${relPath}"，必须同时传入 --root <项目根目录> 以核验摘要与封存结构。`,
      { field: label, path: relPath },
    );
  }
  try {
    const actual = await readContainedBytesAndDigest(root, relPath, label);
    if (actual.sha256 !== ref.sha256) {
      pushFinding(
        findings,
        SFT_ERROR_CODES.DIGEST_TAMPERED,
        itemId,
        `${label}（"${relPath}"）的磁盘实际摘要与计划绑定摘要不一致；请刷新封存回放夹具绑定。`,
        { path: relPath, expectedSha256: ref.sha256, actualSha256: actual.sha256 },
      );
      return false;
    }
    const parsed = JSON.parse(actual.bytes.toString("utf8"));
    verifyToolMockFixtureSeal(parsed);
    return true;
  } catch (err) {
    pushFinding(findings, err.code ?? SFT_ERROR_CODES.DIGEST_TAMPERED, itemId, `${label} 核验失败：${err.message}`, err.details);
    return false;
  }
}

async function verifyReceiptRef(ref, label, itemId, root, findings, { requireLiveUnmocked = false } = {}) {
  if (!ref || typeof ref !== "object" || typeof ref.path !== "string" || !SHA256_HEX_REGEX.test(String(ref.sha256 ?? ""))) {
    return { valid: false, checked: false };
  }
  const relPath = normalizeRelativePath(ref.path, `${label}.path`);
  if (!root) {
    throw createSftError(
      SFT_ERROR_CODES.INVALID_ARGS,
      `${label} 引用了磁盘收据文件 "${relPath}"，必须同时传入 --root <项目根目录> 以核验实际 SHA-256 摘要与通过结论。`,
      { field: label, path: relPath },
    );
  }
  let actual;
  try {
    actual = await readContainedBytesAndDigest(root, relPath, label);
  } catch (err) {
    pushFinding(findings, err.code ?? SFT_ERROR_CODES.IO_CONTAINMENT, itemId, err.message, err.details);
    return { valid: false, checked: true };
  }
  if (actual.sha256 !== ref.sha256) {
    pushFinding(
      findings,
      SFT_ERROR_CODES.DIGEST_TAMPERED,
      itemId,
      `${label}（"${relPath}"）的磁盘实际摘要与声明不一致；禁止使用篡改或过期的收据。`,
      { path: relPath, expectedSha256: ref.sha256, actualSha256: actual.sha256 },
    );
    return { valid: false, checked: true };
  }
  let doc;
  try {
    doc = JSON.parse(actual.bytes.toString("utf8"));
  } catch (err) {
    pushFinding(findings, SFT_ERROR_CODES.RECEIPT_INVALID, itemId, `${label}（"${relPath}"）不是合法的 JSON 收据：${err.message}。`, { path: relPath });
    return { valid: false, checked: true };
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    pushFinding(findings, SFT_ERROR_CODES.RECEIPT_INVALID, itemId, `${label}（"${relPath}"）必须是 JSON 对象收据。`, { path: relPath });
    return { valid: false, checked: true };
  }

  const nonPassDispositions = new Set(["explicitly_skipped", "not_executed", "failed", "incomplete", "uncovered"]);
  if (Array.isArray(doc.items)) {
    const hasExplicitAnchor = typeof ref.anchor === "string" && ref.anchor.trim() !== "";
    const targetId = hasExplicitAnchor ? ref.anchor.trim() : itemId;
    const matched = doc.items.find((it) => it && typeof it === "object" && it.id === targetId);
    if (!matched && hasExplicitAnchor) {
      pushFinding(
        findings,
        requireLiveUnmocked ? SFT_ERROR_CODES.LIVE_QUALIFICATION_REQUIRED : SFT_ERROR_CODES.RECEIPT_INVALID,
        itemId,
        `${label}（"${relPath}"）中未找到显式指定的锚点条目 "${targetId}"，禁止回退到整包其他通过条目冒充有效收据。`,
        { reasonCode: "receipt_anchor_not_found", path: relPath, anchor: targetId },
      );
      return { valid: false, checked: true };
    }
    if (matched) {
      const badDisp = nonPassDispositions.has(matched.disposition);
      const isPass = (matched.verdict === "passed" || matched.passed === true) && !badDisp && matched.verdict !== "failed" && matched.verdict !== "not-evaluated" && matched.passed !== false;
      if (!isPass || doc.ok === false) {
        pushFinding(
          findings,
          requireLiveUnmocked ? SFT_ERROR_CODES.LIVE_QUALIFICATION_REQUIRED : SFT_ERROR_CODES.RECEIPT_INVALID,
          itemId,
          `${label}（"${relPath}"）中条目 "${targetId}" 并非真实通过结论（disposition=${String(matched.disposition)}，verdict=${String(matched.verdict)}），禁止冒充有效收据。`,
          { path: relPath, targetId },
        );
        return { valid: false, checked: true };
      }
      if (requireLiveUnmocked) {
        const hasMockOrReplayBoundary = Array.isArray(matched.observedBoundaries) && matched.observedBoundaries.some((b) => b?.mode === "stub" || b?.mode === "replay");
        const hasStubHits = Array.isArray(matched.stubSignatureHits) && matched.stubSignatureHits.length > 0;
        if (matched.executionMode === "mock" || matched.executionMode === "sealed-replay" || hasStubHits || (hasMockOrReplayBoundary && matched.executionMode !== "live-unmocked")) {
          pushFinding(
            findings,
            SFT_ERROR_CODES.LIVE_QUALIFICATION_REQUIRED,
            itemId,
            `${label}（"${relPath}"）中条目 "${targetId}" 属于 mock 或回放运行而非 live-unmocked 真机直连，不能充当真机首测资格收据。`,
            { path: relPath, targetId },
          );
          return { valid: false, checked: true };
        }
      }
      return { valid: true, checked: true };
    }
    const anyPassedItem = doc.items.some((it) => it && typeof it === "object" && !nonPassDispositions.has(it.disposition) && (it.verdict === "passed" || it.passed === true));
    if (doc.ok !== true || !anyPassedItem) {
      pushFinding(
        findings,
        requireLiveUnmocked ? SFT_ERROR_CODES.LIVE_QUALIFICATION_REQUIRED : SFT_ERROR_CODES.RECEIPT_INVALID,
        itemId,
        `${label}（"${relPath}"）整包未达到 ok: true 且无真实通过条目（可能是失败或全部跳过），禁止作为有效历史收据引用。`,
        { path: relPath },
      );
      return { valid: false, checked: true };
    }
    if (requireLiveUnmocked) {
      const onlyMockOrReplay = doc.items.every((it) => it?.executionMode === "mock" || it?.executionMode === "sealed-replay");
      if (onlyMockOrReplay) {
        pushFinding(
          findings,
          SFT_ERROR_CODES.LIVE_QUALIFICATION_REQUIRED,
          itemId,
          `${label}（"${relPath}"）仅包含 mock 或 sealed-replay 条目，不构成 live-unmocked 真机合格收据。`,
          { path: relPath },
        );
        return { valid: false, checked: true };
      }
    }
    return { valid: true, checked: true };
  }

  const wholeOk = doc.ok === true || (doc.ok !== false && (doc.verdict === "passed" || doc.passed === true));
  if (!wholeOk || (requireLiveUnmocked && (doc.executionMode === "mock" || doc.executionMode === "sealed-replay"))) {
    pushFinding(
      findings,
      requireLiveUnmocked ? SFT_ERROR_CODES.LIVE_QUALIFICATION_REQUIRED : SFT_ERROR_CODES.RECEIPT_INVALID,
      itemId,
      `${label}（"${relPath}"）未确认整包 ok: true${requireLiveUnmocked ? " 且为真机非 mock 运行" : ""}，禁止作为有效收据引用。`,
      { path: relPath },
    );
    return { valid: false, checked: true };
  }
  return { valid: true, checked: true };
}

function normalizeDeclaredCriteria(rawCriteria, findings) {
  if (rawCriteria === undefined || rawCriteria === null) return [];
  if (!Array.isArray(rawCriteria)) {
    pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, null, "acceptanceCriteria 必须是数组（支持验收编号字符串或含 id 的结构化声明）。");
    return [];
  }
  const normalized = [];
  const seenAcIds = new Set();
  for (const [idx, entry] of rawCriteria.entries()) {
    let record = null;
    if (typeof entry === "string") {
      const id = entry.trim();
      if (!id) {
        pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, null, `acceptanceCriteria[${idx}] 不能为空字符串。`);
        continue;
      }
      record = { id, description: null, requireDirectBehavior: null, requiresLiveQualification: false, structured: false };
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const id = typeof entry.id === "string" ? entry.id.trim() : "";
      if (!id) {
        pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, null, `acceptanceCriteria[${idx}] 缺少非空字符串字段 id（如 "AC-1"）。`);
        continue;
      }
      if (entry.requireDirectBehavior !== undefined && typeof entry.requireDirectBehavior !== "boolean") {
        pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, null, `acceptanceCriteria[${idx}]（"${id}"）的 requireDirectBehavior 必须是布尔值。`);
      }
      record = {
        id,
        description: typeof entry.description === "string" ? entry.description : null,
        requireDirectBehavior: typeof entry.requireDirectBehavior === "boolean" ? entry.requireDirectBehavior : null,
        requiresLiveQualification: entry.requiresLiveQualification === true,
        structured: true,
      };
    } else {
      pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, null, `acceptanceCriteria[${idx}] 必须是验收条件编号字符串或包含 id 的对象。`);
      continue;
    }
    if (seenAcIds.has(record.id)) {
      pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, null, `acceptanceCriteria 存在重复的验收条件编号 "${record.id}"。`);
      continue;
    }
    seenAcIds.add(record.id);
    normalized.push(record);
  }
  return normalized;
}

function classifyItemBehaviorDepth(item, layer, disposition, { hasStubBoundary = false, hasStubSignature = false, hasVerifiedSealedReplay = false } = {}) {
  if (disposition === "not-applicable" || disposition === "policy-accept") return "exempted";
  const lowerLayer = layer ? layer.toLowerCase() : "";
  // 假桩与纯 mock 判定永远优先于支柱二/三或普通层，杜绝 mockOnly/stub 借 doc-usability 升格或逃逸拦截
  if (
    hasStubBoundary ||
    (hasStubSignature && !hasVerifiedSealedReplay) ||
    item?.mockOnly === true ||
    item?.verificationDepth === "mock" ||
    MOCK_ONLY_LAYERS.has(lowerLayer)
  ) {
    return "mock";
  }
  if (lowerLayer === "ux-cognitive") {
    // 支柱二零先验认知盲测固定为咨询性 indirect，绝不可充当直接行为硬覆盖
    return "indirect";
  }
  if (lowerLayer === "doc-usability") {
    // 支柱三照文档可用性默认 indirect，仅在显式附带机器终态断言且声明 direct 时升格
    return item?.verificationDepth === "direct" && item?.hasMachineTerminalAssertions === true ? "direct" : "indirect";
  }
  if (item?.verificationDepth === "direct" || (DIRECT_BEHAVIOR_LAYERS.has(lowerLayer) && item?.verificationDepth !== "indirect")) {
    return "direct";
  }
  return "indirect";
}

function pushFinding(findings, code, itemId, message, extra = {}) {
  findings.push({ code, itemId: itemId ?? null, message, ...extra });
}

function isHandledSemanticSchemaError(err, items) {
  if (err.instancePath === "" && err.keyword === "required") {
    return ["schemaVersion", "stage", "methodRevision", "stopCondition", "bindings", "items"].includes(err.params?.missingProperty);
  }
  if (err.instancePath === "/schemaVersion" && err.keyword === "const") return true;
  if (err.instancePath === "/stage" && (err.keyword === "enum" || err.keyword === "type")) return true;
  if ((err.instancePath === "/methodRevision" || err.instancePath === "/stopCondition") && (err.keyword === "minLength" || err.keyword === "type")) return true;
  if (err.instancePath === "/items" && (err.keyword === "minItems" || err.keyword === "type")) return true;
  const itemMatch = /^\/items\/(\d+)(?:\/(.*))?$/.exec(err.instancePath);
  if (itemMatch) {
    const idx = Number(itemMatch[1]);
    const sub = itemMatch[2] ?? "";
    const rawItem = Array.isArray(items) ? items[idx] : null;
    if (sub === "" && err.keyword === "additionalProperties") {
      const prop = err.params?.additionalProperty;
      if ((prop === "verdict" && rawItem?.verdict === "passed") || (prop === "passed" && rawItem?.passed === true)) {
        return true;
      }
    }
    if (sub === "disposition" && err.keyword === "enum") return true;
    if (sub === "verificationDepth" && err.keyword === "enum") return true;
    if ((sub === "layer" || sub === "reason") && (err.keyword === "minLength" || err.keyword === "type")) return true;
  }
  return false;
}

async function verifyBindingRef(ref, label, root, findings, itemId = null) {
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) {
    pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, itemId, `${label} 缺少绑定对象；请提供包含 path 与 sha256 的文件引用。`);
    return;
  }
  if (typeof ref.path !== "string" || ref.path.trim() === "") {
    pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, itemId, `${label} 缺少非空相对路径 path。`);
    return;
  }
  let relPath;
  try {
    relPath = normalizeRelativePath(ref.path, `${label}.path`);
  } catch (err) {
    pushFinding(findings, err.code ?? SFT_ERROR_CODES.IO_CONTAINMENT, itemId, err.message, err.details);
    return;
  }
  if (typeof ref.sha256 !== "string" || !SHA256_HEX_REGEX.test(ref.sha256)) {
    pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, itemId, `${label}（"${relPath}"）缺少 64 位小写十六进制 sha256 摘要。`);
    return;
  }
  if (!root) {
    throw createSftError(
      SFT_ERROR_CODES.INVALID_ARGS,
      `${label} 引用了磁盘文件 "${relPath}"，必须同时传入 --root <项目根目录> 以实算核验磁盘 SHA-256 摘要。`,
      { field: label, path: relPath },
    );
  }
  try {
    const actual = await readContainedBytesAndDigest(root, relPath, label);
    if (actual.sha256 !== ref.sha256) {
      pushFinding(
        findings,
        SFT_ERROR_CODES.DIGEST_TAMPERED,
        itemId,
        `${label}（"${relPath}"）的磁盘实际摘要与计划绑定摘要不一致；请刷新测试计划输入绑定后再执行。`,
        { path: relPath, expectedSha256: ref.sha256, actualSha256: actual.sha256 },
      );
    }
  } catch (err) {
    pushFinding(findings, err.code ?? SFT_ERROR_CODES.IO_CONTAINMENT, itemId, err.message, err.details);
  }
}

export async function validateTestPlan(planInput, { root = null, strictAcBehavior = false } = {}) {
  if (!planInput || typeof planInput !== "object" || Array.isArray(planInput)) {
    throw createSftError(SFT_ERROR_CODES.PLAN_INVALID, "测试计划必须是 JSON 对象；请检查输入文件内容。");
  }
  const findings = [];
  const warnings = [];

  const schemaCheck = validateContractByDefinition("testPlan", planInput);
  if (!schemaCheck.valid) {
    const rawItems = Array.isArray(planInput.items) ? planInput.items : [];
    for (const err of schemaCheck.errors) {
      if (isHandledSemanticSchemaError(err, rawItems)) continue;
      const itemMatch = /^\/items\/(\d+)(?:\/|$)/.exec(err.instancePath);
      let itemId = null;
      if (itemMatch) {
        const idx = Number(itemMatch[1]);
        const raw = rawItems[idx];
        itemId = typeof raw?.id === "string" && raw.id.trim() !== "" ? raw.id.trim() : `items[${idx}]`;
      }
      pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, itemId, `测试计划契约校验失败：${err.message}。`, {
        schemaKeyword: err.keyword,
        instancePath: err.instancePath,
      });
    }
  }

  if (planInput.schemaVersion !== 1) {
    pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, null, "测试计划必须声明 schemaVersion: 1。");
  }
  const normalizedStage = STAGE_MAP[planInput.stage] ?? null;
  if (!normalizedStage) {
    pushFinding(
      findings,
      SFT_ERROR_CODES.PLAN_INVALID,
      null,
      `测试计划 stage "${String(planInput.stage ?? "")}" 无效；请设为 development-baseline（开发基线）、candidate-delivery（候选交付）或 stable-acceptance（稳定业务验收）。`,
    );
  }
  if (typeof planInput.methodRevision !== "string" || planInput.methodRevision.trim() === "") {
    pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, null, "测试计划必须声明所依据的方法修订身份 methodRevision（如 design-testing-methodology@0.2.0）。");
  }
  if (typeof planInput.stopCondition !== "string" || planInput.stopCondition.trim() === "") {
    pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, null, "测试计划必须明确声明整体停止条件 stopCondition，避免无边界扩测。");
  }

  const bindings = planInput.bindings;
  if (!bindings || typeof bindings !== "object" || Array.isArray(bindings)) {
    pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, null, "测试计划缺少 bindings 段；请至少绑定一处设计、需求或候选输入文件。");
  } else {
    const designDocs = Array.isArray(bindings.designDocs) ? bindings.designDocs : [];
    const hasCandidate = bindings.candidateRef !== undefined && bindings.candidateRef !== null;
    const hasRequirements = bindings.requirementsRef !== undefined && bindings.requirementsRef !== null;
    if (designDocs.length === 0 && !hasCandidate && !hasRequirements) {
      pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, null, "bindings 中至少需要提供 designDocs、requirementsRef 或 candidateRef 之一。");
    }
    for (let i = 0; i < designDocs.length; i += 1) {
      await verifyBindingRef(designDocs[i], `bindings.designDocs[${i}]`, root, findings);
    }
    if (hasCandidate) await verifyBindingRef(bindings.candidateRef, "bindings.candidateRef", root, findings);
    if (hasRequirements) await verifyBindingRef(bindings.requirementsRef, "bindings.requirementsRef", root, findings);
  }

  const effectiveStrict = strictAcBehavior === true || normalizedStage === "stable-acceptance";
  const normalizedCriteria = normalizeDeclaredCriteria(planInput.acceptanceCriteria, findings);
  const criteriaRequiresLiveSet = new Set(
    normalizedCriteria.filter((c) => c.requiresLiveQualification === true).map((c) => c.id),
  );

  const items = Array.isArray(planInput.items) ? planInput.items : [];
  if (items.length === 0) {
    pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, null, "测试计划 items 不能为空；请至少声明一条测试条目。");
  }

  const seenIds = new Set();
  const layerCoverage = {};
  const coveredCriteriaSet = new Set();
  const criteriaItemMap = new Map();
  const uncoveredIds = [];
  const lifecycleDimensions = { L0: [], L1: [] };
  let hasNormalBaseline = false;
  let hasRiskFailureBaseline = false;

  for (const [idx, item] of items.entries()) {
    const itemId = typeof item?.id === "string" && item.id.trim() !== "" ? item.id.trim() : `items[${idx}]`;
    if (seenIds.has(itemId)) {
      pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, itemId, `测试计划存在重复的条目 id "${itemId}"；请保证每项标识唯一。`);
    }
    seenIds.add(itemId);

    if (item?.verdict === "passed" || item?.passed === true) {
      pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, itemId, `条目 "${itemId}" 在规划阶段被标记为通过；规划只决定测什么与怎么复用，不得预填通过结论。`);
    }
    const layer = typeof item?.layer === "string" && item.layer.trim() !== "" ? item.layer.trim() : null;
    if (!layer) {
      pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, itemId, `条目 "${itemId}" 缺少测试分层字段 layer（如 unit / integration / host / e2e）。`);
    } else {
      layerCoverage[layer] = (layerCoverage[layer] ?? 0) + 1;
    }
    if (item?.verificationDepth !== undefined && !VALID_VERIFICATION_DEPTHS.has(item.verificationDepth)) {
      pushFinding(
        findings,
        SFT_ERROR_CODES.PLAN_INVALID,
        itemId,
        `条目 "${itemId}" 的 verificationDepth "${String(item.verificationDepth)}" 无效；仅允许 "direct"、"indirect" 或 "mock"。`,
      );
    }
    if (Array.isArray(item?.dependsOnGlobs)) {
      for (let gIdx = 0; gIdx < item.dependsOnGlobs.length; gIdx += 1) {
        try {
          normalizeRelativePath(item.dependsOnGlobs[gIdx], `items[${idx}].dependsOnGlobs[${gIdx}]`);
        } catch (err) {
          pushFinding(findings, err.code ?? SFT_ERROR_CODES.IO_CONTAINMENT, itemId, err.message, err.details);
        }
      }
    }

    const disposition = DISPOSITION_MAP[item?.disposition] ?? null;
    if (!disposition) {
      pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, itemId, `条目 "${itemId}" 的材料状态 disposition 无效；请使用 execute、reuse、policy-accept、historical-read、uncovered、not-applicable 或 explicitly_skipped。`);
      continue;
    }
    if (typeof item?.reason !== "string" || item.reason.trim() === "") {
      pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, itemId, `条目 "${itemId}" 必须提供选择当前状态的具体理由 reason。`);
    }
    if (item?.graphNoteOnly === true && disposition !== "uncovered") {
      pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, itemId, `条目 "${itemId}" 仅有制品图说明而未绑定真实原件（graphNoteOnly: true），必须保留为 uncovered。`);
    }

    const itemCriteria = new Set();
    for (const rawList of [item?.coversCriteria, item?.coversAcceptanceCriteria]) {
      if (Array.isArray(rawList)) {
        for (const ac of rawList) {
          if (typeof ac === "string" && ac.trim() !== "") itemCriteria.add(ac.trim());
        }
      }
    }

    const lowerLayer = layer ? layer.toLowerCase() : "";
    const isLifecycleDimItem = item?.lifecycleDimension === "L0" || item?.lifecycleDimension === "L1";

    // 支柱二（ux-cognitive）防混同硬校验：固定 indirect，禁止标 direct；执行/复用必绑 skillRef
    if (lowerLayer === "ux-cognitive") {
      if (item?.verificationDepth === "direct") {
        pushFinding(
          findings,
          SFT_ERROR_CODES.PLAN_INVALID,
          itemId,
          `条目 "${itemId}" 属于支柱二零先验认知盲测（layer: "ux-cognitive"），固定为咨询性 indirect，严禁将 verificationDepth 标为 "direct" 替代确定性直接行为覆盖。`,
          { reasonCode: "ux_cognitive_cannot_be_direct" },
        );
      }
      if (disposition === "execute" || disposition === "reuse") {
        if (!item?.skillRef) {
          pushFinding(
            findings,
            SFT_ERROR_CODES.PLAN_INVALID,
            itemId,
            `支柱二条目 "${itemId}"（layer: "ux-cognitive"）在执行或复用时必须通过 skillRef 绑定所用 SKILL.md 的路径与 SHA-256 修订身份。`,
            { reasonCode: "ux_cognitive_skill_ref_required" },
          );
        } else {
          await verifyBindingRef(item.skillRef, `items[${idx}].skillRef`, root, findings, itemId);
        }
      }
    }

    // 支柱三（doc-usability）防混同与双夹具绑定校验
    if (lowerLayer === "doc-usability") {
      if (item?.verificationDepth === "direct" && item?.hasMachineTerminalAssertions !== true) {
        pushFinding(
          findings,
          SFT_ERROR_CODES.PLAN_INVALID,
          itemId,
          `支柱三条目 "${itemId}"（layer: "doc-usability"）默认属于 indirect，仅当显式声明 hasMachineTerminalAssertions: true（附带机器终态断言）时才允许升格为 verificationDepth: "direct"。`,
          { reasonCode: "doc_usability_direct_requires_assertions" },
        );
      }
      if (disposition === "execute" || disposition === "reuse") {
        if (!item?.manualRef) {
          pushFinding(
            findings,
            SFT_ERROR_CODES.PLAN_INVALID,
            itemId,
            `支柱三条目 "${itemId}"（layer: "doc-usability"）在执行或复用时必须通过 manualRef 绑定用户手册原件的路径与 SHA-256。`,
            { reasonCode: "doc_usability_manual_ref_required" },
          );
        } else {
          await verifyBindingRef(item.manualRef, `items[${idx}].manualRef`, root, findings, itemId);
        }
        if (typeof item?.uiSourceDigest !== "string" || !SHA256_HEX_REGEX.test(item.uiSourceDigest)) {
          pushFinding(
            findings,
            SFT_ERROR_CODES.PLAN_INVALID,
            itemId,
            `支柱三条目 "${itemId}"（layer: "doc-usability"）在执行或复用时必须绑定 64 位小写前端源码摘要 uiSourceDigest。`,
            { reasonCode: "doc_usability_ui_digest_required" },
          );
        }
        if (normalizedStage === "stable-acceptance") {
          const fixtures = Array.isArray(item?.docUsabilityFixtures) ? item.docUsabilityFixtures : [];
          if (!fixtures.includes("raw-dir") || !fixtures.includes("mature-repo")) {
            pushFinding(
              findings,
              SFT_ERROR_CODES.PLAN_INVALID,
              itemId,
              `稳定业务验收阶段下支柱三条目 "${itemId}"（layer: "doc-usability"）须通过 docUsabilityFixtures 覆盖双夹具 ["raw-dir", "mature-repo"]（Stage 1 原始目录与 Stage 2 成熟工程仓）。`,
              { reasonCode: "doc_usability_dual_fixture_required" },
            );
          }
        }
      }
    }
    const itemRequiresLive =
      item?.requiresLiveQualification === true || [...itemCriteria].some((acId) => criteriaRequiresLiveSet.has(acId));

    const boundaries = Array.isArray(item?.boundaries) ? item.boundaries : [];
    const hasStubBoundary = boundaries.some((b) => b?.intent === "stub");
    const hasReplayBoundary = boundaries.some((b) => b?.intent === "replay");
    const hasLiveBoundary = boundaries.some((b) => b?.intent === "live");

    const hasVerifiedSealedReplay = item?.sealedReplayRef
      ? await verifySealedReplayRef(item.sealedReplayRef, `items[${idx}].sealedReplayRef`, itemId, root, findings)
      : false;
    const liveQualRes = item?.liveQualificationRef
      ? await verifyReceiptRef(item.liveQualificationRef, `items[${idx}].liveQualificationRef`, itemId, root, findings, {
          requireLiveUnmocked: true,
        })
      : { valid: false, checked: false };
    const hasVerifiedLiveQualRef = liveQualRes.valid;

    const stubScan = disposition === "execute" ? await scanEntryStubSignatures(item?.entry, root) : { scannedFiles: [], matchedSignatures: [] };
    const hasStubSignature = stubScan.matchedSignatures.length > 0;
    const stubDowngraded = hasStubBoundary || (hasStubSignature && !hasVerifiedSealedReplay);
    if (stubDowngraded) {
      const reasonDetail = hasStubBoundary
        ? "boundaries 声明包含 intent: stub"
        : `测试入口文件命中手写假桩特征（${stubScan.matchedSignatures.join("、")}）且未绑定经核验的 sealedReplayRef 封存回放包`;
      const msg = `条目 "${itemId}" 因${reasonDetail}，真实验证深度已强制降级为 "mock"（不再视为 direct 直接行为覆盖）。`;
      if (effectiveStrict) {
        pushFinding(findings, SFT_ERROR_CODES.STUB_DOWNGRADED_TO_MOCK, itemId, msg, {
          reasonCode: "stub_downgraded_to_mock",
          matchedSignatures: stubScan.matchedSignatures,
          scannedFiles: stubScan.scannedFiles,
        });
      } else {
        warnings.push({
          code: SFT_ERROR_CODES.STUB_DOWNGRADED_TO_MOCK,
          itemId,
          reasonCode: "stub_downgraded_to_mock",
          matchedSignatures: stubScan.matchedSignatures,
          message: `${msg}（--strict-ac-behavior 或 stable-acceptance 阶段将直接阻断）`,
        });
      }
    }

    const isPureUnmockedLiveExecution =
      hasLiveBoundary && !hasStubBoundary && !hasReplayBoundary && !stubDowngraded && !item?.sealedReplayRef;

    if (disposition === "execute") {
      if (typeof item?.entry !== "string" || item.entry.trim() === "" || typeof item?.criterionHolder !== "string" || item.criterionHolder.trim() === "") {
        pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, itemId, `本次执行条目 "${itemId}" 必须写明执行入口 entry 与判据持有人 criterionHolder。`);
      }
      if (item?.workflowRole === "normal") hasNormalBaseline = true;
      if (item?.workflowRole === "risk-failure") hasRiskFailureBaseline = true;

      if (itemRequiresLive && !isPureUnmockedLiveExecution && !hasVerifiedLiveQualRef) {
        pushFinding(
          findings,
          SFT_ERROR_CODES.LIVE_QUALIFICATION_REQUIRED,
          itemId,
          `条目 "${itemId}" 涉及必须真机首测的能力（requiresLiveQualification: true），但当前并非纯 live 真机无替身执行（未声明纯 live 边界或混有回放/替身边界），且缺少经核验的 liveQualificationRef 真机通过收据，已阻断。`,
          { reasonCode: "live_qualification_required" },
        );
      }
    } else if (disposition === "reuse") {
      if (!hasMatchingReuseFactors(item?.prior, item?.current)) {
        pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, itemId, `条目 "${itemId}" 不满足有效复用前提：要求原结论为 passed、非纯历史读取，且 ${REUSE_KEYS.join("/")}（对象身份/形态/工具版本/判据版本/环境/范围）六要素与本次完全一致。`);
      }
      if (item?.reuseReceiptRef) {
        await verifyReceiptRef(item.reuseReceiptRef, `items[${idx}].reuseReceiptRef`, itemId, root, findings, {
          requireLiveUnmocked: false,
        });
      } else if (normalizedStage === "stable-acceptance") {
        pushFinding(
          findings,
          SFT_ERROR_CODES.PLAN_INVALID,
          itemId,
          `稳定业务验收阶段下复用条目 "${itemId}" 必须提供指向原真实通过收据的 reuseReceiptRef。`,
          { reasonCode: "reuse_receipt_required" },
        );
      }
      if (itemRequiresLive && !hasVerifiedLiveQualRef) {
        if (!liveQualRes.checked) {
          pushFinding(
            findings,
            SFT_ERROR_CODES.LIVE_QUALIFICATION_REQUIRED,
            itemId,
            `条目 "${itemId}" 声明了 requiresLiveQualification: true，在缺少经磁盘核验通过的 liveQualificationRef 真机收据前，严禁设为 reuse 复用。`,
            { reasonCode: "live_qualification_required" },
          );
        }
      }
    } else if (disposition === "policy-accept") {
      if (typeof item?.policy?.name !== "string" || item.policy.name.trim() === "" || typeof item?.policy?.publicCoverage !== "string" || item.policy.publicCoverage.trim() === "") {
        pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, itemId, `条目 "${itemId}" 按版本政策接受时，必须注明非空的 policy.name 与公开覆盖范围 policy.publicCoverage。`);
      }
      const policyAuth = item?.policy?.authorizedBy ?? item?.approvedBy;
      if (policyAuth !== undefined) {
        if (isSelfExemption(policyAuth, item?.criterionHolder)) {
          pushFinding(
            findings,
            SFT_ERROR_CODES.SELF_EXEMPTION_FORBIDDEN,
            itemId,
            `条目 "${itemId}" 的政策豁免签字人 "${String(policyAuth ?? "")}" 属于自签字或为空（禁止由 "agent"、"self" 或判据持有方自行豁免）。`,
            { reasonCode: "self_exemption_forbidden" },
          );
        }
      } else if (itemCriteria.size > 0 || isLifecycleDimItem || normalizedStage === "stable-acceptance") {
        pushFinding(
          findings,
          SFT_ERROR_CODES.SELF_EXEMPTION_FORBIDDEN,
          itemId,
          `条目 "${itemId}" 使用 policy-accept 豁免验收条件、L0/L1 生命周期维度或处于稳定业务验收阶段时，必须提供独立的非自签字 policy.authorizedBy。`,
          { reasonCode: "self_exemption_forbidden" },
        );
      }
      if (itemRequiresLive && !hasVerifiedLiveQualRef) {
        pushFinding(
          findings,
          SFT_ERROR_CODES.LIVE_QUALIFICATION_REQUIRED,
          itemId,
          `条目 "${itemId}" 涉及必须真机首测的能力（requiresLiveQualification: true），不能在缺少 liveQualificationRef 时仅以政策接受放行。`,
          { reasonCode: "live_qualification_required" },
        );
      }
    } else if (disposition === "not-applicable") {
      if (typeof item?.notApplicable?.authorizedBy !== "string" || item.notApplicable.authorizedBy.trim() === "" || typeof item?.notApplicable?.reason !== "string" || item.notApplicable.reason.trim() === "") {
        pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, itemId, `条目 "${itemId}" 标记为不适用时，必须记录原要求持有方 notApplicable.authorizedBy 与范围依据 reason。`);
      } else if (isSelfExemption(item.notApplicable.authorizedBy, item?.criterionHolder)) {
        pushFinding(
          findings,
          SFT_ERROR_CODES.SELF_EXEMPTION_FORBIDDEN,
          itemId,
          `条目 "${itemId}" 的 notApplicable.authorizedBy="${item.notApplicable.authorizedBy}" 属于自签字豁免（禁止为 "agent"、"self" 或与 criterionHolder 相同）。`,
          { reasonCode: "self_exemption_forbidden" },
        );
      }
    } else if (disposition === "explicitly_skipped") {
      if (item?.optional !== true || !item?.approvedBy || !item?.applicabilityBoundary) {
        pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, itemId, `条目 "${itemId}" 申请本轮显式跳过时，必须为可选测试（optional: true）并注明 approvedBy 与适用边界 applicabilityBoundary。`);
      }
      if (itemRequiresLive && !hasVerifiedLiveQualRef) {
        if (!liveQualRes.checked) {
          pushFinding(
            findings,
            SFT_ERROR_CODES.LIVE_QUALIFICATION_REQUIRED,
            itemId,
            `条目 "${itemId}" 声明了 requiresLiveQualification: true，在零历史真机合格收据（liveQualificationRef）前，严禁设为 explicitly_skipped 跳过。`,
            { reasonCode: "live_qualification_required" },
          );
        }
      }
    }

    if (disposition === "uncovered" || disposition === "historical-read") {
      uncoveredIds.push(itemId);
    } else if (disposition !== "explicitly_skipped") {
      const depth = classifyItemBehaviorDepth(item, layer, disposition, {
        hasStubBoundary,
        hasStubSignature,
        hasVerifiedSealedReplay,
      });
      if (isLifecycleDimItem) {
        const qualifiesForLifecycle =
          disposition === "not-applicable" ||
          disposition === "policy-accept" ||
          (lowerLayer !== "ux-cognitive" && depth !== "mock" && (normalizedStage !== "stable-acceptance" || depth === "direct"));
        if (qualifiesForLifecycle) {
          lifecycleDimensions[item.lifecycleDimension].push({ id: itemId, disposition, layer: layer ?? "unspecified", depth });
        }
      }
      const isLiveExecution = disposition === "execute" && isPureUnmockedLiveExecution;
      for (const acId of itemCriteria) {
        coveredCriteriaSet.add(acId);
        const list = criteriaItemMap.get(acId) ?? [];
        list.push({
          id: itemId,
          layer: layer ?? "unspecified",
          disposition,
          depth,
          hasVerifiedLiveQualRef,
          isLiveExecution,
        });
        criteriaItemMap.set(acId, list);
      }
    }
  }

  if (planInput.firstBaseline === true && (!hasNormalBaseline || !hasRiskFailureBaseline)) {
    pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, null, "首次建立基线（firstBaseline: true）时，必须至少安排一条代表性正常路径（workflowRole: normal）和一条风险失败路径（workflowRole: risk-failure）为本次执行。");
  }

  if (planInput.targetProductKind === "end-user-human") {
    for (const dim of ["L0", "L1"]) {
      if (lifecycleDimensions[dim].length === 0) {
        const desc = dim === "L0" ? "Day-0 冷启动供应链（安装产物、CLI 与工作流插件闭包）" : "Day-1 首次运行显性引导与锚点双射";
        pushFinding(
          findings,
          SFT_ERROR_CODES.PLAN_INVALID,
          null,
          `面向终端人类产品（targetProductKind: "end-user-human"）必须在测试计划中显式覆盖 ${dim} 维度（${desc}），或经独立授权标为 not-applicable 并注明理由。`,
          { lifecycleDimension: dim, reasonCode: "missing_l0_l1_dimension" },
        );
      }
    }
  }

  const uncoveredCriteria = [];
  const directBehaviorCriteria = [];
  const exemptedCriteria = [];
  const mockOnlyCriteria = [];
  const indirectOnlyCriteria = [];
  const acceptanceCriteriaCoverage = [];

  for (const crit of normalizedCriteria) {
    const coveringItems = criteriaItemMap.get(crit.id) ?? [];
    if (coveringItems.length === 0) {
      uncoveredCriteria.push(crit.id);
      acceptanceCriteriaCoverage.push({ id: crit.id, description: crit.description, status: "uncovered", coveringItemIds: [] });
      continue;
    }
    const hasDirect = coveringItems.some((c) => c.depth === "direct");
    const hasExempted = coveringItems.some((c) => c.depth === "exempted");
    const hasIndirect = coveringItems.some((c) => c.depth === "indirect");
    const coveringItemIds = coveringItems.map((c) => c.id);
    const labelSummary = coveringItems.map((c) => `${c.id}[${c.layer}]`).join(", ");

    if (crit.requiresLiveQualification === true) {
      const hasLiveSupport = coveringItems.some(
        (c) => c.hasVerifiedLiveQualRef || (c.isLiveExecution && c.depth !== "mock") || c.disposition === "not-applicable",
      );
      if (!hasLiveSupport) {
        pushFinding(
          findings,
          SFT_ERROR_CODES.LIVE_QUALIFICATION_REQUIRED,
          null,
          `验收条件 "${crit.id}" 要求真机首测资格（requiresLiveQualification: true），但关联测试条目（${labelSummary}）均未直连真机或未绑定经核验的 liveQualificationRef。`,
          { criterionId: crit.id, reasonCode: "live_qualification_required" },
        );
      }
    }

    if (hasDirect) {
      directBehaviorCriteria.push(crit.id);
      acceptanceCriteriaCoverage.push({
        id: crit.id,
        description: crit.description,
        status: "direct",
        coveringItemIds,
      });
    } else if (hasExempted) {
      exemptedCriteria.push(crit.id);
      acceptanceCriteriaCoverage.push({
        id: crit.id,
        description: crit.description,
        status: "exempted",
        coveringItemIds,
      });
    } else if (!hasIndirect) {
      mockOnlyCriteria.push(crit.id);
      acceptanceCriteriaCoverage.push({ id: crit.id, description: crit.description, status: "mock-only", coveringItemIds });
      const baseMsg = `验收条件 "${crit.id}" 当前仅由纯替身/模拟测试（${labelSummary}）覆盖，尚未验证真实用户可见行为；请至少补充一条 integration / e2e / cli-smoke / direct-behavior 层用例，或为真实行为用例标注 verificationDepth: "direct"。`;
      if (effectiveStrict || crit.requireDirectBehavior === true) {
        pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, null, baseMsg, { criterionId: crit.id, reasonCode: "mock_only_coverage" });
      } else {
        warnings.push({
          code: "SFT_AC_BEHAVIOR_WARNING",
          criterionId: crit.id,
          reasonCode: "mock_only_coverage",
          message: `${baseMsg}（传入 --strict-ac-behavior 或进入 stable-acceptance 阶段将直接阻断）`,
        });
      }
    } else {
      indirectOnlyCriteria.push(crit.id);
      acceptanceCriteriaCoverage.push({ id: crit.id, description: crit.description, status: "indirect-only", coveringItemIds });
      const baseMsg = `验收条件 "${crit.id}" 当前仅由模块单测层（${labelSummary}）覆盖，缺少直接行为层（integration / e2e / cli-smoke / direct-behavior 或 verificationDepth: "direct"）验证。`;
      if ((effectiveStrict && crit.requireDirectBehavior !== false) || crit.requireDirectBehavior === true) {
        pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, null, baseMsg, { criterionId: crit.id, reasonCode: "missing_direct_behavior" });
      } else if (crit.requireDirectBehavior !== false) {
        warnings.push({
          code: "SFT_AC_BEHAVIOR_WARNING",
          criterionId: crit.id,
          reasonCode: "missing_direct_behavior",
          message: `${baseMsg}（传入 --strict-ac-behavior 或设置 requireDirectBehavior: true 可升级为硬阻断）`,
        });
      }
    }
  }

  if (uncoveredCriteria.length > 0) {
    pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, null, `以下验收条件尚未绑定有效的执行、复用或独立授权豁免条目：${uncoveredCriteria.join(", ")}。`, { uncoveredCriteria });
  }
  if (normalizedStage === "stable-acceptance" && uncoveredIds.length > 0) {
    pushFinding(findings, SFT_ERROR_CODES.PLAN_INVALID, null, `稳定业务验收阶段不允许保留未覆盖或纯历史读取项（当前未决：${uncoveredIds.join(", ")}）。`, { uncoveredIds });
  }

  const valid = findings.length === 0;
  return {
    valid,
    readyToRun: valid && uncoveredCriteria.length === 0,
    stage: normalizedStage,
    strictAcBehavior: effectiveStrict,
    methodRevision: planInput.methodRevision ?? null,
    layerCoverage,
    lifecycleDimensions,
    coveredCriteria: [...coveredCriteriaSet].sort(),
    uncoveredCriteria,
    directBehaviorCriteria: [...directBehaviorCriteria].sort(),
    exemptedCriteria: [...exemptedCriteria].sort(),
    mockOnlyCriteria: [...mockOnlyCriteria].sort(),
    indirectOnlyCriteria: [...indirectOnlyCriteria].sort(),
    acceptanceCriteriaCoverage,
    uncoveredIds,
    warnings,
    findings,
    planDigest: sha256Hex(JSON.stringify(planInput)),
  };
}
