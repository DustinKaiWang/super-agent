export interface ProjectWriteLockStatus {
  projectId: string;
  holderId: string | null;
  reason?: string;
  acquiredAt?: string;
  queueLength: number;
  queuedHolderIds: string[];
}

export interface AcquireLockOptions {
  reason?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ProjectWriteLockManagerOptions {
  onHolderChange?: (projectId: string, holderId: string | null) => void;
}

interface QueuedLockRequest {
  readonly holderId: string;
  readonly reason?: string;
  readonly resolve: (release: () => void) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
}

interface ProjectLockState {
  holderId: string | null;
  holderToken: symbol | null;
  reason: string | undefined;
  acquiredAt: string | undefined;
  readonly queue: QueuedLockRequest[];
  readonly waiterIds: Set<string>;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(
    typeof reason === 'string' && reason.length > 0
      ? reason
      : 'Write lock acquisition aborted',
  );
  error.name = 'AbortError';
  return error;
}

function timeoutError(projectId: string, timeoutMs?: number): Error {
  const duration = timeoutMs === undefined ? '' : ` after ${timeoutMs}ms`;
  const error = new Error(`Write lock timeout for project ${projectId}: timed out${duration}`);
  error.name = 'TimeoutError';
  return error;
}

export class ProjectWriteLockManager {
  private readonly projects = new Map<string, ProjectLockState>();
  private readonly onHolderChange:
    | ((projectId: string, holderId: string | null) => void)
    | undefined;

  constructor(options: ProjectWriteLockManagerOptions = {}) {
    this.onHolderChange = options.onHolderChange;
  }

  tryAcquire(projectId: string, holderId: string, reason?: string): (() => void) | null {
    const state = this.getOrCreateState(projectId);
    if (state.holderId !== null || state.queue.length > 0) return null;
    const token = this.assignHolder(projectId, state, holderId, reason);
    return this.createRelease(projectId, holderId, token);
  }

  acquire(
    projectId: string,
    holderId: string,
    opts: AcquireLockOptions = {},
  ): Promise<() => void> {
    const { reason, signal, timeoutMs } = opts;
    const existing = this.projects.get(projectId);

    if (existing?.holderId === holderId) {
      return Promise.reject(new Error(`Write lock already held by ${holderId}`));
    }
    if (existing?.waiterIds.has(holderId) === true) {
      return Promise.reject(new Error(`Write lock already queued by ${holderId}`));
    }
    if (signal?.aborted === true) {
      return Promise.reject(abortError(signal));
    }
    if (existing === undefined || (existing.holderId === null && existing.queue.length === 0)) {
      const state = existing ?? this.getOrCreateState(projectId);
      const token = this.assignHolder(projectId, state, holderId, reason);
      return Promise.resolve(this.createRelease(projectId, holderId, token));
    }
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      return Promise.reject(timeoutError(projectId, timeoutMs));
    }

    const state = existing;
    return new Promise<() => void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (onAbort !== undefined && signal !== undefined) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const waiter: QueuedLockRequest = {
        holderId,
        reason,
        resolve,
        reject,
        cleanup,
      };

      const removeWithError = (error: Error): void => {
        if (!this.removeWaiter(state, waiter)) return;
        cleanup();
        reject(error);
      };

      state.queue.push(waiter);
      state.waiterIds.add(holderId);

      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          removeWithError(timeoutError(projectId, timeoutMs));
        }, timeoutMs);
      }
      if (signal !== undefined) {
        onAbort = () => {
          removeWithError(abortError(signal));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }
  release(projectId: string, holderId: string): boolean {
    const state = this.projects.get(projectId);
    if (
      state === undefined ||
      state.holderId !== holderId ||
      state.holderToken === null
    ) {
      return false;
    }
    return this.releaseByToken(projectId, holderId, state.holderToken);
  }

  getStatus(projectId: string): ProjectWriteLockStatus {
    const state = this.projects.get(projectId);
    if (state === undefined) {
      return {
        projectId,
        holderId: null,
        queueLength: 0,
        queuedHolderIds: [],
      };
    }
    return {
      projectId,
      holderId: state.holderId,
      ...(state.reason !== undefined ? { reason: state.reason } : {}),
      ...(state.acquiredAt !== undefined ? { acquiredAt: state.acquiredAt } : {}),
      queueLength: state.queue.length,
      queuedHolderIds: state.queue.map((waiter) => waiter.holderId),
    };
  }

  isLocked(projectId: string): boolean {
    const state = this.projects.get(projectId);
    return state !== undefined && state.holderId !== null;
  }

  resetProject(projectId: string, reason?: string): void {
    const state = this.projects.get(projectId);
    if (state === undefined) return;
    const hadHolder = state.holderId !== null;
    this.projects.delete(projectId);

    while (state.queue.length > 0) {
      const waiter = state.queue.shift();
      if (waiter === undefined) continue;
      state.waiterIds.delete(waiter.holderId);
      waiter.cleanup();
      const detail = reason !== undefined && reason.length > 0 ? `: ${reason}` : '';
      waiter.reject(new Error(`Write lock for project ${projectId} was reset${detail}`));
    }

    state.holderId = null;
    state.holderToken = null;
    state.reason = undefined;
    state.acquiredAt = undefined;
    state.waiterIds.clear();
    if (hadHolder) this.notifyHolderChange(projectId, null);
  }

  private createState(): ProjectLockState {
    return {
      holderId: null,
      holderToken: null,
      reason: undefined,
      acquiredAt: undefined,
      queue: [],
      waiterIds: new Set<string>(),
    };
  }

  private getOrCreateState(projectId: string): ProjectLockState {
    const existing = this.projects.get(projectId);
    if (existing !== undefined) return existing;
    const state = this.createState();
    this.projects.set(projectId, state);
    return state;
  }

  private assignHolder(
    projectId: string,
    state: ProjectLockState,
    holderId: string,
    reason: string | undefined,
  ): symbol {
    const token = Symbol(holderId);
    state.holderId = holderId;
    state.holderToken = token;
    state.reason = reason;
    state.acquiredAt = new Date().toISOString();
    this.notifyHolderChange(projectId, holderId);
    return token;
  }

  private createRelease(projectId: string, holderId: string, token: symbol): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.releaseByToken(projectId, holderId, token);
    };
  }

  private releaseByToken(projectId: string, holderId: string, token: symbol): boolean {
    const state = this.projects.get(projectId);
    if (
      state === undefined ||
      state.holderId !== holderId ||
      state.holderToken !== token
    ) {
      return false;
    }

    const next = state.queue.shift();
    if (next !== undefined) {
      state.waiterIds.delete(next.holderId);
      next.cleanup();
      const nextToken = Symbol(next.holderId);
      state.holderId = next.holderId;
      state.holderToken = nextToken;
      state.reason = next.reason;
      state.acquiredAt = new Date().toISOString();
      this.notifyHolderChange(projectId, next.holderId);
      next.resolve(this.createRelease(projectId, next.holderId, nextToken));
      return true;
    }

    state.holderId = null;
    state.holderToken = null;
    state.reason = undefined;
    state.acquiredAt = undefined;
    state.waiterIds.clear();
    this.projects.delete(projectId);
    this.notifyHolderChange(projectId, null);
    return true;
  }

  private removeWaiter(state: ProjectLockState, waiter: QueuedLockRequest): boolean {
    const index = state.queue.indexOf(waiter);
    if (index === -1) return false;
    state.queue.splice(index, 1);
    state.waiterIds.delete(waiter.holderId);
    return true;
  }

  private notifyHolderChange(projectId: string, holderId: string | null): void {
    if (this.onHolderChange === undefined) return;
    try {
      this.onHolderChange(projectId, holderId);
    } catch {
      return;
    }
  }
}
