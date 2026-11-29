export type WorkspacePeerConnectivity = {
  readonly isOnline: () => boolean;
  readonly subscribe: (listener: (online: boolean) => void) => () => void;
};

export async function waitForWorkspacePeerConnectivity(
  connectivity: WorkspacePeerConnectivity, deadline: number, signal: AbortSignal,
): Promise<void> {
  while (!connectivity.isOnline() && !signal.aborted && Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      const subscription: { unsubscribe?: () => void } = {};
      let settled = false;
      const finish = () => {
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        subscription.unsubscribe?.();
        resolve();
      };
      const timer = setTimeout(finish, deadline - Date.now());
      signal.addEventListener("abort", finish, { once: true });
      subscription.unsubscribe = connectivity.subscribe((online) => { if (online) finish(); });
      if (settled) subscription.unsubscribe();
      else if (signal.aborted || connectivity.isOnline()) finish();
    });
  }
}

export class WorkspaceReviewReadiness {
  private readonly listeners = new Set<() => void>();

  constructor(private readonly timeoutMs: number) {}

  readonly notify = () => {
    for (const listener of this.listeners) listener();
  };

  async wait(settled: () => boolean, signal?: AbortSignal, timeoutMs = this.timeoutMs) {
    if (settled() || signal?.aborted) return;
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        this.listeners.delete(check);
        resolve();
      };
      const check = () => {
        if (settled()) finish();
      };
      const timer = setTimeout(finish, timeoutMs);
      this.listeners.add(check);
      signal?.addEventListener("abort", finish, { once: true });
      if (signal?.aborted) finish();
      else check();
    });
  }
}
