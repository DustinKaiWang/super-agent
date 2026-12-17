import { useEffect, useRef } from 'react';
import { skillOriginLabel, type SlashSkillItem } from '../lib/skill-slash.ts';
import './slash-skill-menu.css';

export interface SlashSkillMenuProps {
  open: boolean;
  skills: SlashSkillItem[];
  /** Raw text typed after `/` (used for the empty-state copy). */
  query: string;
  activeIndex: number;
  onHoverIndex: (index: number) => void;
  onSelect: (skill: SlashSkillItem) => void;
  onClose: () => void;
}

/**
 * Floating candidate list for `/` slash-skill completion in the composer.
 * Purely presentational: keyboard navigation lives in the composer, this
 * component only renders and reports hover/selection. Rendered as a sibling of
 * the textarea inside `.composer-shell` (which is `position: relative`), so the
 * menu sits flush above the input.
 */
export function SlashSkillMenu({
  open,
  skills,
  query,
  activeIndex,
  onHoverIndex,
  onSelect,
  onClose,
}: SlashSkillMenuProps) {
  const listRef = useRef<HTMLDivElement>(null);

  // Keep the active row inside the scroll viewport as ↑/↓ moves it.
  useEffect(() => {
    if (!open) return;
    const list = listRef.current;
    if (!list) return;
    const active = list.querySelector<HTMLElement>('[data-active="true"]');
    if (!active) return;
    active.scrollIntoView({ block: 'nearest' });
  }, [open, activeIndex, skills.length]);

  if (!open) return null;

  const safeActive = activeIndex >= 0 && activeIndex < skills.length ? activeIndex : -1;

  return (
    <div
      className="slash-skill-menu"
      role="listbox"
      aria-label="技能快捷调用"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="slash-skill-head">
        <span className="slash-skill-title">技能快捷调用</span>
        <span className="slash-skill-hint">↑↓ 选择 · Enter / Tab 插入 · Esc 关闭</span>
      </div>

      {skills.length === 0 ? (
        <div className="slash-skill-empty" title={query ? `/${query}` : undefined}>
          未匹配到已启用的 Skill，可在「设置 → 技能」开启更多目录
        </div>
      ) : (
        <div className="slash-skill-list" ref={listRef}>
          {skills.map((skill, index) => {
            const active = index === safeActive;
            const origin = skillOriginLabel(skill.origin);
            return (
              <div
                key={skill.id}
                role="option"
                aria-selected={active}
                data-active={active ? 'true' : 'false'}
                className={`slash-skill-row ${active ? 'is-active' : ''}`}
                title={skill.description || skill.name}
                onMouseEnter={() => onHoverIndex(index)}
                onMouseDown={(e) => {
                  // Keep focus in the textarea so the composer state survives the click.
                  e.preventDefault();
                  onSelect(skill);
                }}
              >
                <span className="slash-skill-top">
                  <span className="slash-skill-id" title={`/${skill.id}`}>
                    /{skill.id}
                  </span>
                  <span className="slash-skill-name" title={skill.name}>
                    {skill.name}
                  </span>
                  <span className="slash-skill-origin" title={`来源：${origin}`}>
                    {origin}
                  </span>
                </span>
                {skill.description && (
                  <span className="slash-skill-desc" title={skill.description}>
                    {skill.description}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default SlashSkillMenu;
