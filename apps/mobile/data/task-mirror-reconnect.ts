const RECONNECT_DELAY_MS = 1000;

export function scheduleTaskMirrorConnection(options: {
  readonly connectivity: {
    readonly isOnline: () => boolean;
    readonly subscribe: (listener: (online: boolean) => void) => () => void;
  };
  readonly kind: "open" | "reconnect";
  readonly connect: () => void;
}) {
  const { connectivity, connect, kind } = options;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const start = () => {
    if (stopped || !connectivity.isOnline()) return;
    stop();
    connect();
  };
  const check = (online: boolean) => {
    clearTimeout(timer);
    if (stopped || !online) return;
    if (kind === "open") start();
    else timer = setTimeout(start, RECONNECT_DELAY_MS);
  };
  const unsubscribe = connectivity.subscribe(check);
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    unsubscribe();
  };
  check(connectivity.isOnline());
  return stop;
}
