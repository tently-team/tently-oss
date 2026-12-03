import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type DbClient, createClient } from '../src/client.js';
import { PgApiKeyRepository } from '../src/repositories/api-key-repository.js';
import { PgMembershipRepository } from '../src/repositories/membership-repository.js';
import { PgOrgRepository } from '../src/repositories/org-repository.js';

/**
 * API keys and their creators — against a real Postgres with the migrations
 * applied. Proves the creator round-trips, and
 * that the auth lookup (`api_key_by_hash`, SECURITY DEFINER) only resolves a key
 * while its creator is still a member of its workspace, while a key with no
 * recorded creator keeps working as before.
 *
 * Run via `pnpm --filter @repo/db test:integration`.
 */

let client: DbClient;
let orgRepo: PgOrgRepository;
let memberRepo: PgMembershipRepository;
let keyRepo: PgApiKeyRepository;

const marker = `keys-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const OWNER = 3_000_000 + Math.floor(Math.random() * 1e6);
const MEMBER = 4_000_000 + Math.floor(Math.random() * 1e6);
let orgId: string;

beforeAll(async () => {
  client = createClient();
  orgRepo = new PgOrgRepository(client);
  memberRepo = new PgMembershipRepository(client);
  keyRepo = new PgApiKeyRepository(client);

  orgId = (await orgRepo.create({ name: `${marker}-org`, githubLogin: marker })).id;
  await memberRepo.upsert({ orgId, githubUserId: OWNER, githubLogin: 'owner', role: 'owner' });
  await memberRepo.upsert({ orgId, githubUserId: MEMBER, githubLogin: 'mona', role: 'member' });
});

afterAll(async () => {
  if (!client) return;
  // Removing the org cascades to its keys and memberships.
  if (orgId) await orgRepo.remove(orgId);
  await client.close();
});

describe('PgApiKeyRepository creators (integration)', () => {
  it('records who minted a key', async () => {
    const created = await keyRepo.create({
      orgId,
      name: 'laptop',
      prefix: 'ab12',
      hashedKey: `hash-creator-${marker}`,
      createdBy: { githubUserId: MEMBER, login: 'mona' },
    });
    expect(created.createdByGithubUserId).toBe(MEMBER);
    expect(created.createdByLogin).toBe('mona');

    const listed = (await keyRepo.listByOrg(orgId)).find((k) => k.id === created.id);
    expect(listed?.createdByGithubUserId).toBe(MEMBER);
    expect(listed?.createdByLogin).toBe('mona');

    const found = await keyRepo.findByHashedKey(`hash-creator-${marker}`);
    expect(found?.id).toBe(created.id);
    expect(found?.createdByGithubUserId).toBe(MEMBER);
    expect(found?.createdByLogin).toBe('mona');
  });

  it('stops resolving a key once its creator leaves the workspace', async () => {
    const hashedKey = `hash-leaver-${marker}`;
    const created = await keyRepo.create({
      orgId,
      name: 'leaver',
      prefix: 'cd34',
      hashedKey,
      createdBy: { githubUserId: MEMBER, login: 'mona' },
    });
    expect((await keyRepo.findByHashedKey(hashedKey))?.id).toBe(created.id);

    await memberRepo.remove(orgId, MEMBER);
    expect(await keyRepo.findByHashedKey(hashedKey)).toBeNull();
    // The row itself is untouched: an owner still sees it in the list.
    expect((await keyRepo.listByOrg(orgId)).some((k) => k.id === created.id)).toBe(true);

    // Rejoining brings it back (it was never revoked).
    await memberRepo.upsert({ orgId, githubUserId: MEMBER, githubLogin: 'mona', role: 'member' });
    expect((await keyRepo.findByHashedKey(hashedKey))?.id).toBe(created.id);
  });

  it('keeps resolving a key with no recorded creator', async () => {
    const hashedKey = `hash-legacy-${marker}`;
    const created = await keyRepo.create({ orgId, name: 'ci', prefix: 'ef56', hashedKey });
    expect(created.createdByGithubUserId).toBeNull();
    expect(created.createdByLogin).toBeNull();
    expect((await keyRepo.findByHashedKey(hashedKey))?.id).toBe(created.id);
  });

  it('never resolves a revoked key', async () => {
    const hashedKey = `hash-revoked-${marker}`;
    const created = await keyRepo.create({
      orgId,
      name: 'old',
      prefix: 'gh78',
      hashedKey,
      createdBy: { githubUserId: OWNER, login: 'owner' },
    });
    await keyRepo.revoke(orgId, created.id);
    expect(await keyRepo.findByHashedKey(hashedKey)).toBeNull();
  });
});
