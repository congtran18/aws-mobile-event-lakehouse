import { describe, expect, it, vi } from 'vitest';
import {
  installShutdownHandlers,
  type ProcessLike,
  SHUTDOWN_SIGNALS,
  type ShutdownTarget,
} from '../src/shutdown.js';

/** A process stand-in that records listeners so tests can fire signals on demand. */
function fakeProcess() {
  const listeners = new Map<string, () => void>();
  const on = vi.fn((signal: string, listener: () => void) => {
    listeners.set(signal, listener);
  });
  const exit = vi.fn();
  const proc: ProcessLike = { on, exit };
  const fire = (signal: string) => listeners.get(signal)?.();
  return { proc, on, exit, fire };
}

function fakeApp(close = vi.fn().mockResolvedValue(undefined)) {
  const log = { info: vi.fn(), error: vi.fn() };
  const app: ShutdownTarget = { close, log };
  return { app, close, log };
}

/** Lets pending promise callbacks run. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('installShutdownHandlers', () => {
  it('listens for SIGTERM and SIGINT', () => {
    const { proc, on } = fakeProcess();
    installShutdownHandlers(fakeApp().app, proc);

    expect(on.mock.calls.map((call) => call[0])).toEqual([...SHUTDOWN_SIGNALS]);
  });

  it('closes the server and exits 0 after a clean drain', async () => {
    const { proc, exit, fire } = fakeProcess();
    const { app, close } = fakeApp();
    installShutdownHandlers(app, proc);

    fire('SIGTERM');
    await flush();

    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('exits 1 when the drain fails', async () => {
    const { proc, exit, fire } = fakeProcess();
    const { app, log } = fakeApp(vi.fn().mockRejectedValue(new Error('socket busy')));
    installShutdownHandlers(app, proc);

    fire('SIGINT');
    await flush();

    expect(exit).toHaveBeenCalledWith(1);
    expect(log.error).toHaveBeenCalled();
  });

  it('ignores a second signal, so a retry cannot cut the drain short', async () => {
    const { proc, fire } = fakeProcess();
    const { app, close } = fakeApp();
    installShutdownHandlers(app, proc);

    fire('SIGTERM');
    fire('SIGINT');
    fire('SIGTERM');
    await flush();

    expect(close).toHaveBeenCalledTimes(1);
  });
});
