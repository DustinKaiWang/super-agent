import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GoalDetail, GoalEvent, GoalHandoverSnapshot } from '@super-agent/protocol';
import { sanitizeFileName, sanitizeScope } from '../uploads-store.js';
import {
  GOAL_REFERENCE_BLOCK_HEADING,
  renderGoalReferencesBlock,
} from '../prompt-composer.js';

export interface PlanVersionResult {
  version: number;
  path: string;
}

export interface HandoverFilesResult {
  seq: number;
  jsonPath: string;
  mdPath: string;
}

const SUBDIR_PLAN_HISTORY = 'plan-history';
const SUBDIR_HANDOVERS = 'handovers';
const SUBDIR_EVIDENCE = 'evidence';
const SUBDIR_REPORTS = 'reports';
/** Marker file: an Agent/Runner authored `reports/report.md` by hand (never auto-overwritten). */
const AGENT_REPORT_MARKER = '.agent-authored';
const PLAN_FILE_NAME = 'plan.md';
const SUBDIR_REPORT_ASSETS = 'assets';
export const SUBDIR_REFERENCES = 'references';
/** Max size of a reference uploaded through `POST /api/goals/:id/references/upload`. */
export const MAX_GOAL_REFERENCE_UPLOAD_BYTES = 30 * 1024 * 1024;

/**
 * Extensions accepted for uploaded Goal reference files. Whitelist (never a
 * blacklist) so executables/scripts such as `.exe/.bat/.cmd/.ps1/.sh/.dll`
 * are always rejected, while images, documents, HTML and common data/code
 * files remain attachable.
 */
export const GOAL_REFERENCE_ALLOWED_EXTENSIONS = new Set([
  // images
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.svg',
  // documents / data
  '.pdf', '.md', '.txt', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.csv', '.rtf', '.json', '.yaml', '.yml', '.xml', '.sql', '.log',
  // web / source
  '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vue',
  '.py', '.java', '.go', '.rs', '.rb', '.c', '.h', '.cpp', '.hpp',
]);

export function isAllowedGoalReferenceFileName(fileName: string): boolean {
  const ext = path.extname((fileName ?? '').trim()).toLowerCase();
  return Boolean(ext) && GOAL_REFERENCE_ALLOWED_EXTENSIONS.has(ext);
}

/**
 * Normalize a user/agent-supplied local artifact path:
 *  - `file:///D:/foo%20bar.png` → `D:/foo bar.png` (percent-decoded, drive restored);
 *  - `file:///tmp/a%20b.png` → `/tmp/a b.png`;
 *  - backslashes are normalized to `/`;
 *  - non-local `file://host/...` (UNC/SMB) and NUL bytes yield `null`.
 */
export function normalizeLocalArtifactPath(rawPath: string): string | null {
  let raw = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!raw || raw.includes('\u0000')) return null;
  if (/^file:\/\//i.test(raw)) {
    if (!/^file:\/\/\//i.test(raw)) return null;
    let rest = raw.slice('file://'.length);
    const hashIdx = rest.indexOf('#');
    if (hashIdx !== -1) rest = rest.slice(0, hashIdx);
    const queryIdx = rest.indexOf('?');
    if (queryIdx !== -1) rest = rest.slice(0, queryIdx);
    let decoded: string;
    try {
      decoded = decodeURIComponent(rest);
    } catch {
      return null;
    }
    if (!decoded || decoded.includes('\u0000')) return null;
    if (decoded.startsWith('\\\\') || decoded.startsWith('//')) return null;
    if (/^\/[A-Za-z]:(?:[\\/]|$)/.test(decoded)) decoded = decoded.slice(1);
    raw = decoded;
  }
  raw = raw.replace(/\\/g, '/').trim();
  return raw || null;
}

export function isAbsoluteLocalArtifactPath(value: string): boolean {
  if (!value) return false;
  return value.startsWith('/') || /^[A-Za-z]:\//.test(value) || value.startsWith('//');
}

function pathCompareKey(value: string): string {
  let out = path.resolve(value).replace(/\\/g, '/');
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  if (process.platform === 'win32' || /^[A-Za-z]:\//.test(out)) out = out.toLowerCase();
  return out;
}

/** Strict containment check (no prefix collisions, no `..` escape after resolution). */
export function isPathInsideRoot(candidate: string, root: string): boolean {
  const c = pathCompareKey(candidate);
  const r = pathCompareKey(root);
  if (!r) return false;
  return c === r || c.startsWith(`${r}/`);
}

export function shortArtifactHash(value: string, length = 8): string {
  return crypto.createHash('sha1').update(value).digest('hex').slice(0, length);
}

/** Only first-level `os.tmpdir()` dirs named `super-agent*` / `sa-*` are trusted. */
const TMP_ALLOWED_DIR_PREFIXES = ['super-agent', 'sa-'];

export function listControlledTempRoots(tmpDir: string = os.tmpdir()): string[] {
  const out: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(tmpDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!TMP_ALLOWED_DIR_PREFIXES.some((prefix) => entry.name.startsWith(prefix))) continue;
    const full = path.join(tmpDir, entry.name);
    try {
      if (fs.statSync(full).isDirectory()) out.push(path.resolve(full));
    } catch {
      // vanished between readdir and stat — skip
    }
  }
  return out;
}

/**
 * Safe relative path check: forbids absolute paths, drive letters, empty
 * segments, `.` / `..` traversal, colons and NUL; allows multi-level relative
 * paths (`assets/sub/shot.png`). Backslashes are treated as separators.
 */
export function isSafeRelPath(relPath: string): boolean {
  if (!relPath || relPath.includes('\u0000')) return false;
  const normalized = relPath.replace(/\\/g, '/');
  if (path.isAbsolute(relPath) || /^[A-Za-z]:/.test(normalized)) return false;
  if (normalized.startsWith('/')) return false;
  const segments = normalized.split('/');
  if (segments.length === 0) return false;
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') return false;
    if (segment.includes('..') || segment.includes(':') || segment.includes('\u0000')) return false;
  }
  return true;
}

function planInline(value: string | null | undefined): string {
  return (value ?? '').replace(/\r\n?|\n/g, ' ').replace(/\s+/g, ' ').trim();
}

function renderPlanCriterion(criterion: GoalDetail['criteria'][number]): string {
  const title = planInline(criterion.title) || '未命名验收项';
  const tags = [criterion.kind, criterion.required === false ? '可选' : '必选'];
  const command = planInline(criterion.command);
  const commandFence = command.includes('`') ? '``' : '`';
  const commandPart = command ? ` — 命令：${commandFence}${command}${commandFence}` : '';
  return `- **${title}**（${tags.join('，')}）${commandPart}`;
}

/**
 * Complete plan blueprint: renders the structured Goal contract (objective,
 * non-goals, assumptions, phases, criteria) together with the execution
 * strategy body (`goal.planMd`) into one authoritative Markdown document.
 */
export function renderGoalPlanMarkdown(goal: GoalDetail): string {
  const lines: string[] = [];
  lines.push(`# ${planInline(goal.title) || '长程任务'} — 计划`, '');

  lines.push('## 目标', '', (goal.objective ?? '').trim() || '（未填写）', '');

  const nonGoals = (goal.nonGoals ?? []).map((item) => (item ?? '').trim()).filter(Boolean);
  if (nonGoals.length > 0) {
    lines.push('## 红线与非目标', '');
    for (const item of nonGoals) lines.push(`- ${item}`);
    lines.push('');
  }

  const assumptions = (goal.assumptions ?? []).map((item) => (item ?? '').trim()).filter(Boolean);
  if (assumptions.length > 0) {
    lines.push('## 前置假设', '');
    for (const item of assumptions) lines.push(`- ${item}`);
    lines.push('');
  }

  const phases = [...(goal.phases ?? [])].sort((a, b) => a.seq - b.seq);
  const criteria = [...(goal.criteria ?? [])].sort((a, b) => a.seq - b.seq);
  const phaseIds = new Set(phases.map((phase) => phase.id));

  lines.push('## 阶段拆解', '');
  if (phases.length === 0) {
    lines.push('（无阶段）', '');
  } else {
    for (const phase of phases) {
      const phaseNo = Number.isFinite(phase.seq) ? phase.seq + 1 : 1;
      lines.push(
        `### P${phaseNo}. ${planInline(phase.title) || '未命名阶段'}（门禁：${phase.gateType}）`,
        '',
      );
      const phaseObjective = (phase.objective ?? '').trim();
      if (phaseObjective) lines.push(phaseObjective, '');
      const bound = criteria.filter((criterion) => criterion.phaseId === phase.id);
      if (bound.length > 0) {
        lines.push('**阶段验收标准：**', '');
        for (const criterion of bound) lines.push(renderPlanCriterion(criterion));
        lines.push('');
      } else {
        lines.push('（暂无绑定验收标准）', '');
      }
    }
  }

  const overall = criteria.filter(
    (criterion) => !criterion.phaseId || !phaseIds.has(criterion.phaseId),
  );
  if (overall.length > 0) {
    lines.push('## 总体验收标准', '');
    for (const criterion of overall) lines.push(renderPlanCriterion(criterion));
    lines.push('');
  }

  let planBody = (goal.planMd ?? '').trim();
  if (planBody) {
    // The structured `references` list is authoritative: strip any stale
    // appended reference block from planMd and re-render it below.
    const headingIdx = planBody.indexOf(GOAL_REFERENCE_BLOCK_HEADING);
    if (headingIdx !== -1) planBody = planBody.slice(0, headingIdx).replace(/\s+$/, '');
    if (planBody) lines.push('## 执行策略', '', planBody, '');
  }
  const referencesBlock = renderGoalReferencesBlock(goal.references ?? []);
  if (referencesBlock) lines.push(referencesBlock, '');

  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return `${lines.join('\n')}\n`;
}

/**
 * Per-Goal filesystem artifact store.
 *
 * Layout: `<goalsDir>/<projectId>/<goalId>/`
 *   - `ledger.md`           — read-only projection of the Goal ledger
 *   - `plan.md`             — latest plan markdown (free-form, readable source of truth)
 *   - `plan-history/v<N>.md` — versioned plan snapshots
 *   - `handovers/handover-<seq>.{json,md}`
 *   - `evidence/...`        — criterion evidence (e.g. `baseline.json`)
 *   - `reports/...`
 *
 * `projectId` / `goalId` / file names are sanitized and every resolved path
 * is verified to stay inside the Goal directory (no `..` traversal escape).
 */
export const REPORT_ASSET_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.js': 'text/plain; charset=utf-8',
  '.mjs': 'text/plain; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
  '.yml': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json',
  '.md': 'text/markdown; charset=utf-8',
  '.pdf': 'application/pdf',
};

function reportAssetMimeType(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  return REPORT_ASSET_MIME_TYPES[ext] ?? 'application/octet-stream';
}
export class GoalFileStore {
  private readonly root: string;

  constructor(goalsDir: string) {
    this.root = path.resolve(goalsDir);
  }

  getGoalDir(projectId: string, goalId: string): string {
    return this.goalDir(projectId, goalId);
  }

  private goalDir(projectId: string, goalId: string): string {
    const projectSeg = sanitizeScope(projectId);
    const goalSeg = sanitizeScope(goalId);
    const dir = path.resolve(this.root, projectSeg, goalSeg);
    if (dir !== this.root && !dir.startsWith(this.root + path.sep)) {
      throw new Error('Resolved goal directory escapes the goals root');
    }
    return dir;
  }

  private ensureGoalLayout(projectId: string, goalId: string): string {
    const dir = this.goalDir(projectId, goalId);
    for (const sub of [
      SUBDIR_PLAN_HISTORY,
      SUBDIR_HANDOVERS,
      SUBDIR_EVIDENCE,
      SUBDIR_REPORTS,
      path.join(SUBDIR_REPORTS, SUBDIR_REPORT_ASSETS),
      SUBDIR_REFERENCES,
    ]) {
      fs.mkdirSync(path.join(dir, sub), { recursive: true });
    }
    return dir;
  }

  private atomicWrite(filePath: string, content: string | Uint8Array): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2, 8)}.tmp`;
    try {
      fs.writeFileSync(tmp, content);
      fs.renameSync(tmp, filePath);
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore tmp cleanup failure
      }
      throw err;
    }
  }

  /* ==================== LEDGER ==================== */

  syncLedgerMarkdown(detail: GoalDetail, events?: GoalEvent[]): string {
    const dir = this.ensureGoalLayout(detail.projectId, detail.id);
    const lines: string[] = [];

    lines.push(`# ${detail.title}`, '');
    lines.push(`- Goal ID: \`${detail.id}\``);
    lines.push(`- Project: \`${detail.projectId}\``);
    lines.push(`- Status: \`${detail.status}\``);
    lines.push(`- Base branch: \`${detail.baseBranch}\``);
    lines.push(`- Integration branch: \`${detail.integrationBranch}\``);
    lines.push(`- Merge policy: \`${detail.mergePolicy}\``);
    lines.push(`- Created: ${detail.createdAt}`);
    lines.push(`- Updated: ${detail.updatedAt}`);
    if (detail.pauseReason) lines.push(`- Pause reason: ${detail.pauseReason}`);
    lines.push('');

    lines.push('## Objective', '', detail.objective.trim() || '（未填写）', '');

    lines.push('## Non-Goals', '');
    if (detail.nonGoals.length === 0) lines.push('（无）');
    else for (const item of detail.nonGoals) lines.push(`- ${item}`);
    lines.push('');

    lines.push('## Assumptions', '');
    if (detail.assumptions.length === 0) lines.push('（无）');
    else for (const item of detail.assumptions) lines.push(`- ${item}`);
    lines.push('');

    if (detail.planMd.trim()) {
      lines.push('## Plan', '', detail.planMd, '');
    }

    lines.push('## Phases', '');
    if (detail.phases.length === 0) lines.push('（无）');
    else {
      for (const phase of detail.phases) {
        const bits = [`\`${phase.status}\``, `gate=${phase.gateType}`];
        if (phase.summary) bits.push(phase.summary);
        lines.push(`- **P${phase.seq + 1}. ${phase.title}** — ${bits.join(' · ')}`);
        if (phase.objective.trim()) lines.push(`  - ${phase.objective.trim()}`);
      }
    }
    lines.push('');

    lines.push('## Todos', '');
    if (detail.todos.length === 0) lines.push('（无）');
    else {
      for (const todo of detail.todos) {
        const bits = [`\`${todo.status}\``, `createdBy=${todo.createdBy}`];
        if (todo.resultSummary) bits.push(todo.resultSummary);
        lines.push(`- **T${todo.seq + 1}. ${todo.title}** — ${bits.join(' · ')}`);
      }
    }
    lines.push('');

    lines.push('## Criteria', '');
    if (detail.criteria.length === 0) lines.push('（无）');
    else {
      const renderCriterion = (criterion: GoalDetail['criteria'][number]) => {
        const required = criterion.required ? 'required' : 'optional';
        const command = criterion.command ? ` — \`${criterion.command}\`` : '';
        const evidence = criterion.evidencePath ? ` — evidence: ${criterion.evidencePath}` : '';
        lines.push(
          `- **C${criterion.seq + 1}. ${criterion.title}** — \`${criterion.status}\` (${criterion.kind}, ${required})${command}${evidence}`,
        );
      };
      const phaseById = new Map(detail.phases.map((phase) => [phase.id, phase]));
      const grouped = new Map<string, GoalDetail['criteria']>();
      for (const criterion of detail.criteria) {
        const key =
          criterion.phaseId && phaseById.has(criterion.phaseId) ? criterion.phaseId : '__overall__';
        const bucket = grouped.get(key);
        if (bucket) bucket.push(criterion);
        else grouped.set(key, [criterion]);
      }
      for (const phase of detail.phases) {
        const items = grouped.get(phase.id);
        if (!items || items.length === 0) continue;
        lines.push(`### P${phase.seq + 1}. ${phase.title} 验收标准`, '');
        for (const criterion of items) renderCriterion(criterion);
        lines.push('');
      }
      const overall = grouped.get('__overall__');
      if (overall && overall.length > 0) {
        lines.push('### 总体验收标准', '');
        for (const criterion of overall) renderCriterion(criterion);
      }
    }
    lines.push('');

    const usage = detail.usageSummary;
    lines.push('## Usage', '');
    lines.push(`- Input tokens: ${usage.totalInputTokens}`);
    lines.push(`- Output tokens: ${usage.totalOutputTokens}`);
    lines.push(`- Cache read tokens: ${usage.totalCacheReadTokens}`);
    lines.push(`- Cost (USD): ${usage.totalCostUsd === null ? 'n/a' : usage.totalCostUsd}`);
    lines.push(`- Dispatches: ${usage.dispatchCount}`);
    lines.push(
      `- Sessions: runner=${usage.runnerSessionCount}, operator=${usage.operatorSessionCount}`,
    );
    lines.push('');

    if (events && events.length > 0) {
      lines.push('## Recent Events', '');
      for (const event of events.slice(-10)) {
        lines.push(
          `- [#${event.seq}] ${event.createdAt} \`${event.kind}\` (${event.actor}): ${event.summary}`,
        );
      }
      lines.push('');
    }

    const filePath = path.join(dir, 'ledger.md');
    this.atomicWrite(filePath, lines.join('\n'));
    return filePath;
  }

  readLedgerMarkdown(projectId: string, goalId: string): string | null {
    const filePath = path.join(this.goalDir(projectId, goalId), 'ledger.md');
    try {
      return fs.readFileSync(filePath, 'utf8');
    } catch {
      return null;
    }
  }

  /* ==================== PLAN HISTORY ==================== */

  savePlanVersion(
    projectId: string,
    goalId: string,
    planMd: string,
    goal?: GoalDetail,
  ): PlanVersionResult {
    const dir = this.ensureGoalLayout(projectId, goalId);
    const historyDir = path.join(dir, SUBDIR_PLAN_HISTORY);
    let maxVersion = 0;
    for (const name of fs.readdirSync(historyDir)) {
      const match = /^v(\d+)\.md$/.exec(name);
      if (match) {
        const version = Number(match[1]);
        if (Number.isFinite(version) && version > maxVersion) maxVersion = version;
      }
    }
    const version = maxVersion + 1;
    const filePath = path.join(historyDir, `v${version}.md`);
    const document = goal ? renderGoalPlanMarkdown(goal) : planMd;
    this.atomicWrite(filePath, document);
    // Keep `<goalDir>/plan.md` as the always-current, directly readable plan.
    this.writePlanFile(projectId, goalId, document);
    return { version, path: filePath };
  }

  getPlanPath(projectId: string, goalId: string): string {
    return path.join(this.goalDir(projectId, goalId), PLAN_FILE_NAME);
  }

  /** Mirrors the latest plan into `<goalDir>/plan.md` (snapshot history stays in `plan-history/`). */
  writePlanFile(projectId: string, goalId: string, planMd: string): string {
    const dir = this.ensureGoalLayout(projectId, goalId);
    const planPath = path.resolve(dir, PLAN_FILE_NAME);
    if (!planPath.startsWith(dir + path.sep)) {
      throw new Error('Plan path escapes the goal directory');
    }
    this.atomicWrite(planPath, typeof planMd === 'string' ? planMd : String(planMd ?? ''));
    return planPath;
  }

  /** Writes the complete synthesized plan blueprint to `<goalDir>/plan.md`. */
  writeGoalPlan(projectId: string, goalId: string, goal: GoalDetail): string {
    return this.writePlanFile(projectId, goalId, renderGoalPlanMarkdown(goal));
  }

  readPlanFile(
    projectId: string,
    goalId: string,
  ): { path: string; markdown: string; updatedAt: string } | null {
    const planPath = this.getPlanPath(projectId, goalId);
    try {
      const stat = fs.statSync(planPath);
      if (!stat.isFile()) return null;
      return {
        path: planPath,
        markdown: fs.readFileSync(planPath, 'utf8'),
        updatedAt: stat.mtime.toISOString(),
      };
    } catch {
      return null;
    }
  }

  /* ==================== HANDOVERS ==================== */

  saveHandoverSnapshot(
    projectId: string,
    goalId: string,
    snapshot: GoalHandoverSnapshot,
  ): HandoverFilesResult {
    const dir = this.ensureGoalLayout(projectId, goalId);
    const handoversDir = path.join(dir, SUBDIR_HANDOVERS);
    let maxSeq = 0;
    for (const name of fs.readdirSync(handoversDir)) {
      const match = /^handover-(\d+)\.json$/.exec(name);
      if (match) {
        const seq = Number(match[1]);
        if (Number.isFinite(seq) && seq > maxSeq) maxSeq = seq;
      }
    }
    const seq = maxSeq + 1;
    const jsonPath = path.join(handoversDir, `handover-${seq}.json`);
    const mdPath = path.join(handoversDir, `handover-${seq}.md`);
    this.atomicWrite(jsonPath, JSON.stringify(snapshot, null, 2));

    const lines: string[] = [];
    lines.push(`# Goal Handover — ${snapshot.goalTitle}`, '');
    lines.push(`- Goal ID: \`${snapshot.goalId}\``);
    lines.push(`- Status: \`${snapshot.status}\``);
    lines.push(`- Generated: ${snapshot.generatedAt}`);
    if (snapshot.currentPhaseId) lines.push(`- Current phase: \`${snapshot.currentPhaseId}\``);
    lines.push('', '## Objective', '', snapshot.objective.trim() || '（未填写）', '');
    lines.push('## Tactical Summary', '', snapshot.tacticalSummary, '');
    lines.push('## Phases', '');
    if (snapshot.phaseSummaries.length === 0) lines.push('（无）');
    else {
      for (const phase of snapshot.phaseSummaries) {
        lines.push(
          `- \`${phase.status}\` ${phase.title}${phase.summary ? ` — ${phase.summary}` : ''}`,
        );
      }
    }
    lines.push('', '## Open Todos', '');
    if (snapshot.openTodos.length === 0) lines.push('（无）');
    else {
      for (const todo of snapshot.openTodos) {
        lines.push(`- \`${todo.status}\` ${todo.title}`);
      }
    }
    lines.push('', '## Criteria', '');
    if (snapshot.criteria.length === 0) lines.push('（无）');
    else {
      for (const criterion of snapshot.criteria) {
        lines.push(
          `- \`${criterion.status}\` ${criterion.title}${criterion.required ? ' (required)' : ''}`,
        );
      }
    }
    lines.push('', '## Plan', '', snapshot.planMd.trim() || '（无）', '');

    this.atomicWrite(mdPath, lines.join('\n'));
    return { seq, jsonPath, mdPath };
  }

  /* ==================== EVIDENCE ==================== */

  /** Write an evidence file into `evidence/`; returns its goal-relative path. */
  writeEvidenceFile(
    projectId: string,
    goalId: string,
    filename: string,
    content: string | Uint8Array,
  ): string {
    const dir = this.ensureGoalLayout(projectId, goalId);
    const safeName = sanitizeFileName(filename || 'evidence.txt');
    const evidenceDir = path.join(dir, SUBDIR_EVIDENCE);
    const filePath = path.resolve(evidenceDir, safeName);
    if (filePath !== evidenceDir && !filePath.startsWith(evidenceDir + path.sep)) {
      throw new Error('Evidence path escapes the goal evidence directory');
    }
    this.atomicWrite(filePath, content);
    return `${SUBDIR_EVIDENCE}/${safeName}`;
  }

  readEvidenceFile(projectId: string, goalId: string, relPath: string): string | null {
    if (typeof relPath !== 'string') return null;
    const trimmed = relPath.trim();
    if (!isSafeRelPath(trimmed)) return null;
    let segments = trimmed.split(/[\\/]+/);
    if (segments[0] === SUBDIR_EVIDENCE) segments = segments.slice(1);
    if (segments.length === 0) return null;

    const evidenceDir = path.resolve(this.goalDir(projectId, goalId), SUBDIR_EVIDENCE);
    const target = path.resolve(evidenceDir, ...segments);
    if (target === evidenceDir || !target.startsWith(evidenceDir + path.sep)) return null;
    try {
      return fs.readFileSync(target, 'utf8');
    } catch {
      return null;
    }
  }

  /**
   * Delete evidence files except protected ones (always keeps `baseline.json`).
   * Returns the names of removed files. `ledger.md` lives outside `evidence/`
   * and is never touched.
   */
  pruneOldEvidence(projectId: string, goalId: string, keepFiles: string[] = []): string[] {
    const evidenceDir = path.join(this.goalDir(projectId, goalId), SUBDIR_EVIDENCE);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(evidenceDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const keep = new Set<string>(['baseline.json']);
    for (const item of keepFiles) {
      const normalized = item.replace(/\\/g, '/').replace(/^evidence\//, '');
      if (normalized) keep.add(normalized);
    }
    const removed: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (keep.has(entry.name)) continue;
      try {
        fs.rmSync(path.join(evidenceDir, entry.name), { force: true });
        removed.push(entry.name);
      } catch {
        // ignore individual removal failures
      }
    }
    return removed;
  }

  /* ==================== REPORTS ==================== */

  getReportMarkdownPath(projectId: string, goalId: string): string {
    return path.join(this.goalDir(projectId, goalId), SUBDIR_REPORTS, 'report.md');
  }

  private getAgentReportMarkerPath(projectId: string, goalId: string): string {
    return path.join(this.goalDir(projectId, goalId), SUBDIR_REPORTS, AGENT_REPORT_MARKER);
  }

  /** True when `reports/report.md` was authored by the Agent (template must not overwrite it). */
  isReportAgentAuthored(projectId: string, goalId: string): boolean {
    try {
      return fs.statSync(this.getAgentReportMarkerPath(projectId, goalId)).isFile();
    } catch {
      return false;
    }
  }

  /**
   * Free-form report write: persists the Agent's Markdown and marks it so that
   * subsequent ledger syncs never replace it with a generated template.
   */
  writeAgentReport(projectId: string, goalId: string, markdown: string): string {
    const reportPath = this.writeReportMarkdown(projectId, goalId, markdown);
    this.atomicWrite(
      this.getAgentReportMarkerPath(projectId, goalId),
      `${new Date().toISOString()}\n`,
    );
    return reportPath;
  }

  /**
   * Template fallback write: only allowed while no Agent-authored report exists.
   * Returns `null` when the Agent report is present and left untouched.
   */
  writeReportMarkdownFallback(projectId: string, goalId: string, markdown: string): string | null {
    if (this.isReportAgentAuthored(projectId, goalId)) return null;
    return this.writeReportMarkdown(projectId, goalId, markdown);
  }

  writeReportMarkdown(projectId: string, goalId: string, markdown: string): string {
    const dir = this.ensureGoalLayout(projectId, goalId);
    const reportsDir = path.resolve(dir, SUBDIR_REPORTS);
    const reportPath = path.resolve(reportsDir, 'report.md');
    if (!reportPath.startsWith(reportsDir + path.sep)) {
      throw new Error('Report path escapes the goal reports directory');
    }
    this.atomicWrite(reportPath, typeof markdown === 'string' ? markdown : String(markdown ?? ''));
    return reportPath;
  }

  readReportMarkdown(
    projectId: string,
    goalId: string,
  ): { path: string; markdown: string; updatedAt: string } | null {
    const reportPath = this.getReportMarkdownPath(projectId, goalId);
    try {
      const stat = fs.statSync(reportPath);
      if (!stat.isFile()) return null;
      const markdown = fs.readFileSync(reportPath, 'utf8');
      return { path: reportPath, markdown, updatedAt: stat.mtime.toISOString() };
    } catch {
      return null;
    }
  }

  writeReportAsset(
    projectId: string,
    goalId: string,
    filename: string,
    content: Uint8Array | Buffer,
  ): string {
    const dir = this.ensureGoalLayout(projectId, goalId);
    const safeName = sanitizeFileName(filename || 'asset.bin');
    const assetsDir = path.resolve(dir, SUBDIR_REPORTS, SUBDIR_REPORT_ASSETS);
    const filePath = path.resolve(assetsDir, safeName);
    if (filePath === assetsDir || !isPathInsideRoot(filePath, assetsDir)) {
      throw new Error('Report asset path escapes the goal report assets directory');
    }
    this.atomicWrite(filePath, content);
    return `${SUBDIR_REPORT_ASSETS}/${safeName}`;
  }

  /**
   * Copy a local image into `<goalDir>/reports/assets/<shortHash>-<safeName>`
   * (idempotent for the same source path) and return its canonical
   * goal-relative path (`assets/<name>`).
   */
  ingestReportAssetFromPath(projectId: string, goalId: string, sourceAbsPath: string): string {
    const dir = this.ensureGoalLayout(projectId, goalId);
    const assetsDir = path.resolve(dir, SUBDIR_REPORTS, SUBDIR_REPORT_ASSETS);
    const safeName = sanitizeFileName(path.basename(sourceAbsPath) || 'asset.bin');
    const hash = shortArtifactHash(path.resolve(sourceAbsPath).replace(/\\/g, '/'));
    const fileName = `${hash}-${safeName}`;
    const filePath = path.resolve(assetsDir, fileName);
    if (filePath === assetsDir || !isPathInsideRoot(filePath, assetsDir)) {
      throw new Error('Report asset path escapes the goal report assets directory');
    }
    if (!fs.existsSync(filePath)) {
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      try {
        fs.copyFileSync(sourceAbsPath, tmp);
        fs.renameSync(tmp, filePath);
      } catch (err) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          // ignore cleanup failure
        }
        throw err;
      }
    }
    return `${SUBDIR_REPORT_ASSETS}/${fileName}`;
  }

  /** Recursively list every file under `reports/assets/` as `assets/<rel>`. */
  listReportAssets(projectId: string, goalId: string): string[] {
    const assetsDir = path.join(
      this.goalDir(projectId, goalId),
      SUBDIR_REPORTS,
      SUBDIR_REPORT_ASSETS,
    );
    const out: string[] = [];
    const walk = (absDir: string, relPrefix: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name === '.' || entry.name === '..') continue;
        const abs = path.join(absDir, entry.name);
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(abs, rel);
        } else if (entry.isFile()) {
          out.push(`${SUBDIR_REPORT_ASSETS}/${rel}`);
        }
      }
    };
    walk(assetsDir, '');
    return out.sort();
  }

  /* ==================== REFERENCES ==================== */

  /**
   * Copy an external local file into `<goalDir>/references/<shortHash>-<safeName>`.
   * Deterministic naming makes repeated persistence of the same source idempotent.
   */
  persistReferenceFromPath(projectId: string, goalId: string, sourceAbsPath: string): string {
    const dir = this.ensureGoalLayout(projectId, goalId);
    const referencesDir = path.resolve(dir, SUBDIR_REFERENCES);
    const safeName = sanitizeFileName(path.basename(sourceAbsPath) || 'reference.bin');
    const hash = shortArtifactHash(path.resolve(sourceAbsPath).replace(/\\/g, '/'));
    const fileName = `${hash}-${safeName}`;
    const filePath = path.resolve(referencesDir, fileName);
    if (filePath === referencesDir || !isPathInsideRoot(filePath, referencesDir)) {
      throw new Error('Reference path escapes the goal references directory');
    }
    if (!fs.existsSync(filePath)) {
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      try {
        fs.copyFileSync(sourceAbsPath, tmp);
        fs.renameSync(tmp, filePath);
      } catch (err) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          // ignore cleanup failure
        }
        throw err;
      }
    }
    return `${SUBDIR_REFERENCES}/${fileName}`;
  }

  /** Write an uploaded reference file into `<goalDir>/references/`; returns the relative path. */
  writeReferenceFile(projectId: string, goalId: string, fileName: string, content: Uint8Array): string {
    const dir = this.ensureGoalLayout(projectId, goalId);
    const referencesDir = path.resolve(dir, SUBDIR_REFERENCES);
    const safeName = sanitizeFileName(fileName || 'reference.bin');
    const hash = shortArtifactHash(Buffer.from(content).toString('base64'));
    const storedName = `${hash}-${safeName}`;
    const filePath = path.resolve(referencesDir, storedName);
    if (filePath === referencesDir || !isPathInsideRoot(filePath, referencesDir)) {
      throw new Error('Reference path escapes the goal references directory');
    }
    this.atomicWrite(filePath, content);
    return `${SUBDIR_REFERENCES}/${storedName}`;
  }

  private resolveInsideDir(root: string, segments: string[]): string | null {
    if (segments.length === 0) return null;
    const resolvedRoot = path.resolve(root);
    const target = path.resolve(resolvedRoot, ...segments);
    if (target === resolvedRoot || !isPathInsideRoot(target, resolvedRoot)) return null;
    return target;
  }

  readReportAsset(
    projectId: string,
    goalId: string,
    relPath: string,
  ): { buffer: Buffer; mimeType: string; absPath: string } | null {
    if (typeof relPath !== 'string') return null;
    const trimmed = relPath.trim();
    if (!isSafeRelPath(trimmed)) return null;
    const normalized = trimmed.replace(/\\/g, '/');
    let segments = normalized.split('/');
    const goalDir = this.goalDir(projectId, goalId);
    const reportsDir = path.resolve(goalDir, SUBDIR_REPORTS);
    const assetsDir = path.resolve(reportsDir, SUBDIR_REPORT_ASSETS);
    let absPath: string | null = null;

    if (segments[0] === SUBDIR_REPORTS) {
      if (segments[1] === SUBDIR_REPORT_ASSETS) {
        absPath = this.resolveInsideDir(assetsDir, segments.slice(2));
      } else {
        // Never expose the report markdown or internal marker through the asset route.
        if (segments.length === 2 && (segments[1] === 'report.md' || segments[1] === '.agent-authored')) {
          return null;
        }
        if (segments.slice(1).some((seg) => seg === 'report.md' || seg === '.agent-authored')) {
          return null;
        }
        absPath = this.resolveInsideDir(reportsDir, segments.slice(1));
      }
    } else if (segments[0] === SUBDIR_REPORT_ASSETS) {
      absPath = this.resolveInsideDir(assetsDir, segments.slice(1));
    } else if (segments[0] === SUBDIR_REFERENCES) {
      absPath = this.resolveInsideDir(path.resolve(goalDir, SUBDIR_REFERENCES), segments.slice(1));
    } else {
      // Legacy bare file name (e.g. `shot.png`) or nested path under assets/.
      absPath = this.resolveInsideDir(assetsDir, segments);
    }
    if (!absPath) return null;

    let buffer: Buffer;
    try {
      const stat = fs.statSync(absPath);
      if (!stat.isFile()) return null;
      buffer = fs.readFileSync(absPath);
    } catch {
      return null;
    }
    return { buffer, mimeType: reportAssetMimeType(absPath), absPath };
  }
}
