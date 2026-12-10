export const SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT'] as const;

/** The slice of the Fastify instance the shutdown logic uses. The real server satisfies it structurally. */
export interface ShutdownTarget {
  close(): Promise<unknown>;
  log: {
    info(obj: object, msg: string): unknown;
    error(obj: object, msg: string): unknown;
  };
}

/** The slice of `process` the shutdown logic needs. Tests pass a fake. */
export interface ProcessLike {
  on(signal: (typeof SHUTDOWN_SIGNALS)[number], listener: () => void): unknown;
  exit(code: number): unknown;
}

/**
 * Stops the server on SIGTERM or SIGINT the way Kubernetes expects: stop
 * accepting connections, let in-flight requests finish, then exit 0. A second
 * signal while shutting down is ignored, so a retry cannot cut the drain short.
 */
export function installShutdownHandlers(app: ShutdownTarget, proc: ProcessLike): void {
  let shuttingDown = false;
  for (const signal of SHUTDOWN_SIGNALS) {
    proc.on(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      app.log.info({ signal }, 'shutting down');
      app
        .close()
        .then(() => proc.exit(0))
        .catch((error: unknown) => {
          app.log.error({ error }, 'shutdown failed');
          proc.exit(1);
        });
    });
  }
}
