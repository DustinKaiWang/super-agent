import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import {
  applySlashSkillSelection,
  detectSlashSkillQuery,
  expandSlashSkillForSend,
  filterSlashSkills,
  isSlashSkillAvailable,
  skillOriginLabel,
  type SlashSkillItem,
} from '../src/lib/skill-slash.ts';

const skill = (over: Partial<SlashSkillItem> & { id: string }): SlashSkillItem => ({
  name: over.id,
  description: '',
  enabled: true,
  scope: 'all',
  projectIds: [],
  origin: 'platform',
  ...over,
});

describe('detectSlashSkillQuery', () => {
  it('hits a `/` at the very start of the text', () => {
    assert.deepEqual(detectSlashSkillQuery('/code', 5), { start: 0, end: 5, query: 'code' });
  });

  it('hits a bare `/` right at the caret', () => {
    assert.deepEqual(detectSlashSkillQuery('/', 1), { start: 0, end: 1, query: '' });
  });

  it('hits a `/` after a space', () => {
    assert.deepEqual(detectSlashSkillQuery('hello /rev', 10), { start: 6, end: 10, query: 'rev' });
  });

  it('hits a `/` after a newline and after CJK text + space', () => {
    assert.deepEqual(detectSlashSkillQuery('第一行\n/code', 9), { start: 4, end: 9, query: 'code' });
    assert.deepEqual(detectSlashSkillQuery('帮我看看 /rev', 9), { start: 5, end: 9, query: 'rev' });
    assert.deepEqual(detectSlashSkillQuery('帮我看看/review', 13), null);
  });

  it('ignores the caret position after the token (text after the caret is not scanned)', () => {
    // Caret sits at index 6 → only `hello ` is in front of it.
    assert.equal(detectSlashSkillQuery('hello /review', 6), null);
    // Caret inside the token → partial query.
    assert.deepEqual(detectSlashSkillQuery('hello /review', 9), { start: 6, end: 9, query: 're' });
  });

  it('does not trigger for mid-word slashes or URLs', () => {
    assert.equal(detectSlashSkillQuery('a/b', 3), null);
    assert.equal(detectSlashSkillQuery('https://example.com/a', 21), null);
    assert.equal(detectSlashSkillQuery('see https://example.com/handbook', 33), null);
    assert.equal(detectSlashSkillQuery('C:/Users/me/file', 17), null);
  });

  it('does not trigger once the token contains whitespace', () => {
    assert.equal(detectSlashSkillQuery('/code review', 12), null);
    // A later `/` after the whitespace starts a fresh token instead.
    assert.deepEqual(detectSlashSkillQuery('/code review /rev', 17), {
      start: 13,
      end: 17,
      query: 'rev',
    });
  });

  it('tolerates empty text and out-of-range cursors', () => {
    assert.equal(detectSlashSkillQuery('', 0), null);
    assert.equal(detectSlashSkillQuery('/code', -5), null);
    assert.deepEqual(detectSlashSkillQuery('/code', 999), { start: 0, end: 5, query: 'code' });
  });
});

describe('filterSlashSkills', () => {
  const skills: SlashSkillItem[] = [
    skill({
      id: 'zeta-review',
      name: 'Zeta Review',
      description: 'review a diff',
      origin: 'claude',
    }),
    skill({
      id: 'review',
      name: 'Code Review',
      description: 'Review staged changes carefully',
      origin: 'platform',
    }),
    skill({
      id: 'api-design',
      name: 'API Design',
      description: 'Design review checklist for HTTP routes',
      origin: 'agents',
    }),
    skill({ id: 'disabled-one', name: 'Disabled One', enabled: false }),
    skill({ id: 'operator-only', name: 'Operator Only', scope: 'operator' }),
    skill({ id: 'commander-ok', name: 'Commander OK', scope: 'commander' }),
    skill({ id: 'proj-a', name: 'Project A Skill', projectIds: ['proj-a'] }),
    skill({ id: 'proj-b', name: 'Project B Skill', projectIds: ['proj-b'] }),
  ];

  it('drops disabled, operator-only and foreign-project skills', () => {
    const ids = filterSlashSkills(skills, '', 'proj-a').map((s) => s.id);
    assert.ok(!ids.includes('disabled-one'));
    assert.ok(!ids.includes('operator-only'));
    assert.ok(ids.includes('commander-ok'));
    assert.ok(ids.includes('proj-a'));
    assert.ok(!ids.includes('proj-b'));
  });

  it('keeps only global skills when no project is active', () => {
    const ids = filterSlashSkills(skills, '', null).map((s) => s.id);
    assert.ok(!ids.includes('proj-a'));
    assert.ok(!ids.includes('proj-b'));
    assert.ok(ids.includes('review'));
  });

  it('treats a missing scope/projectIds as `all` + global', () => {
    const loose: SlashSkillItem[] = [{ id: 'loose', name: 'Loose', description: '', enabled: true }];
    assert.deepEqual(
      filterSlashSkills(loose, '', 'proj-a').map((s) => s.id),
      ['loose'],
    );
  });

  it('ranks prefix > id/name contains > description contains, then name order', () => {
    const ordered = filterSlashSkills(skills, 'review', 'proj-a').map((s) => s.id);
    // `review` (id prefix) first, then `zeta-review` (name/id contains), then
    // the description-only hits `api-design` (name order).
    assert.equal(ordered[0], 'review');
    assert.equal(ordered[1], 'zeta-review');
    assert.equal(ordered[2], 'api-design');
  });

  it('matches case-insensitively and trims the query', () => {
    const ids = filterSlashSkills(skills, '  CODE REVIEW  ', null).map((s) => s.id);
    assert.equal(ids[0], 'review'); // name prefix "Code Review"
    assert.deepEqual(filterSlashSkills(skills, 'API', null).map((s) => s.id), ['api-design']);
  });

  it('returns [] when nothing matches', () => {
    assert.deepEqual(filterSlashSkills(skills, 'no-such-skill', 'proj-a'), []);
  });

  it('puts platform skills first, then name order, for an empty query', () => {
    const ordered = filterSlashSkills(skills, '', 'proj-a');
    const platformCount = ordered.filter((s) => s.origin === 'platform').length;
    assert.ok(platformCount >= 2);
    for (let i = 1; i < platformCount; i += 1) {
      assert.ok(ordered[i - 1].name.toLowerCase() <= ordered[i].name.toLowerCase());
    }
    const firstForeign = ordered.findIndex((s) => s.origin !== 'platform');
    assert.ok(firstForeign >= platformCount);
  });
});

describe('isSlashSkillAvailable', () => {
  it('rejects disabled skills and operator-only scope', () => {
    assert.equal(isSlashSkillAvailable(skill({ id: 'a', enabled: false })), false);
    assert.equal(isSlashSkillAvailable(skill({ id: 'a', scope: 'operator' })), false);
    assert.equal(isSlashSkillAvailable(skill({ id: 'a', scope: 'commander' })), true);
    assert.equal(isSlashSkillAvailable(skill({ id: 'a', scope: 'all' })), true);
  });

  it('requires an active project for project-scoped skills', () => {
    const scoped = skill({ id: 'a', projectIds: ['p1'] });
    assert.equal(isSlashSkillAvailable(scoped, 'p1'), true);
    assert.equal(isSlashSkillAvailable(scoped, 'p2'), false);
    assert.equal(isSlashSkillAvailable(scoped, null), false);
    assert.equal(isSlashSkillAvailable(scoped), false);
  });
});

describe('applySlashSkillSelection', () => {
  it('replaces the token, appends one space and places the caret behind it', () => {
    const text = '/rev';
    const match = detectSlashSkillQuery(text, text.length);
    assert.ok(match);
    const { nextText, nextCursor } = applySlashSkillSelection(text, match, {
      id: 'code-review',
      name: 'Code Review',
    });
    assert.equal(nextText, '/code-review ');
    assert.equal(nextCursor, '/code-review '.length);
  });

  it('never doubles the space when one already follows the token', () => {
    const text = '/rev please look';
    const match = detectSlashSkillQuery(text, 4);
    assert.ok(match);
    const { nextText, nextCursor } = applySlashSkillSelection(text, match, {
      id: 'code-review',
      name: 'Code Review',
    });
    assert.equal(nextText, '/code-review please look');
    assert.equal(nextText.includes('  '), false);
    assert.equal(nextCursor, '/code-review '.length);
  });

  it('keeps surrounding text intact', () => {
    const text = '/rev on the diff';
    const match = detectSlashSkillQuery(text, 4);
    assert.ok(match);
    const { nextText, nextCursor } = applySlashSkillSelection(text, match, {
      id: 'code-review',
      name: 'Code Review',
    });
    assert.equal(nextText, '/code-review on the diff');
    assert.equal(nextCursor, '/code-review '.length);
    assert.equal(nextText.slice(nextCursor), 'on the diff');
  });

  it('handles a bare `/` plus a trailing newline', () => {
    const text = '/\nbody';
    const match = detectSlashSkillQuery(text, 1);
    assert.ok(match);
    const { nextText, nextCursor } = applySlashSkillSelection(text, match, {
      id: 'code-review',
      name: 'Code Review',
    });
    assert.equal(nextText, '/code-review\nbody');
    assert.equal(nextCursor, '/code-review'.length);
  });

  it('handles a token in the middle of a message', () => {
    const text = '先 /rev 再看';
    const match = detectSlashSkillQuery(text, 6);
    assert.ok(match);
    const { nextText, nextCursor } = applySlashSkillSelection(text, match, {
      id: 'code-review',
      name: 'Code Review',
    });
    assert.equal(nextText, '先 /code-review 再看');
    assert.equal(nextText.slice(nextCursor), '再看');
  });
});

describe('expandSlashSkillForSend', () => {
  const skills: SlashSkillItem[] = [
    skill({ id: 'code-review', name: 'Code Review', description: 'review' }),
    skill({ id: 'handover', name: '交接简报', description: 'handover' }),
    skill({ id: 'off', name: 'Off', description: 'off', enabled: false }),
    skill({ id: 'ops-only', name: 'Ops Only', description: 'ops', scope: 'operator' }),
  ];

  it('expands `/id` + body into a read_skill instruction', () => {
    const res = expandSlashSkillForSend('/code-review 看看这个 diff', skills, null);
    assert.equal(res.matchedSkill?.id, 'code-review');
    assert.equal(
      res.text,
      '请先调用 read_skill("code-review") 读取并严格遵循技能「Code Review」完成以下请求：\n看看这个 diff',
    );
  });

  it('expands `/id` with no body into the bare instruction', () => {
    const res = expandSlashSkillForSend('/code-review', skills, null);
    assert.equal(res.matchedSkill?.id, 'code-review');
    assert.equal(
      res.text,
      '请先调用 read_skill("code-review") 读取并严格遵循技能「Code Review」执行。',
    );
  });

  it('matches by skill name, case-insensitively, and preserves multi-line bodies', () => {
    const byName = expandSlashSkillForSend('/CODE REVIEW\nline1\nline2', skills, null);
    assert.equal(byName.matchedSkill?.id, 'code-review');
    assert.ok(byName.text.endsWith('完成以下请求：\nline1\nline2'));

    const zh = expandSlashSkillForSend('  /交接简报 生成交接', skills, null);
    assert.equal(zh.matchedSkill?.id, 'handover');
    assert.ok(zh.text.includes('read_skill("handover")'));
    assert.ok(zh.text.endsWith('生成交接'));
  });

  it('passes through unknown tokens, paths and plain text unchanged', () => {
    for (const text of [
      '/etc/hosts 是什么',
      '/unknown skill',
      '普通消息 /code-review',
      'https://example.com/code-review',
      '',
    ]) {
      const res = expandSlashSkillForSend(text, skills, null);
      assert.equal(res.text, text);
      assert.equal(res.matchedSkill, null);
    }
  });

  it('ignores disabled and operator-only skills', () => {
    const off = expandSlashSkillForSend('/off 你好', skills, null);
    assert.equal(off.matchedSkill, null);
    assert.equal(off.text, '/off 你好');

    const ops = expandSlashSkillForSend('/ops-only 你好', skills, null);
    assert.equal(ops.matchedSkill, null);
    assert.equal(ops.text, '/ops-only 你好');
  });

  it('respects project scoping', () => {
    const scoped = [skill({ id: 'proj-skill', name: 'Proj', projectIds: ['p1'] })];
    assert.equal(expandSlashSkillForSend('/proj-skill 做事', scoped, 'p2').matchedSkill, null);
    assert.equal(expandSlashSkillForSend('/proj-skill 做事', scoped, 'p1').matchedSkill?.id, 'proj-skill');
  });
});

describe('skillOriginLabel', () => {
  it('maps origins to their directory labels', () => {
    assert.equal(skillOriginLabel('builtin'), '平台内置');
    assert.equal(skillOriginLabel('platform'), 'Super Agent');
    assert.equal(skillOriginLabel('agents'), '~/.agents');
    assert.equal(skillOriginLabel('claude'), '~/.claude');
    assert.equal(skillOriginLabel(undefined), 'Super Agent');
  });
});
