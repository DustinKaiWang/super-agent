/* ============================================================
   Slash-skill invocation logic (`/<skill-id>` in the composer)

   Pure functions only — no DOM, no React, no protocol runtime import — so the
   whole surface is unit-testable under `node --test` and reusable by the
   composer keyboard handler.
   ============================================================ */

/** Where a skill was discovered from (protocol may not carry this yet). */
export type SlashSkillOrigin = 'builtin' | 'platform' | 'agents' | 'claude';

/** Skill scope union, mirrored from protocol `SkillScope`. */
export type SlashSkillScope = 'all' | 'commander' | 'operator';

/**
 * Structural subset of the protocol `SkillRecord` used by the slash menu.
 * `origin` / `scope` / `projectIds` are optional so a record produced before
 * `origin` lands in `@super-agent/protocol` still type-checks; any extra
 * `SkillRecord` fields (`content`, `sourceDir`, `files`, timestamps, …) are
 * simply ignored here.
 */
export interface SlashSkillItem {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  scope?: SlashSkillScope;
  projectIds?: readonly string[];
  origin?: SlashSkillOrigin;
}

/** A `/<query>` token detected immediately before the caret. */
export interface SlashSkillMatch {
  /** Index of the leading `/` in the composer text. */
  start: number;
  /** Caret position at detection time (exclusive end of the token). */
  end: number;
  /** Text typed after `/` — never contains whitespace. */
  query: string;
}

export interface SlashSkillSelectionResult {
  nextText: string;
  nextCursor: number;
}

export interface SlashSkillSendExpansion {
  text: string;
  matchedSkill: SlashSkillItem | null;
}

const WHITESPACE = /\s/;

function clampCursor(text: string, cursorPos: number): number {
  if (!Number.isFinite(cursorPos)) return text.length;
  return Math.max(0, Math.min(Math.trunc(cursorPos), text.length));
}

function lower(value: string | undefined | null): string {
  return (value ?? '').toLowerCase();
}

/** Deterministic, locale-independent case-insensitive text comparison. */
function compareText(a: string, b: string): number {
  const x = lower(a);
  const y = lower(b);
  if (x < y) return -1;
  if (x > y) return 1;
  return 0;
}

function displayName(skill: SlashSkillItem): string {
  return skill.name || skill.id;
}

/**
 * Detect a `/<query>` token directly in front of the caret.
 *
 * Hits only when the `/` sits at the very start of the text or right after a
 * whitespace character, and no whitespace appears between `/` and the caret —
 * which keeps URLs (`https://host/a`) and mid-word slashes (`a/b`) untouched.
 */
export function detectSlashSkillQuery(text: string, cursorPos: number): SlashSkillMatch | null {
  if (typeof text !== 'string' || text.length === 0) return null;

  const end = clampCursor(text, cursorPos);
  const head = text.slice(0, end);
  const start = head.lastIndexOf('/');
  if (start === -1) return null;
  if (start > 0 && !WHITESPACE.test(head[start - 1])) return null;

  const query = head.slice(start + 1);
  if (WHITESPACE.test(query)) return null;

  return { start, end, query };
}

/**
 * Availability gate for the Commander composer: the skill must be enabled,
 * usable by the commander role (`all` / `commander`), and either global
 * (`projectIds` empty) or scoped to the active project.
 */
export function isSlashSkillAvailable(skill: SlashSkillItem, projectId?: string | null): boolean {
  if (!skill || skill.enabled !== true) return false;
  if ((skill.scope ?? 'all') === 'operator') return false;

  const projectIds = skill.projectIds ?? [];
  if (projectIds.length === 0) return true;
  if (!projectId) return false;
  return projectIds.includes(projectId);
}

/** Relevance bucket: 0 prefix on id/name, 1 contains on id/name, 2 in description, -1 miss. */
function matchRank(skill: SlashSkillItem, query: string): number {
  const id = lower(skill.id);
  const name = lower(skill.name);
  if (id.startsWith(query) || name.startsWith(query)) return 0;
  if (id.includes(query) || name.includes(query)) return 1;
  if (lower(skill.description).includes(query)) return 2;
  return -1;
}

/**
 * Filter + rank the skills offered by the slash menu.
 *
 * Ordering: `id`/`name` prefix match → `id`/`name` substring match →
 * `description` substring match → alphabetical by name. With an empty query
 * every available skill is returned, platform-hosted first, then by name.
 */
export function filterSlashSkills(
  skills: readonly SlashSkillItem[],
  query: string,
  projectId?: string | null,
): SlashSkillItem[] {
  const available = (skills ?? []).filter((skill) => isSlashSkillAvailable(skill, projectId));
  const q = (query ?? '').trim().toLowerCase();

  if (!q) {
    return available
      .map((skill, index) => ({ skill, index }))
      .sort((a, b) => {
        const oa = a.skill.origin === 'platform' ? 0 : 1;
        const ob = b.skill.origin === 'platform' ? 0 : 1;
        if (oa !== ob) return oa - ob;
        const byName = compareText(displayName(a.skill), displayName(b.skill));
        if (byName !== 0) return byName;
        return a.index - b.index;
      })
      .map((entry) => entry.skill);
  }

  const scored: Array<{ skill: SlashSkillItem; rank: number; index: number }> = [];
  available.forEach((skill, index) => {
    const rank = matchRank(skill, q);
    if (rank >= 0) scored.push({ skill, rank, index });
  });

  scored.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    const byName = compareText(displayName(a.skill), displayName(b.skill));
    if (byName !== 0) return byName;
    return a.index - b.index;
  });

  return scored.map((entry) => entry.skill);
}

/**
 * Replace the detected `/<query>` token with `/<skill-id> ` and move the caret
 * behind it. When the text already continues with whitespace the extra space is
 * not duplicated.
 */
export function applySlashSkillSelection(
  text: string,
  match: SlashSkillMatch,
  skill: Pick<SlashSkillItem, 'id' | 'name'>,
): SlashSkillSelectionResult {
  const start = Math.max(0, Math.min(match.start, text.length));
  const end = Math.max(start, Math.min(match.end, text.length));
  const rest = text.slice(end);

  const token = `/${skill.id}`;
  const hasTrailingWhitespace = WHITESPACE.test(rest.slice(0, 1));
  const insertion = hasTrailingWhitespace ? token : `${token} `;

  const nextText = `${text.slice(0, start)}${insertion}${rest}`;
  // Step past the pre-existing blank so typing continues after the token.
  const stepOverBlank = /^[ \t]/.test(rest) ? 1 : 0;
  const nextCursor = start + insertion.length + stepOverBlank;

  return { nextText, nextCursor };
}

/**
 * Expand a leading `/<token>` into an explicit `read_skill` instruction before
 * the message is sent. `/<token>` must exactly match an available skill's `id`
 * or `name` (case-insensitive), otherwise the text is passed through untouched
 * so ordinary paths (`/etc/hosts`, `/api/...`) keep working.
 */
export function expandSlashSkillForSend(
  text: string,
  skills: readonly SlashSkillItem[],
  projectId?: string | null,
): SlashSkillSendExpansion {
  const passthrough: SlashSkillSendExpansion = { text, matchedSkill: null };
  if (typeof text !== 'string' || text.length === 0) return passthrough;

  const body = text.replace(/^\s+/, '');
  if (!body.startsWith('/')) return passthrough;

  const lowerBody = lower(body);
  let best: { skill: SlashSkillItem; needleLength: number; rest: string } | null = null;

  for (const skill of skills ?? []) {
    if (!isSlashSkillAvailable(skill, projectId)) continue;
    for (const candidate of [skill.id, skill.name]) {
      const cleaned = (candidate ?? '').trim();
      if (!cleaned) continue;
      const needle = `/${lower(cleaned)}`;
      if (needle.length < 2) continue;
      if (!lowerBody.startsWith(needle)) continue;
      // Token boundary: end of text or a whitespace character.
      const nextChar = body.slice(needle.length, needle.length + 1);
      if (nextChar && !WHITESPACE.test(nextChar)) continue;
      if (!best || needle.length > best.needleLength) {
        best = {
          skill,
          needleLength: needle.length,
          rest: body.slice(needle.length).trim(),
        };
      }
    }
  }

  if (!best) return passthrough;

  const { skill, rest } = best;
  const lead = `请先调用 read_skill("${skill.id}") 读取并严格遵循技能「${skill.name}」`;
  const expanded = rest ? `${lead}完成以下请求：\n${rest}` : `${lead}执行。`;

  return { text: expanded, matchedSkill: skill };
}

/** Human-readable origin chip for the menu (`Super Agent` / `~/.agents` / `~/.claude`). */
export function skillOriginLabel(origin?: SlashSkillOrigin): string {
  if (origin === 'builtin') return '平台内置';
  if (origin === 'agents') return '~/.agents';
  if (origin === 'claude') return '~/.claude';
  return 'Super Agent';
}
