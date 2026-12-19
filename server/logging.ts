import { pino } from 'pino';

export const logger = pino({
  base: null,
  redact: { paths: ['args', 'command', 'output', 'content', 'prompt', 'token', 'error', 'err'], remove: true },
});
