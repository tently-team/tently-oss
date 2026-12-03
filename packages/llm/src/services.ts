/**
 * Service detection — one classification call over a repo's structure listing,
 * returning the validated service manifest the dashboard groups decisions under.
 *
 * The LLM half of detection: the schemas + the pure decision→service matcher
 * live in `@repo/core`; the filesystem walk that produces the structure listing
 * lives in the worker; this function is the shared model call. It never throws —
 * a bad/empty response (or an unconfigured no-op model) yields `[]`, and the
 * caller falls back to a structural manifest.
 */
import type { CallAttribution, ServiceManifest } from '@repo/core';
import { serviceDetectionResultSchema, wrapUntrusted } from '@repo/core';
import { generateObject } from 'ai';
import type { GetModel } from './factory.js';
import { DEFAULT_EXTRACTION_MAX_RETRIES } from './mining.js';

/** Output-token ceiling for detection — a manifest is short (a handful of services). */
const DETECT_MAX_TOKENS = 2000;

/** Repo names/paths are untrusted; cap the structure listing before it reaches the model. */
const DETECT_MAX_STRUCTURE_CHARS = 16000;

/** Lowercase kebab slug for a stable grouping key. */
function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Classify a repo's structure into its services. `structure` is a rendered
 * listing of the repo's packages/dirs (name, path, key deps) built by the
 * caller. Never throws; returns `[]` on any failure so the caller can fall back.
 */
export async function classifyServices(args: {
  getModel: GetModel;
  systemPrompt: string;
  /** Rendered repo-structure listing (packages, paths, signals). Untrusted. */
  structure: string;
  attribution?: CallAttribution;
  maxOutputTokens?: number;
  maxRetries?: number;
  onError?: (err: unknown) => void;
}): Promise<ServiceManifest> {
  const { getModel, systemPrompt, structure, attribution } = args;
  if (structure.trim().length === 0) return [];

  const text =
    structure.length > DETECT_MAX_STRUCTURE_CHARS
      ? structure.slice(0, DETECT_MAX_STRUCTURE_CHARS)
      : structure;

  try {
    const { object } = await generateObject({
      model: getModel('classification', attribution),
      schema: serviceDetectionResultSchema,
      system: systemPrompt,
      prompt: [
        wrapUntrusted(text, 'repo structure to classify'),
        '',
        'Group this repo into its real services, following the rules in your instructions.',
        'Every service must own at least one path glob drawn from the paths above.',
      ].join('\n'),
      maxOutputTokens: args.maxOutputTokens ?? DETECT_MAX_TOKENS,
      maxRetries: args.maxRetries ?? DEFAULT_EXTRACTION_MAX_RETRIES,
    });

    const seen = new Set<string>();
    const manifest: ServiceManifest = [];
    for (const svc of object.services) {
      const label = svc.label.trim();
      const globs = svc.globs.map((g) => g.trim()).filter((g) => g.length > 0);
      // A service with no label or no globs can't be rendered or matched — drop it.
      if (label.length === 0 || globs.length === 0) continue;
      let key = slugify(svc.key) || slugify(label);
      if (key.length === 0) continue;
      // Keys are grouping identities — de-dupe so two services never collide.
      if (seen.has(key)) {
        let n = 2;
        while (seen.has(`${key}-${n}`)) n++;
        key = `${key}-${n}`;
      }
      seen.add(key);
      manifest.push({ key, label, description: svc.description.trim(), globs });
    }
    return manifest;
  } catch (err) {
    args.onError?.(err);
    return [];
  }
}
