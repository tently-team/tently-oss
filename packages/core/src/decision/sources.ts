/**
 * Source authority — how much a document's word is worth as evidence that a
 * decision was actually *ratified*, and the gate that decides whether a mined
 * decision may auto-accept into an enforced rule.
 *
 * Pure path logic, no I/O: the worker walks the filesystem and calls in here to
 * decide what to mine and how far to trust it.
 *
 * ## Why this exists
 *
 * The miner used to walk every `*.md` in the checkout in filesystem order and
 * treat a `CHANGELOG.md` exactly like a `CONTRIBUTING.md`. Measured over two
 * indexed repos, source was the single strongest predictor of whether a mined
 * decision was any good:
 *
 * | Source                       | Decisions | Genuinely useful |
 * | ---------------------------- | --------: | ---------------: |
 * | `CONTRIBUTING.md`            |         6 |             ~6   |
 * | `docs/adr/**`                |         1 |              1   |
 * | `CHANGELOG.md`               |         4 |              0   |
 * | `README.md`                  |         3 |              0   |
 * | `examples/workflows/README`  |         2 |              0   |
 *
 * The reason is structural, not incidental. A changelog is a log of *features
 * shipped*, written as "now does X" — which the miner faithfully converts into
 * "must do X". A README is usage documentation. A package README describing how a
 * module works produces rules like "buildApp() must assemble the Fastify instance
 * without listening" — a description of the implementation, restated as a law the
 * implementation must obey. And a `*-plan.md` or `*-progress.md` is intent still
 * *in flight*: mining it enforces decisions the team has not made yet.
 *
 * The perverse consequence was that the better a team documented itself, the more
 * junk it got. On one repo, 118 of 147 decisions came from `DOC` provenance while
 * `CLAUDE.md` — the repo's actual engineering contract — yielded three.
 *
 * So the default is **exclude**. A document earns its way in by being a place
 * teams put ratified rules on purpose, not by happening to contain the word
 * "must".
 *
 * The README row above is the one that needed refining rather than obeying. A
 * README really does mine into noise *as a whole file* — but excluding it
 * outright also discarded real rules, and on a project whose only documentation
 * is a README it left nothing to mine at all. This repo's own
 * `packages/core/README.md` states "No imports of `pg`, `openai`, `fs`" under a
 * `## Rules` heading and nowhere else. So a README is read for the sections a
 * team files rules under and nothing else — see {@link isSectionScopedSource}.
 */

import type { DecisionTier } from './schema.js';

/**
 * How far a source is trusted as evidence of a ratified decision.
 *
 * - `CANONICAL` — written to *be* the rules: `CLAUDE.md`, `CONTRIBUTING.md`,
 *   ADRs, `.cursorrules`. Eligible for auto-accept.
 * - `SUPPORTING` — deliberate prose that may state real rules, but is not the
 *   rulebook (general `docs/**`). Mined, never auto-accepted.
 * - `EXCLUDED` — never mined.
 */
export type SourceAuthority = 'CANONICAL' | 'SUPPORTING' | 'EXCLUDED';

/**
 * Exact root-level filenames written to hold a team's rules. Matched
 * case-insensitively on the basename, at any depth — a nested `CONTRIBUTING.md`
 * in a monorepo package is still a rules file for that package.
 */
const CANONICAL_BASENAMES = new Set([
  'claude.md',
  'agents.md',
  'contributing.md',
  'architecture.md',
  'conventions.md',
]);

/**
 * Directory segments whose contents are canonical: architecture decision records
 * and their neighbours. Matched as a whole path segment, so `docs/adr/0001.md`
 * and `decisions/002-foo.md` qualify but `adrian-notes.md` does not.
 */
const CANONICAL_DIRS = new Set(['adr', 'adrs', 'decisions', 'architecture', 'rules']);

/**
 * Basenames that are never a source of decisions, at any depth.
 *
 * `changelog.md` is here on measured evidence: a changelog is a log of features
 * shipped, written as "now does X", which a miner converts into "must do X". It
 * states nothing a reviewer could check a diff against.
 *
 * `readme.md` is deliberately **not** here — it is section-scoped instead (see
 * {@link isSectionScopedSource}), because its rules sections are worth reading
 * even though the rest of it is not.
 */
const EXCLUDED_BASENAMES = new Set([
  'changelog.md',
  'license.md',
  'code_of_conduct.md',
  'history.md',
  'notes.md',
  'todo.md',
]);

/**
 * Directory segments never walked for decisions: sample code, agent skill
 * definitions, vendored trees, and build output.
 */
const EXCLUDED_DIRS = new Set([
  'examples',
  'example',
  'samples',
  'fixtures',
  '__fixtures__',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.turbo',
  'coverage',
  '.git',
  '.venv',
  'vendor',
  'templates',
]);

/**
 * Filename suffixes marking a document as work-in-progress rather than ratified
 * rule: `migration-plan.md`, `security-audit.md`, `rewrite-progress.md`.
 * These describe what a team is *considering*, and mining them enforces decisions
 * nobody has agreed to.
 */
const IN_FLIGHT_SUFFIXES = ['-plan.md', '-audit.md', '-progress.md', '-proposal.md', '-rfc.md'];

/** Split a repo-relative path into lower-cased segments, tolerating either separator. */
function segments(path: string): string[] {
  return path
    .toLowerCase()
    .split(/[/\\]+/)
    .filter((s) => s.length > 0 && s !== '.');
}

/**
 * Classify a repo-relative markdown path by how far its contents are trusted.
 *
 * Exclusions win over everything: a `docs/examples/README.md` is excluded even
 * though it sits under `docs/`. Anything not positively recognised is `EXCLUDED`
 * — see the module docstring for why the default is closed.
 */
export function classifySourceAuthority(path: string): SourceAuthority {
  const parts = segments(path);
  if (parts.length === 0) return 'EXCLUDED';

  const basename = parts[parts.length - 1] as string;
  const dirs = parts.slice(0, -1);

  // --- Exclusions first, so nothing below can promote a denied path. ---
  if (dirs.some((d) => EXCLUDED_DIRS.has(d))) return 'EXCLUDED';
  // Any dot-directory (.claude/, .github/, .cursor/…) except the rules files
  // explicitly recognised as canonical below.
  if (dirs.some((d) => d.startsWith('.')) && !dirs.includes('.cursor')) return 'EXCLUDED';
  if (EXCLUDED_BASENAMES.has(basename)) return 'EXCLUDED';
  if (IN_FLIGHT_SUFFIXES.some((suffix) => basename.endsWith(suffix))) return 'EXCLUDED';

  // --- Canonical: written to be the rulebook. ---
  if (CANONICAL_BASENAMES.has(basename)) return 'CANONICAL';
  if (basename.startsWith('.cursorrules')) return 'CANONICAL';
  if (dirs.some((d) => CANONICAL_DIRS.has(d))) return 'CANONICAL';
  // `.cursor/rules/*.mdc` — Cursor's rules location.
  if (dirs.includes('.cursor') && dirs.includes('rules')) return 'CANONICAL';

  // --- Supporting: deliberate prose under docs/, but not the rulebook. ---
  if (dirs.includes('docs') || dirs.includes('doc')) return 'SUPPORTING';

  // A README is supporting rather than excluded, but only its decision-bearing
  // sections are ever read — see `isSectionScopedSource`.
  if (basename === 'readme.md') return 'SUPPORTING';

  return 'EXCLUDED';
}

/**
 * Headings under which teams put actual rules, as opposed to description.
 *
 * Deliberately tight, and calibrated against real files. `architecture` is
 * **not** here: in practice it heads a description of how the system is put
 * together ("`AgentLoop` mirrors `agent_loop.py`"), which is exactly the
 * implementation-description noise the miner must not turn into rules. The
 * headings that survived are the ones whose content is normative by convention.
 */
const DECISION_SECTION_HEADINGS = [
  'rules',
  'conventions',
  'principles',
  'guidelines',
  'constraints',
  'invariants',
  'decisions',
  'design decisions',
  'architecture decisions',
];

/**
 * Whether only part of this document should be read.
 *
 * A README is the case this exists for. Mining one whole was measured as pure
 * noise — 3 decisions from one repo's README with none worth keeping, and ~115
 * from another's package READMEs — because most of a README is installation
 * steps, feature lists, and explanations of how a module works, all of which a
 * miner converts into rules that break nothing.
 *
 * But excluding the file wholesale threw away real decisions with it. This
 * repo's own `packages/core/README.md` carries a `## Rules` section stating "No
 * imports of `pg`, `openai`, `fs`… If you reach for I/O, it belongs in `db`,
 * `llm`, `github`, or `worker`" — a genuine, checkable constraint that no other
 * file states. On a small project whose only documentation is a README, a
 * blanket exclusion mines nothing at all.
 *
 * So a README is read, but only the sections a team files rules under. If it has
 * none, it yields nothing and costs no extraction call.
 */
export function isSectionScopedSource(path: string): boolean {
  const parts = segments(path);
  return parts[parts.length - 1] === 'readme.md';
}

/**
 * Return only the decision-bearing sections of a markdown document, or an empty
 * string when it has none.
 *
 * A section runs from a heading matching {@link DECISION_SECTION_HEADINGS} to
 * the next heading at the same or shallower level, so a `## Rules` block ends at
 * the next `##` but keeps its own `###` subsections.
 */
export function extractDecisionSections(content: string): string {
  const lines = content.split('\n');
  const kept: string[] = [];
  let capturingAtDepth: number | null = null;

  for (const line of lines) {
    const heading = /^(#{1,6})\s+(.*?)\s*$/.exec(line);
    if (heading) {
      const depth = (heading[1] as string).length;
      const text = (heading[2] as string)
        .toLowerCase()
        .replace(/[^a-z ]+/g, ' ')
        .trim();
      const isDecisionHeading = DECISION_SECTION_HEADINGS.some(
        (h) => text === h || text.startsWith(`${h} `),
      );

      if (isDecisionHeading) {
        capturingAtDepth = depth;
        kept.push(line);
        continue;
      }
      // A heading at the same or shallower depth closes the captured section;
      // a deeper one is a subsection of it and stays.
      if (capturingAtDepth !== null && depth <= capturingAtDepth) {
        capturingAtDepth = null;
      }
    }
    if (capturingAtDepth !== null) kept.push(line);
  }

  return kept.join('\n').trim();
}

/** Whether a source is worth spending an extraction call on. */
export function isMineableSource(path: string): boolean {
  return classifySourceAuthority(path) !== 'EXCLUDED';
}

/** Confidence at/above which a canonical-source decision auto-accepts as enforced. */
export const AUTO_ACCEPT_CONFIDENCE = 0.8;

/**
 * Decide whether a mined candidate becomes an enforced `MINED` decision or waits
 * as a `PROPOSED` one.
 *
 * Auto-accept requires **both** a canonical source and high model confidence.
 * Confidence alone was the old gate, and it does not work: the score is
 * self-reported by the same model, in the same call that proposed the decision,
 * and it clusters high. Measured on one repo, that gate auto-accepted 23 of 36
 * decisions at roughly 35% precision — two thirds of what was being enforced on
 * real PRs was junk. Restricting auto-accept to canonical sources lifts it to
 * ~85% on the same set, because a rule someone wrote into `CONTRIBUTING.md` or an
 * ADR was ratified by a human before the miner ever saw it.
 *
 * Everything else stays `PROPOSED` regardless of score — including a 0.95 from a
 * PR comment.
 */
export function resolveMinedTier(args: {
  authority: SourceAuthority;
  confidence: number;
}): DecisionTier {
  return args.authority === 'CANONICAL' && args.confidence >= AUTO_ACCEPT_CONFIDENCE
    ? 'MINED'
    : 'PROPOSED';
}

/**
 * Regions injected into a repo's markdown by another tool, stripped before
 * mining.
 *
 * Real case: a repo's `CLAUDE.md` and `AGENTS.md` were byte-identical and 100%
 * GitNexus-injected boilerplate — "MUST run impact analysis before editing any
 * symbol", "NEVER rename symbols with find-and-replace". Those are instructions
 * to an *agent* about using a tool, not decisions a team made about its
 * codebase, and they sit in the highest-authority file in the repo. Without this
 * strip they would mine as canonical, auto-accepted rules.
 *
 * Matches the `<!-- name:start --> … <!-- name:end -->` convention that
 * injection tools use to find their own content again.
 */
const GENERATED_BLOCK_RE = /<!--\s*([\w-]+):start\s*-->[\s\S]*?<!--\s*\1:end\s*-->/g;

/** Markers meaning "everything below/above is machine-written". */
const GENERATED_FILE_MARKERS = [
  '<!-- generated by',
  '<!-- auto-generated',
  '<!-- do not edit',
  '# generated by',
];

/**
 * Strip machine-generated regions from a markdown document. Returns the
 * remaining human-authored text (trimmed), which may be empty — a document that
 * is *entirely* generated has nothing to mine and the caller should skip it.
 */
export function stripGeneratedBlocks(content: string): string {
  return content.replace(GENERATED_BLOCK_RE, '').trim();
}

/** Whether a document declares itself machine-generated in its opening lines. */
export function isGeneratedDocument(content: string): boolean {
  const head = content.slice(0, 500).toLowerCase();
  return GENERATED_FILE_MARKERS.some((marker) => head.includes(marker));
}
