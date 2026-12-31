import { GLOBAL_PROJECT_ID, type Project } from '@super-agent/protocol';

export interface ProjectVisibilitySplit {
  boundProjects: Project[];
  visibleProjects: Project[];
  hiddenProjects: Project[];
}

/** True for normal user-bound projects (excludes the built-in global workspace). */
export function isBoundProject(project: Pick<Project, 'id' | 'isGlobal'>): boolean {
  return !project.isGlobal && project.id !== GLOBAL_PROJECT_ID;
}

/** Deduplicate projects by id while preserving incoming array order. */
function dedupeById(projects: readonly Project[]): Project[] {
  const seen = new Set<string>();
  const out: Project[] = [];
  for (const p of projects) {
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    out.push(p);
  }
  return out;
}

/** Split bound projects into visible and hidden lists for the sidebar and settings. */
export function splitProjectsByVisibility(projects: readonly Project[]): ProjectVisibilitySplit {
  const boundProjects = dedupeById(projects).filter(isBoundProject);
  const visibleProjects: Project[] = [];
  const hiddenProjects: Project[] = [];
  for (const p of boundProjects) {
    if (p.hidden) hiddenProjects.push(p);
    else visibleProjects.push(p);
  }
  return { boundProjects, visibleProjects, hiddenProjects };
}

/**
 * Stable ordering for Settings → Project Management: pinned first, then keep
 * existing order / createdAt so toggling visibility never makes rows jump.
 */
export function sortProjectsForSettings(projects: readonly Project[]): Project[] {
  const bound = dedupeById(projects).filter(isBoundProject);
  return bound
    .map((project, index) => ({ project, index }))
    .sort((a, b) => {
      const pinDiff = Number(Boolean(b.project.pinned)) - Number(Boolean(a.project.pinned));
      if (pinDiff !== 0) return pinDiff;
      return a.index - b.index;
    })
    .map((entry) => entry.project);
}

/** Filter projects by name or repository path (case-insensitive substring). */
export function filterProjectsForSettings(
  projects: readonly Project[],
  query: string,
): Project[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [...projects];
  return projects.filter(
    (p) =>
      p.name.toLowerCase().includes(trimmed) ||
      p.repoPath.toLowerCase().includes(trimmed),
  );
}

/**
 * When a project is hidden, determine whether the active project id should
 * smoothly transition to the first remaining visible project.
 * Returns null when no switch is needed.
 */
export function resolveFallbackVisibleProjectId(
  projects: readonly Project[],
  activeProjectId: string | null,
): string | null {
  if (!activeProjectId || activeProjectId === GLOBAL_PROJECT_ID) return null;
  const { visibleProjects, hiddenProjects } = splitProjectsByVisibility(projects);
  const isActiveHidden = hiddenProjects.some((p) => p.id === activeProjectId);
  if (!isActiveHidden) return null;
  return visibleProjects[0]?.id ?? null;
}
