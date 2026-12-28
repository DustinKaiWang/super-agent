/**
 * Lossless section parser/serializer for the global routing policy Markdown.
 *
 * The backend stores a single Markdown string (`routing_policy`). The settings
 * UI edits it as cards. Two layers live here:
 *
 * - Ordered model (`PolicySection` / `parseRoutingPolicyOrdered` /
 *   `serializeRoutingPolicyOrdered`): preserves the author's original heading
 *   text and section order verbatim. Every `##` heading becomes its own card;
 *   nothing is folded into a catch-all bucket. `matchedSlotId` only annotates a
 *   section with the standard template it resembles (for guidance subtitles and
 *   de-duplicating the "可补充模块" capsules).
 * - Legacy five-slot view (`RoutingPolicySections` and friends): kept as a
 *   compatibility shim for the current SettingsView until it migrates to the
 *   ordered model. It maps matched sections onto fixed slots and keeps
 *   everything else in `extra`.
 */

export type RoutingPolicySectionKey = 'principles' | 'benchmarks' | 'nodes' | 'cost' | 'pitfalls';

export interface RoutingPolicySectionDef {
  key: RoutingPolicySectionKey;
  heading: string;
}

export const ROUTING_POLICY_SECTION_DEFS: readonly RoutingPolicySectionDef[] = [
  { key: 'principles', heading: '## 一、调度原则与思路' },
  { key: 'benchmarks', heading: '## 二、Harness 与模型实测调度' },
  { key: 'nodes', heading: '## 三、节点分工与环境边界' },
  { key: 'cost', heading: '## 四、成本与预算策略' },
  { key: 'pitfalls', heading: '## 五、踩坑避雷与补充经验' },
];

export interface RoutingPolicySections {
  principles: string;
  benchmarks: string;
  nodes: string;
  cost: string;
  pitfalls: string;
  /** Preamble or custom `##` sections, kept intact for round-trip safety. */
  extra: string;
}

/** Canonical slot ids used by the ordered model. */
export type RoutingPolicySlotId = 'principles' | 'models' | 'nodes' | 'cost' | 'pitfalls';

/** Template metadata for the five standard modules ("可补充模块" capsules). */
export interface RoutingPolicySlotMeta {
  id: RoutingPolicySlotId;
  /** 1-based display index, e.g. `01`. */
  index: string;
  /** Suggested `##` heading for a freshly added module. */
  heading: string;
  /** Short human title without numbering. */
  title: string;
  /** One-line guidance for what belongs in the module. */
  desc: string;
}

export const ROUTING_POLICY_SLOTS: readonly RoutingPolicySlotMeta[] = [
  {
    id: 'principles',
    index: '01',
    heading: '## 一、调度原则与思路',
    title: '调度原则与思路',
    desc: '给强模型的通用取舍框架：风险定档、一次过 vs 成本权重、并发跨节点/跨引擎摊平',
  },
  {
    id: 'models',
    index: '02',
    heading: '## 二、Harness 与模型实测调度',
    title: 'Harness 与模型实测调度',
    desc: '承接基准小测结果：记录实测性价比、工具稳定性与推荐分工，换模型跑测后更新此处',
  },
  {
    id: 'nodes',
    index: '03',
    heading: '## 三、节点分工与环境边界',
    title: '节点分工与环境边界',
    desc: '监控指标看不出的物理/环境边界：如无 GUI 研发/CI vs Windows 打包与本机浏览器截图验收',
  },
  {
    id: 'cost',
    index: '04',
    heading: '## 四、成本与预算策略',
    title: '成本与预算策略',
    desc: '钱花在哪里：模型单价取舍、Token 预算上限、何时该省 vs 何时必须花',
  },
  {
    id: 'pitfalls',
    index: '05',
    heading: '## 五、踩坑避雷与补充经验',
    title: '踩坑避雷与补充经验',
    desc: '硬禁忌、引擎偶发报错绕过法、以及其他想长期提醒 Commander 的零散经验',
  },
];

/** One ordered, lossless section of the routing policy Markdown. */
export interface PolicySection {
  /** Unique stable id, e.g. `preamble` or `sec-0`, `sec-1`... */
  id: string;
  kind: 'preamble' | 'section';
  /** Original `##` heading text ('' for the preamble). */
  title: string;
  /** Body without leading/trailing blank lines. */
  body: string;
  /** Standard slot this heading resembles, for guidance/de-duplication. */
  matchedSlotId: RoutingPolicySlotId | null;
}

export interface SerializeOrderedOptions {
  /**
   * Emit heading-only sections (non-empty title, empty body). Defaults to true
   * so parse → serialize is lossless; pass false when saving to drop them.
   */
  includeEmpty?: boolean;
}

const HEADING_RE = /^##(?!#)\s*(.*?)\s*#*\s*$/;
const FENCE_RE = /^\s*(`{3,}|~{3,})(.*)$/;

/** Strip leading numbering such as `一、`, `（一）`, `1.`, `2)` and normalize. */
function normalizeTitle(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/^[（(]?(?:[一二三四五六七八九十]+|\d+)[）)]?\s*[、.．:：)）-]?\s*/, '')
    .replace(/[\s\-_—–·、,，。:：/&]+/g, '');
}

function hasAny(haystack: string, needles: readonly string[]): boolean {
  return needles.some((needle) => haystack.includes(needle));
}

/**
 * Classify a `##` heading into a standard slot.
 *
 * Order matters: `节点与硬红线` must land in `nodes`, not `pitfalls`, and
 * `选档参考（…性价比…）` must land in `models`, not `cost`. More specific
 * physical/environment and model-scheduling vocabulary is therefore checked
 * before the generic principle words (`原则`/`策略`…).
 */
export function matchSlotId(heading: string): RoutingPolicySlotId | null {
  const normalized = normalizeTitle(heading);
  if (!normalized) return null;

  // 1. Nodes & environment boundaries (incl. 硬红线, which also reads like a pitfall).
  if (hasAny(normalized, ['节点', 'node', '环境', '宿主', 'linux', 'windows', '沙箱', '硬红线'])) {
    return 'nodes';
  }

  // 2. Model / harness scheduling (incl. 选档, which often mentions 性价比).
  if (hasAny(normalized, ['选档', '模型', 'harness', '引擎', '档位', '路由', '实测', '分流'])) {
    return 'models';
  }

  // 3. Cost & budget before generic 策略 so "成本与预算策略" stays cost.
  if (hasAny(normalized, ['成本', '预算', '免费', '费用', 'token', '性价比'])) {
    return 'cost';
  }

  // 4. Strong principle words.
  if (hasAny(normalized, ['原则', '思路', '核心', '总则', '方针'])) {
    return 'principles';
  }

  // 5. Pitfalls & lessons.
  if (hasAny(normalized, ['踩坑', '避雷', '避坑', '禁忌', '经验', '注意', '排查', '红线'])) {
    return 'pitfalls';
  }

  // 6. Weak generic word, checked last so it never swallows a more specific slot.
  if (normalized.includes('策略')) return 'principles';

  return null;
}

/** Legacy classifier kept so SettingsView's five-slot view keeps its behavior. */
function classifyHeading(title: string): RoutingPolicySectionKey | null {
  const normalized = normalizeTitle(title);
  if (!normalized) return null;

  // 1. Principles (incl. "路由与粒度原则" / "路由原则" variants)
  if (
    normalized.includes('调度原则') ||
    normalized.includes('原则与思路') ||
    normalized.includes('路由与粒度') ||
    normalized.includes('粒度原则') ||
    normalized.includes('路由原则') ||
    normalized.includes('principle')
  ) {
    return 'principles';
  }

  // 2. Benchmarks (incl. legacy "按任务类型选引擎与模型")
  if (
    normalized.includes('实测调度') ||
    normalized.includes('模型实测') ||
    normalized.includes('按任务类型选引擎') ||
    normalized.includes('选引擎与模型') ||
    normalized.includes('benchmark') ||
    (normalized.includes('harness') && (normalized.includes('实测') || normalized.includes('模型')))
  ) {
    return 'benchmarks';
  }

  // 3. Nodes (incl. legacy "节点摊平原则")
  if (
    normalized.includes('节点分工') ||
    normalized.includes('节点摊平') ||
    normalized.includes('环境边界') ||
    normalized.includes('environmentboundar') ||
    normalized.includes('noderole') ||
    normalized === 'nodes' ||
    normalized === 'node' ||
    normalized === '节点'
  ) {
    return 'nodes';
  }

  // 4. Cost & budget
  if (
    normalized.includes('成本') ||
    normalized.includes('预算') ||
    normalized.includes('定价') ||
    normalized.includes('单价') ||
    normalized.includes('费用') ||
    normalized.includes('cost') ||
    normalized.includes('budget') ||
    normalized.includes('pricing')
  ) {
    return 'cost';
  }

  // 5. Pitfalls (incl. legacy "已知坑与避雷" / "硬禁忌")
  if (
    normalized.includes('踩坑') ||
    normalized.includes('避雷') ||
    normalized.includes('已知坑') ||
    normalized.includes('硬禁忌') ||
    normalized.includes('禁忌') ||
    normalized.includes('红线') ||
    normalized.includes('补充经验') ||
    normalized.includes('pitfall') ||
    normalized.includes('gotcha') ||
    normalized.includes('lessonslearned') ||
    normalized === 'lessons'
  ) {
    return 'pitfalls';
  }

  return null;
}

function normalizeBody(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Parse Markdown into ordered, lossless sections.
 *
 * - Text before the first `##` becomes one `preamble` section (if non-empty).
 * - Every `## ` heading becomes its own `section`, in original order, keeping
 *   the original title text.
 * - `##` lines inside fenced code blocks (``` / ~~~) are treated as body text.
 */
export function parseRoutingPolicyOrdered(markdown: string): PolicySection[] {
  if (!markdown || !markdown.trim()) return [];

  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const segments: { heading: string | null; lines: string[] }[] = [];
  let current: { heading: string | null; lines: string[] } = { heading: null, lines: [] };
  let inFence = false;
  let fenceChar = '';
  let fenceLength = 0;

  for (const line of lines) {
    const fence = FENCE_RE.exec(line);
    if (inFence) {
      current.lines.push(line);
      if (
        fence &&
        fence[1].charAt(0) === fenceChar &&
        fence[1].length >= fenceLength &&
        fence[2].trim() === ''
      ) {
        inFence = false;
      }
      continue;
    }
    if (fence) {
      inFence = true;
      fenceChar = fence[1].charAt(0);
      fenceLength = fence[1].length;
      current.lines.push(line);
      continue;
    }

    const match = HEADING_RE.exec(line);
    if (match) {
      segments.push(current);
      current = { heading: match[1].trim(), lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  segments.push(current);

  const sections: PolicySection[] = [];
  let sectionIndex = 0;
  for (const segment of segments) {
    const body = normalizeBody(segment.lines.join('\n'));
    if (segment.heading === null) {
      if (body) {
        sections.push({
          id: 'preamble',
          kind: 'preamble',
          title: '',
          body,
          matchedSlotId: null,
        });
      }
      continue;
    }
    sections.push({
      id: `sec-${sectionIndex++}`,
      kind: 'section',
      title: segment.heading,
      body,
      matchedSlotId: matchSlotId(segment.heading),
    });
  }
  return sections;
}

/** Serialize ordered sections back to Markdown, preserving array order. */
export function serializeRoutingPolicyOrdered(
  sections: PolicySection[],
  options: SerializeOrderedOptions = {},
): string {
  const includeEmpty = options.includeEmpty ?? true;
  const parts: string[] = [];

  for (const section of sections) {
    const body = normalizeBody(section.body);
    if (section.kind === 'preamble') {
      if (body) parts.push(body);
      continue;
    }

    const title = section.title.trim();
    if (!title && !body) continue;
    if (!title) {
      if (body) parts.push(body);
      continue;
    }
    if (!body) {
      if (includeEmpty) parts.push(`## ${title}`);
      continue;
    }
    parts.push(`## ${title}\n${body}`);
  }

  return parts.join('\n\n');
}

/** Standard slots not covered by any section's `matchedSlotId`. */
export function getMissingPolicySlots(sections: PolicySection[]): RoutingPolicySlotMeta[] {
  const covered = new Set<RoutingPolicySlotId>();
  for (const section of sections) {
    if (section.kind === 'section' && section.matchedSlotId) {
      covered.add(section.matchedSlotId);
    }
  }
  return ROUTING_POLICY_SLOTS.filter((slot) => !covered.has(slot.id));
}

/**
 * Legacy five-slot parser (compatibility shim for SettingsView).
 * Reuses the ordered splitter (so fenced code blocks are respected) and then
 * folds matched sections into fixed slots, preserving everything else in `extra`.
 */
export function parseRoutingPolicySections(markdown: string): RoutingPolicySections {
  const result: RoutingPolicySections = {
    principles: '',
    benchmarks: '',
    nodes: '',
    cost: '',
    pitfalls: '',
    extra: '',
  };
  if (!markdown || !markdown.trim()) return result;

  const extras: string[] = [];
  for (const section of parseRoutingPolicyOrdered(markdown)) {
    if (section.kind === 'preamble') {
      if (section.body) extras.push(section.body);
      continue;
    }

    const key = classifyHeading(section.title);
    if (!key) {
      const headingLine = section.title ? `## ${section.title}` : '##';
      extras.push(section.body ? `${headingLine}\n${section.body}` : headingLine);
      continue;
    }

    if (!section.body) continue;
    result[key] = result[key] ? `${result[key]}\n\n${section.body}` : section.body;
  }

  result.extra = extras.join('\n\n');
  return result;
}

/** Legacy five-slot serializer (compatibility shim for SettingsView). */
export function serializeRoutingPolicySections(sections: RoutingPolicySections): string {
  const parts: string[] = [];
  for (const def of ROUTING_POLICY_SECTION_DEFS) {
    const body = normalizeBody(sections[def.key] ?? '');
    if (body) parts.push(`${def.heading}\n${body}`);
  }
  const extra = normalizeBody(sections.extra ?? '');
  if (extra) parts.push(extra);
  return parts.join('\n\n');
}
