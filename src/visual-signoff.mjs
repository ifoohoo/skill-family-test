// @feature TST002 @scenario S-003
// 终版前端代码哈希绑定与双主题多视口全路由无遮罩视觉签收门禁（sft visual-signoff）。

import { lstat, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readFileStrict } from "skill-family-harness-node";
import { createSftError, SFT_ERROR_CODES } from "./errors.mjs";
import {
  normalizeRelativePath,
  readContainedBytesAndDigest,
  readExternalBytesStrict,
  sha256Hex,
} from "./fs-utils.mjs";
import { validateContractByDefinition } from "./schema-validator.mjs";

export const VISUAL_SIGNOFF_RECEIPT_KIND = "skill-family-test.visual-signoff-receipt";

const UI_SOURCE_EXTENSIONS = new Set([".mjs", ".js", ".ts", ".jsx", ".tsx", ".css", ".html"]);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MTIME_TOLERANCE_MS = 2000;

function pushFinding(findings, code, message, extra = {}) {
  findings.push({ code, message, ...extra });
}

async function resolveTargetPathInsideRoot(rootAbs, relPath, label) {
  let current = rootAbs;
  const segments = relPath.split("/");
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]);
    const st = await lstat(current).catch((err) => {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        throw createSftError(
          SFT_ERROR_CODES.IO_CONTAINMENT,
          `${label} 路径 "${relPath}" 不存在或父级不是目录。`,
          { field: label, path: relPath, reason: "missing" },
        );
      }
      throw err;
    });
    if (st.isSymbolicLink()) {
      throw createSftError(
        SFT_ERROR_CODES.IO_CONTAINMENT,
        `${label} 路径 "${relPath}" 包含符号链接（位于 "${segments.slice(0, i + 1).join("/")}"），禁止越界读取。`,
        { field: label, path: relPath, reason: "symlink" },
      );
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !st.isDirectory()) {
      throw createSftError(
        SFT_ERROR_CODES.IO_CONTAINMENT,
        `${label} 路径 "${relPath}" 的父级组件不是目录。`,
        { field: label, path: relPath, reason: "invalid-parent" },
      );
    }
    if (isLast) {
      return { absPath: current, st };
    }
  }
  return { absPath: current, st: await lstat(current) };
}

async function collectFilesFromDir(rootAbs, relDir, collected) {
  const absDir = path.join(rootAbs, relDir);
  const entries = await readdir(absDir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const childRel = `${relDir}/${entry.name}`;
    const childAbs = path.join(rootAbs, childRel);
    const st = await lstat(childAbs);
    if (st.isSymbolicLink()) {
      throw createSftError(
        SFT_ERROR_CODES.IO_CONTAINMENT,
        `uiSourcePaths 目录 "${relDir}" 内包含符号链接 "${childRel}"，禁止通过软链接收集源码摘要。`,
        { path: childRel, reason: "symlink" },
      );
    }
    if (st.isDirectory()) {
      await collectFilesFromDir(rootAbs, childRel, collected);
    } else if (st.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (UI_SOURCE_EXTENSIONS.has(ext)) {
        collected.add(childRel);
      }
    }
  }
}

async function computeUiSourceState(rootAbs, uiSourcePaths) {
  const collected = new Set();
  for (const rawPath of uiSourcePaths) {
    const relPath = normalizeRelativePath(rawPath, "uiSourcePaths");
    const { st } = await resolveTargetPathInsideRoot(rootAbs, relPath, "uiSourcePaths");
    if (st.isDirectory()) {
      await collectFilesFromDir(rootAbs, relPath, collected);
    } else if (st.isFile()) {
      collected.add(relPath);
    } else {
      throw createSftError(
        SFT_ERROR_CODES.IO_CONTAINMENT,
        `uiSourcePaths 路径 "${relPath}" 既不是普通文件也不是目录。`,
        { path: relPath, reason: "not-regular-file" },
      );
    }
  }

  const sortedPaths = [...collected].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const fileRecords = [];
  let maxSourceMtimeMs = 0;
  for (const relPath of sortedPaths) {
    const strict = await readFileStrict(rootAbs, relPath);
    const fileStat = await stat(path.join(rootAbs, relPath));
    if (fileStat.mtimeMs > maxSourceMtimeMs) {
      maxSourceMtimeMs = fileStat.mtimeMs;
    }
    fileRecords.push({ relPath, sha256: strict.sha256, mtimeMs: fileStat.mtimeMs });
  }
  const actualUiSourceDigest = sha256Hex(fileRecords.map((r) => `${r.relPath}:${r.sha256}`).join("\n"));
  return { actualUiSourceDigest, fileRecords, maxSourceMtimeMs };
}

async function readScreenshotBytes(rootAbs, rawScreenshotPath, label) {
  if (typeof rawScreenshotPath !== "string" || rawScreenshotPath.trim() === "" || rawScreenshotPath.includes("\0")) {
    throw createSftError(
      SFT_ERROR_CODES.IO_CONTAINMENT,
      `${label} 路径不能为空或包含空字节。`,
      { field: label, path: rawScreenshotPath },
    );
  }
  if (path.isAbsolute(rawScreenshotPath)) {
    const normalized = rawScreenshotPath.replace(/\\/g, "/");
    if (/(?:^|\/)\.\.(?:\/|$)/.test(normalized)) {
      throw createSftError(
        SFT_ERROR_CODES.IO_CONTAINMENT,
        `${label} 绝对路径 "${rawScreenshotPath}" 不得包含上级目录跳转 ".."。`,
        { field: label, path: rawScreenshotPath },
      );
    }
    return readExternalBytesStrict(rawScreenshotPath, label);
  }
  return readContainedBytesAndDigest(rootAbs, rawScreenshotPath, label);
}

function parsePngIhdr(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 24) return null;
  if (!bytes.subarray(0, 8).equals(PNG_MAGIC)) return null;
  if (bytes.toString("ascii", 12, 16) !== "IHDR") return null;
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
  };
}

function doesPngMatchViewport(width, height, vpWidth, vpHeight) {
  return (
    (width === vpWidth && height === vpHeight) ||
    (width === vpWidth * 2 && height === vpHeight * 2) ||
    (width === vpWidth * 3 && height === vpHeight * 3)
  );
}

export async function verifyVisualSignoff(input, { root, requireExpectedDigest = false } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw createSftError(SFT_ERROR_CODES.VISUAL_SIGNOFF_INVALID, "视觉签收输入必须是 JSON 对象。");
  }
  if (!root || typeof root !== "string" || root.trim() === "") {
    throw createSftError(
      SFT_ERROR_CODES.INVALID_ARGS,
      "visual-signoff 必须传入 --root <项目根目录> 以实时计算前端源码摘要并核验截图原件。",
    );
  }
  const rootAbs = await realpath(path.resolve(root)).catch(() => null);
  if (!rootAbs) {
    throw createSftError(
      SFT_ERROR_CODES.IO_CONTAINMENT,
      `指定的项目根目录 "${root}" 不存在或无法访问；请核对 --root 参数。`,
      { root },
    );
  }
  const rootStat = await lstat(rootAbs);
  if (!rootStat.isDirectory()) {
    throw createSftError(
      SFT_ERROR_CODES.IO_CONTAINMENT,
      `指定的项目根目录 "${root}" 不是目录。`,
      { root },
    );
  }

  const findings = [];
  const schemaCheck = validateContractByDefinition("visualSignoffInput", input);
  if (!schemaCheck.valid) {
    for (const err of schemaCheck.errors) {
      pushFinding(findings, SFT_ERROR_CODES.VISUAL_SIGNOFF_INVALID, `视觉签收契约校验失败：${err.message}。`, {
        schemaKeyword: err.keyword,
        instancePath: err.instancePath,
      });
    }
  }

  const uiSourcePaths = Array.isArray(input.uiSourcePaths) ? input.uiSourcePaths : [];
  let sourceState = { actualUiSourceDigest: sha256Hex(""), fileRecords: [], maxSourceMtimeMs: 0 };
  if (uiSourcePaths.length > 0) {
    sourceState = await computeUiSourceState(rootAbs, uiSourcePaths);
    if (sourceState.fileRecords.length === 0) {
      pushFinding(
        findings,
        SFT_ERROR_CODES.VISUAL_SIGNOFF_INVALID,
        "uiSourcePaths 未收集到任何有效前端源码或样式文件（支持 .mjs/.js/.ts/.jsx/.tsx/.css/.html）。",
      );
    }
  }

  const mustRequireExpectedDigest =
    Boolean(requireExpectedDigest) || input.deliveryStage === "stable-acceptance";
  if (
    mustRequireExpectedDigest &&
    (typeof input.expectedUiSourceDigest !== "string" || input.expectedUiSourceDigest.trim() === "")
  ) {
    pushFinding(
      findings,
      SFT_ERROR_CODES.VISUAL_SIGNOFF_INVALID,
      "在 stable-acceptance 阶段或启用 --require-expected-digest 时，必须提供非空的 expectedUiSourceDigest（64 位十六进制 SHA-256），禁止省略前端源码摘要绑定。",
      {
        reasonCode: "expected_ui_source_digest_required",
        deliveryStage: input.deliveryStage ?? null,
      },
    );
  }

  if (
    typeof input.expectedUiSourceDigest === "string" &&
    input.expectedUiSourceDigest !== sourceState.actualUiSourceDigest
  ) {
    pushFinding(
      findings,
      SFT_ERROR_CODES.VISUAL_SIGNOFF_STALE,
      `前端源码摘要已漂移（期望 ${input.expectedUiSourceDigest}，实时计算 ${sourceState.actualUiSourceDigest}），旧视觉签收已自动作废，必须重截全套截图并重新签收。`,
      {
        reasonCode: "ui_source_digest_mismatch",
        expectedUiSourceDigest: input.expectedUiSourceDigest,
        actualUiSourceDigest: sourceState.actualUiSourceDigest,
      },
    );
  }

  const matrix = input.matrix && typeof input.matrix === "object" ? input.matrix : { themes: [], viewports: [], routes: [] };
  const themes = Array.isArray(matrix.themes) ? matrix.themes : [];
  const viewports = Array.isArray(matrix.viewports) ? matrix.viewports : [];
  const routes = Array.isArray(matrix.routes) ? matrix.routes : [];
  const routesByViewport =
    matrix.routesByViewport && typeof matrix.routesByViewport === "object" && !Array.isArray(matrix.routesByViewport)
      ? matrix.routesByViewport
      : null;
  const frames = Array.isArray(input.frames) ? input.frames : [];

  const coveredMatrixKeys = new Set(
    frames
      .filter((f) => f && typeof f === "object")
      .map((f) => `${String(f.theme ?? "")}\0${String(f.viewport ?? "")}\0${String(f.route ?? "")}`),
  );
  const missingCombinations = [];
  for (const theme of themes) {
    for (const viewport of viewports) {
      const expectedRoutes = Array.isArray(routesByViewport?.[viewport]) ? routesByViewport[viewport] : routes;
      for (const route of expectedRoutes) {
        const key = `${theme}\0${viewport}\0${route}`;
        if (!coveredMatrixKeys.has(key)) {
          missingCombinations.push(`${theme} / ${viewport} / ${route}`);
        }
      }
    }
  }
  if (missingCombinations.length > 0) {
    pushFinding(
      findings,
      SFT_ERROR_CODES.VISUAL_MATRIX_INCOMPLETE,
      `视觉签收矩阵覆盖不完整，缺少 ${missingCombinations.length} 个主题/视口/路由组合截图：${missingCombinations.join("；")}。`,
      { reasonCode: "matrix_incomplete", missingCombinations },
    );
  }

  const verifiedFrames = [];
  const seenShaByThemeViewport = new Map();
  for (const [idx, frame] of frames.entries()) {
    const stateId = typeof frame?.stateId === "string" && frame.stateId.trim() ? frame.stateId.trim() : `frames[${idx}]`;
    const vpMatch = /^([1-9]\d*)x([1-9]\d*)$/.exec(String(frame?.viewport ?? ""));
    if (!vpMatch) {
      pushFinding(findings, SFT_ERROR_CODES.VISUAL_SIGNOFF_INVALID, `帧 "${stateId}" 的 viewport="${String(frame?.viewport ?? "")}" 格式无效（需形如 "1440x900"）。`, { frameId: stateId });
      continue;
    }
    const vpWidth = Number(vpMatch[1]);
    const vpHeight = Number(vpMatch[2]);

    let loaded;
    try {
      loaded = await readScreenshotBytes(rootAbs, frame?.screenshotPath, `frames[${idx}].screenshotPath`);
    } catch (err) {
      pushFinding(findings, err.code ?? SFT_ERROR_CODES.IO_CONTAINMENT, `帧 "${stateId}" 截图读取失败：${err.message}`, {
        frameId: stateId,
        ...(err.details ?? {}),
      });
      continue;
    }

    const ihdr = parsePngIhdr(loaded.bytes);
    if (!ihdr) {
      pushFinding(findings, SFT_ERROR_CODES.VISUAL_SIGNOFF_INVALID, `帧 "${stateId}"（"${frame.screenshotPath}"）不是合法的非空 PNG 图像（缺少 PNG 魔数或 IHDR 头）。`, {
        frameId: stateId,
        path: frame.screenshotPath,
      });
    } else if (!doesPngMatchViewport(ihdr.width, ihdr.height, vpWidth, vpHeight)) {
      pushFinding(
        findings,
        SFT_ERROR_CODES.VISUAL_SIGNOFF_INVALID,
        `帧 "${stateId}" 截图实际尺寸 ${ihdr.width}x${ihdr.height} 与声明视口 ${frame.viewport} 不一致。`,
        { frameId: stateId, width: ihdr.width, height: ihdr.height, viewport: frame.viewport },
      );
    }

    if (loaded.sha256 !== frame?.screenshotSha256) {
      pushFinding(
        findings,
        SFT_ERROR_CODES.DIGEST_TAMPERED,
        `帧 "${stateId}"（"${frame.screenshotPath}"）磁盘实际 SHA-256 与声明的 screenshotSha256 不一致，禁止使用已篡改或过期截图。`,
        { frameId: stateId, expectedSha256: frame?.screenshotSha256, actualSha256: loaded.sha256 },
      );
    }

    const dupKey = `${String(frame?.theme ?? "")}\0${String(frame?.viewport ?? "")}::${loaded.sha256}`;
    if (seenShaByThemeViewport.has(dupKey)) {
      const prevStateId = seenShaByThemeViewport.get(dupKey);
      if (prevStateId !== stateId) {
        pushFinding(
          findings,
          SFT_ERROR_CODES.VISUAL_SIGNOFF_INVALID,
          `帧 "${stateId}" 与帧 "${prevStateId}" 在同一主题/视口（${String(frame?.theme ?? "")}/${String(frame?.viewport ?? "")}）下的 screenshotSha256 完全相同（${loaded.sha256}），疑似弹层未展开、路由未切换或重复复用截图，禁止签收。`,
          {
            reasonCode: "duplicate_frame_screenshot",
            frameId: stateId,
            duplicateOfFrameId: prevStateId,
            screenshotSha256: loaded.sha256,
          },
        );
      }
    } else {
      seenShaByThemeViewport.set(dupKey, stateId);
    }

    if (frame?.masked !== false) {
      pushFinding(
        findings,
        SFT_ERROR_CODES.VISUAL_SIGNOFF_INVALID,
        `帧 "${stateId}" 的 masked 为 ${String(frame?.masked)}；终版视觉签收必须无任何遮罩层，严禁带遮罩通过。`,
        { frameId: stateId },
      );
    }
    if (frame?.geometryViolations !== 0) {
      pushFinding(
        findings,
        SFT_ERROR_CODES.VISUAL_SIGNOFF_INVALID,
        `帧 "${stateId}" 仍存在 ${String(frame?.geometryViolations)} 项几何边界违规（如贴边、溢出或切字），必须清零后才能签收。`,
        { frameId: stateId, geometryViolations: frame?.geometryViolations },
      );
    }
    const semanticExposureViolations = frame?.semanticExposureViolations ?? 0;
    if (typeof semanticExposureViolations === "number" && semanticExposureViolations > 0) {
      pushFinding(
        findings,
        SFT_ERROR_CODES.VISUAL_SIGNOFF_INVALID,
        `帧 "${stateId}" 仍存在 ${semanticExposureViolations} 项主视觉语义裸露违规（G17）：主视觉列表、标签或卡片直接暴露了原始内部 ID、原始文件路径或原始元数据，未解析为业务名称与改动因果摘要（刻意的 [data-disambig="1"] 重名消歧后缀、悬停 title 提示与 <details> 诊断折叠块除外）。`,
        {
          reasonCode: "frame_semantic_exposure_violations",
          frameId: stateId,
          semanticExposureViolations,
        },
      );
    }
    const htmlAddressingViolations = frame?.htmlAddressingViolations ?? 0;
    if (typeof htmlAddressingViolations === "number" && htmlAddressingViolations > 0) {
      pushFinding(
        findings,
        SFT_ERROR_CODES.VISUAL_SIGNOFF_INVALID,
        `帧 "${stateId}" 仍存在 ${htmlAddressingViolations} 项 HTML 机器寻址缺失违规（G17）：实体行或卡片剥离了确定性机器寻址所需的 HTML data-* 标识属性，必须保留 data-* ID 以支撑精准定位。`,
        {
          reasonCode: "frame_html_addressing_missing",
          frameId: stateId,
          htmlAddressingViolations,
        },
      );
    }
    const validObservations = Array.isArray(frame?.observations)
      ? frame.observations.filter((obs) => typeof obs === "string" && obs.trim() !== "")
      : [];
    if (validObservations.length < 1) {
      pushFinding(
        findings,
        SFT_ERROR_CODES.VISUAL_SIGNOFF_INVALID,
        `帧 "${stateId}" 缺少至少 1 条具体的视觉核查观察记录（observations），禁止空填签收。`,
        { frameId: stateId },
      );
    }

    if (frame?.capturedAt !== undefined) {
      const capturedMs = Date.parse(frame.capturedAt);
      if (!Number.isFinite(capturedMs)) {
        pushFinding(
          findings,
          SFT_ERROR_CODES.VISUAL_SIGNOFF_INVALID,
          `帧 "${stateId}" 的 capturedAt="${String(frame.capturedAt)}" 不是合法时间戳。`,
          { frameId: stateId },
        );
      } else if (sourceState.maxSourceMtimeMs > capturedMs + MTIME_TOLERANCE_MS) {
        pushFinding(
          findings,
          SFT_ERROR_CODES.VISUAL_SIGNOFF_STALE,
          `前端源码修改时间晚于帧 "${stateId}" 的截图时间（capturedAt=${frame.capturedAt}），旧截图签收已自动作废，请重新截帧并签收。`,
          {
            reasonCode: "source_modified_after_capture",
            frameId: stateId,
            capturedAt: frame.capturedAt,
          },
        );
      }
    }

    if (ihdr) {
      verifiedFrames.push({
        stateId,
        theme: frame.theme,
        viewport: frame.viewport,
        route: frame.route,
        screenshotPath: frame.screenshotPath,
        screenshotSha256: loaded.sha256,
        width: ihdr.width,
        height: ihdr.height,
        semanticExposureViolations:
          Number.isInteger(semanticExposureViolations) && semanticExposureViolations >= 0
            ? semanticExposureViolations
            : 0,
        htmlAddressingViolations:
          Number.isInteger(htmlAddressingViolations) && htmlAddressingViolations >= 0
            ? htmlAddressingViolations
            : 0,
      });
    }
  }

  const probes = Array.isArray(input.domTruthProbes) ? input.domTruthProbes : [];
  if (probes.length < 3) {
    pushFinding(
      findings,
      SFT_ERROR_CODES.VISUAL_SIGNOFF_INVALID,
      `domTruthProbes 仅提供 ${probes.length} 条；至少需要 3 条 DOM 计算值真值对齐探针，防止不看图空填签收。`,
      { probeCount: probes.length },
    );
  }
  for (const [pIdx, probe] of probes.entries()) {
    if (!probe || typeof probe !== "object") continue;
    if (!isDeepStrictEqual(probe.expectedValue, probe.observedValue)) {
      pushFinding(
        findings,
        SFT_ERROR_CODES.VISUAL_SIGNOFF_INVALID,
        `DOM 真值探针[${pIdx}]（frameId=${String(probe.frameId ?? "")}，metric=${String(probe.selectorOrMetric ?? "")}）期望值 ${JSON.stringify(probe.expectedValue)} 与实测值 ${JSON.stringify(probe.observedValue)} 不一致。`,
        { probeIndex: pIdx, frameId: probe.frameId, selectorOrMetric: probe.selectorOrMetric },
      );
    }
  }

  const ok = findings.length === 0;
  const receiptBody = {
    schemaVersion: 1,
    kind: VISUAL_SIGNOFF_RECEIPT_KIND,
    ok,
    actualUiSourceDigest: sourceState.actualUiSourceDigest,
    expectedUiSourceDigest: input.expectedUiSourceDigest ?? null,
    matrix: {
      themes,
      viewports,
      routes,
      ...(routesByViewport ? { routesByViewport } : {}),
    },
    frameCount: frames.length,
    probeCount: probes.length,
    verifiedFrames,
    findings,
    verifiedAt: new Date().toISOString(),
  };
  return {
    ...receiptBody,
    receiptDigest: sha256Hex(JSON.stringify(receiptBody)),
  };
}
