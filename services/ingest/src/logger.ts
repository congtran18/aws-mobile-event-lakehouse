import type { Logger } from './handler.js';

type LineWriter = (line: string) => void;

/**
 * JSON lines to CloudWatch Logs. Each line has `level` and `message` first, so
 * Logs Insights can filter on them without parsing free text.
 */
export function createJsonLogger(
  writers: { out: LineWriter; err: LineWriter } = {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  },
): Logger {
  const emit =
    (level: 'info' | 'warn' | 'error', write: LineWriter) =>
    (message: string, fields: Record<string, unknown> = {}) =>
      write(JSON.stringify({ level, message, ...fields }));

  return {
    info: emit('info', writers.out),
    warn: emit('warn', writers.err),
    error: emit('error', writers.err),
  };
}
