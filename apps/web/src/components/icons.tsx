import type { ReactNode } from 'react';

export interface IconProps {
  size?: number;
  className?: string;
  title?: string;
}

interface IconBaseProps extends IconProps {
  children: ReactNode;
}

function IconBase({ size = 16, className, title, children }: IconBaseProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
    >
      {title ? <title>{title}</title> : null}
      {children}
    </svg>
  );
}

export function IconChevronDown(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m4 6 4 4 4-4" />
    </IconBase>
  );
}

export function IconChevronRight(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m6 4 4 4-4 4" />
    </IconBase>
  );
}

export function IconArrowRight(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M2.5 8h11" />
      <path d="m9.5 4 4 4-4 4" />
    </IconBase>
  );
}

export function IconPlus(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M8 2.5v11M2.5 8h11" />
    </IconBase>
  );
}

export function IconCopy(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="5.25" y="5.25" width="8.25" height="8.25" rx="1.5" />
      <path d="M10.5 5.25V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.25" />
    </IconBase>
  );
}

export function IconCheck(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m2.75 8.25 3.5 3.5 7-7.5" />
    </IconBase>
  );
}

export function IconSettings(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M13.82 6.55L13.82 9.45L12.41 9.1L11.16 11.27L12.17 12.32L9.65 13.77L9.25 12.37L6.75 12.37L6.35 13.77L3.83 12.32L4.84 11.27L3.59 9.1L2.18 9.45L2.18 6.55L3.59 6.9L4.84 4.73L3.83 3.68L6.35 2.23L6.75 3.63L9.25 3.63L9.65 2.23L12.17 3.68L11.16 4.73L12.41 6.9Z" />
      <circle cx="8" cy="8" r="2.15" />
    </IconBase>
  );
}

export function IconShield(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M8 2.25 12.85 4.05v3.55c0 2.98-1.94 5.05-4.85 6.15-2.91-1.1-4.85-3.17-4.85-6.15V4.05L8 2.25Z" />
    </IconBase>
  );
}

export function IconPaperclip(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m14.29 7.37-6.13 6.13a4 4 0 0 1-5.66-5.66l5.71-5.71A2.67 2.67 0 1 1 12 5.89l-5.73 5.71a1.33 1.33 0 0 1-1.89-1.89l5.66-5.65" />
    </IconBase>
  );
}

export function IconSend(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M8 13V3" />
      <path d="m4 7 4-4 4 4" />
    </IconBase>
  );
}

export function IconMore(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="3.5" cy="8" r="0.65" />
      <circle cx="8" cy="8" r="0.65" />
      <circle cx="12.5" cy="8" r="0.65" />
    </IconBase>
  );
}

export function IconPanelRight(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="2.5" y="3" width="11" height="10" rx="1.75" />
      <path d="M10 3v10" />
    </IconBase>
  );
}

export function IconFolder(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M2.25 5.25A1.5 1.5 0 0 1 3.75 3.75h2.07c.4 0 .78.16 1.06.44l1.06 1.06h4.31a1.5 1.5 0 0 1 1.5 1.5v4.5a1.5 1.5 0 0 1-1.5 1.5H3.75a1.5 1.5 0 0 1-1.5-1.5V5.25Z" />
    </IconBase>
  );
}

export function IconGitBranch(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="4.25" cy="3.25" r="1.25" />
      <circle cx="4.25" cy="12.75" r="1.25" />
      <circle cx="11.75" cy="3.25" r="1.25" />
      <path d="M4.25 4.5v7" />
      <path d="M11.75 4.5v1.25a3 3 0 0 1-3 3H7.5c-1.65 0-3.25 1.15-3.25 2.75" />
    </IconBase>
  );
}

export function IconLock(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="3.25" y="7" width="9.5" height="6.5" rx="1.5" />
      <path d="M5.5 7V5.25a2.5 2.5 0 0 1 5 0V7" />
      <path d="M8 9.75v1.25" />
    </IconBase>
  );
}

export function IconSparkles(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M6.75 2.75c.38 2.05 1.55 3.22 3.6 3.6-2.05.38-3.22 1.55-3.6 3.6-.38-2.05-1.55-3.22-3.6-3.6 2.05-.38 3.22-1.55 3.6-3.6Z" />
      <path d="M12.35 8.75c.15.8.65 1.3 1.45 1.45-.8.15-1.3.65-1.45 1.45-.15-.8-.65-1.3-1.45-1.45.8-.15 1.3-.65 1.45-1.45Z" />
    </IconBase>
  );
}

export function IconListTree(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M14 4H5.5M14 8h-5.25M14 12h-5.25" />
      <path d="M2 4v2.75c0 .69.56 1.25 1.25 1.25H5.5" />
      <path d="M2 6.75v4c0 .69.56 1.25 1.25 1.25H5.5" />
    </IconBase>
  );
}

export function IconRefresh(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M13.25 6.25A5.5 5.5 0 0 0 3.55 4.5L2.5 5.65" />
      <path d="M2.5 2.5v3.15h3.15" />
      <path d="M2.75 9.75a5.5 5.5 0 0 0 9.7 1.75l1.05-1.15" />
      <path d="M13.5 13.5v-3.15h-3.15" />
    </IconBase>
  );
}

export function IconSearch(props: IconProps) {
  return (
    <IconBase {...props}>
      <circle cx="7" cy="7" r="4.25" />
      <path d="m10.25 10.25 3.25 3.25" />
    </IconBase>
  );
}

export function IconClose(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m3.5 3.5 9 9M12.5 3.5l-9 9" />
    </IconBase>
  );
}

export function IconCpu(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="4" y="4" width="8" height="8" rx="1.5" />
      <rect x="6.25" y="6.25" width="3.5" height="3.5" rx=".75" />
      <path d="M6 2.25V4M10 2.25V4M6 12v1.75M10 12v1.75M2.25 6H4M2.25 10H4M12 6h1.75M12 10h1.75" />
    </IconBase>
  );
}

export function IconServer(props: IconProps) {
  return (
    <IconBase {...props}>
      <rect x="2.5" y="2.75" width="11" height="4.5" rx="1.25" />
      <rect x="2.5" y="8.75" width="11" height="4.5" rx="1.25" />
      <path d="M5 5h.01M5 11h.01M8 5h3.5M8 11h3.5" />
    </IconBase>
  );
}

export function IconEngineCodex(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="m2.75 4.25 3.9 3.75-3.9 3.75" />
      <path d="M8.75 11.75h4.5" />
    </IconBase>
  );
}

export function IconEngineClaudeCode(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M8 2.25v11.5M2.5 5.1l11 5.8M13.5 5.1 2.5 10.9" />
    </IconBase>
  );
}

export function IconEngineAntigravity(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M8 2.5 12.25 10H3.75L8 2.5Z" />
      <path d="M2.5 11.15c1.35 1.2 3.25 1.85 5.5 1.85s4.15-.65 5.5-1.85" />
    </IconBase>
  );
}

export function IconEnginePi(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M3.5 5.25h9" />
      <path d="M6 5.25v6.5" />
      <path d="M10 5.25v4.25c0 1.2.55 1.95 1.5 2.25" />
    </IconBase>
  );
}

export function IconEngineGrokBuild(props: IconProps) {
  return (
    <IconBase {...props}>
      <path d="M4 12 10.5 4.25" />
      <path d="M11.5 4.25a4.75 4.75 0 1 1-6.5 6.8" />
    </IconBase>
  );
}

export interface EngineIconProps extends IconProps {
  adapterId: string;
}

export function EngineIcon({ adapterId, ...props }: EngineIconProps) {
  switch (adapterId.trim().toLowerCase()) {
    case 'codex':
      return <IconEngineCodex {...props} />;
    case 'claude-code':
      return <IconEngineClaudeCode {...props} />;
    case 'antigravity':
      return <IconEngineAntigravity {...props} />;
    case 'pi':
      return <IconEnginePi {...props} />;
    case 'grok-build':
      return <IconEngineGrokBuild {...props} />;
    default:
      return <IconCpu {...props} />;
  }
}
