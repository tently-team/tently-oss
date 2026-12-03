import type { FastifyServerOptions } from 'fastify';
import type { Config } from '../config.js';

/**
 * Fastify/Pino logger options by environment.
 *
 * - `test`: off — the suite runs quiet, and `app.inject` doesn't need request logs.
 * - `development`: pretty-printed via `pino-pretty` — colorized level, a short
 *   `HH:MM:ss.l` timestamp, and the message, with `pid`/`hostname` dropped so a
 *   local run is actually readable instead of a wall of JSON.
 * - `production`: raw newline-delimited JSON (the Pino default) so a log
 *   aggregator can parse the structured fields.
 */
export function buildLoggerOptions(config: Config): FastifyServerOptions['logger'] {
  if (config.NODE_ENV === 'test') return false;

  if (config.NODE_ENV === 'production') {
    // Structured JSON, one line per event — meant to be shipped, not read.
    return { level: config.LOG_LEVEL };
  }

  return {
    level: config.LOG_LEVEL,
    transport: {
      target: 'pino-pretty',
      options: {
        colorize: true,
        translateTime: 'HH:MM:ss.l',
        // pid/hostname are noise on a laptop; the message + fields are the signal.
        ignore: 'pid,hostname',
        // Put the message first, then any structured fields after it.
        messageFormat: '{msg}',
      },
    },
  };
}
