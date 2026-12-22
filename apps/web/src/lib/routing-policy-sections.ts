/**
 * Lossless section parser/serializer for the global routing policy Markdown.
 *
 * The backend stores a single Markdown string (`routing_policy`). The settings
 * UI renders it as five cards; this module maps between that Markdown and the
 * structured form without ever dropping user-authored content:
 *
 * - Standard five `##` sections are mapped to their fixed slots.
 * - Legacy section titles (e.g. the old 3-section layout, or the
 *   "路由与粒度原则" / "硬禁忌" variants) are mapped onto the matching slot.
 * - Everything else (preamble text, custom `##` sections, plain text without
 *   any `##` heading) is preserved verbatim in `extra`.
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

const HEADING_RE = /^##(?!#)\s*(.*?)\s*#*\s*$/;

/** Strip leading numbering such as `一、`, `（一）`, `1.`, `2)` and normalize. */
function normalizeTitle(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/^[（(]?(?:[一二三四五六七八九十]+|\d+)[）)]?\s*[、.．:：)）-]?\s*/, '')
    .replace(/[\s\-_—–·、,，。:：/&]+/g, '');
}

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

  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const segments: { heading: string | null; lines: string[] }[] = [];
  let current: { heading: string | null; lines: string[] } = { heading: null, lines: [] };

  for (const line of lines) {
    const match = HEADING_RE.exec(line);
    if (match) {
      segments.push(current);
      current = { heading: match[1].trim(), lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  segments.push(current);

  const extras: string[] = [];
  for (const segment of segments) {
    const body = normalizeBody(segment.lines.join('\n'));
    if (segment.heading === null) {
      if (body) extras.push(body);
      continue;
    }

    const key = classifyHeading(segment.heading);
    if (!key) {
      const headingLine = segment.heading ? `## ${segment.heading}` : '##';
      extras.push(body ? `${headingLine}\n${body}` : headingLine);
      continue;
    }

    if (!body) continue;
    result[key] = result[key] ? `${result[key]}\n\n${body}` : body;
  }

  result.extra = extras.join('\n\n');
  return result;
}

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
