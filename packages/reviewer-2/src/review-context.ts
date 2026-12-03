/**
 * ReviewContext — what one review has put in front of the model: the diff, the
 * changed symbols, and every piece of code a tool returned. Tools write to it as
 * they run; `report_finding` reads it to refuse a regression that names code the
 * model never saw (a caller picked from a list and never opened).
 */

import type { ImpactZone } from './ports.js';

/** A plain identifier: the only shape {@link symbolIdentifier} will check. */
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/**
 * The identifier a reported symbol names, for the seen-code check:
 * `src/a.ts:resolve` → `resolve`, `Server.listen()` → `listen`. A description
 * ("callers that pass a URL") has none and is not checked.
 */
export function symbolIdentifier(symbol: string): string | undefined {
  let s = symbol.trim().replace(/\(\)$/, '');
  const qualifier = Math.max(s.lastIndexOf(':'), s.lastIndexOf('#'));
  if (qualifier >= 0) s = s.slice(qualifier + 1);
  else if (s.includes('/')) return undefined;
  s = s.split('.').at(-1) ?? s;
  return IDENTIFIER.test(s) ? s : undefined;
}

export class ReviewContext {
  private readonly code: string[] = [];
  private joined: string | null = null;
  /** Line ranges already put in front of the model, per file key (see {@link markShown}). */
  private readonly shown = new Map<string, Array<[number, number]>>();

  constructor(diff: string) {
    this.addCode(diff);
  }

  /** Record code the model was shown (the diff, a file read). */
  addCode(text: string): void {
    if (!text) return;
    this.code.push(text);
    this.joined = null;
  }

  /**
   * Record a graph result. `changedAreSeen` marks the changed symbols as seen:
   * true for the diff's own symbols (they are in the diff), false for a file the
   * model asked about.
   */
  addZone(zone: ImpactZone, changedAreSeen: boolean): void {
    if (changedAreSeen) this.addCode(zone.changed.map((n) => n.name).join('\n'));
  }

  /**
   * Record that lines `start..end` (1-based, inclusive) of a file were shown. The
   * key is the path, or `old:<path>` for the version before the PR.
   */
  markShown(key: string, start: number, end: number): void {
    const ranges = this.shown.get(key) ?? [];
    ranges.push([start, end]);
    this.shown.set(key, ranges);
  }

  /** The parts of `start..end` not shown yet, as inclusive ranges in order. */
  unshown(key: string, start: number, end: number): Array<[number, number]> {
    const ranges = [...(this.shown.get(key) ?? [])].sort((a, b) => a[0] - b[0]);
    const out: Array<[number, number]> = [];
    let from = start;
    for (const [s, e] of ranges) {
      if (e < from || s > end) continue;
      if (s > from) out.push([from, s - 1]);
      from = Math.max(from, e + 1);
      if (from > end) break;
    }
    if (from <= end) out.push([from, end]);
    return out;
  }

  /** True when `identifier` appears as a whole word in code the model was shown. */
  saw(identifier: string): boolean {
    this.joined ??= this.code.join('\n');
    const escaped = identifier.replace(/[$]/g, '\\$');
    return new RegExp(`(^|[^\\w$])${escaped}($|[^\\w$])`).test(this.joined);
  }
}
