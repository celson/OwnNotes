import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SupabaseNoteRow } from '../src/crypto/types.js';

// In-memory stand-in for the PostgREST/Realtime surface the service uses.
const h = vi.hoisted(() => ({
  remote: new Map<string, any>(),
  cap: 1000,
  pages: 0,
  failPage: null as number | null,
  pushFail: false,
  offline: false,
  pushSizes: [] as number[],
  onPage: null as null | (() => Promise<void> | void),
  onClaim: null as null | (() => Promise<void> | void),
  claims: 0,
  realtime: null as null | ((payload: any) => Promise<void>),
}));

vi.mock('../src/services/supabase/client.js', () => {
  const query = () => {
    const filters: ((row: any) => boolean)[] = [];
    let orderBy: string | null = null;
    let limit = Infinity;
    let patch: object | null = null;
    const run = async () => {
      const rows = [...h.remote.values()].filter((row) => filters.every((f) => f(row)));
      if (patch) {
        for (const row of rows) h.remote.set(row.id, { ...row, ...patch });
        return { error: null };
      }
      const page = h.pages++;
      await h.onPage?.();
      if (h.offline || h.failPage === page) return { data: null, error: { message: 'fetch failed' } };
      if (orderBy) rows.sort((a, b) => (a.id < b.id ? -1 : 1));
      return { data: rows.slice(0, Math.min(limit, h.cap)).map((r) => ({ ...r })), error: null };
    };
    const builder: any = {
      select: () => builder,
      update: (value: object) => ((patch = value), builder),
      eq: (col: string, value: unknown) => (filters.push((r) => r[col] === value), builder),
      gt: (col: string, value: string) => (filters.push((r) => r[col] > value), builder),
      order: (col: string) => ((orderBy = col), builder),
      limit: (n: number) => ((limit = n), builder),
      upsert: async (input: any) => {
        if (h.offline || h.pushFail) return { error: { message: 'push failed' } };
        const rows = Array.isArray(input) ? input : [input];
        h.pushSizes.push(rows.length);
        for (const row of rows) h.remote.set(row.id, { ...row });
        return { error: null };
      },
      then: (ok: any, fail: any) => run().then(ok, fail),
    };
    return builder;
  };
  const channel: any = {
    on: (_type: string, _filter: unknown, handler: any) => ((h.realtime = handler), channel),
    subscribe: () => channel,
  };
  const client = {
    rpc: async () => {
      h.claims++;
      await h.onClaim?.();
      return { error: null };
    },
    from: () => query(),
    channel: () => channel,
    removeChannel: () => {},
  };
  return { ensureAuthenticated: async () => true, getSupabaseClient: () => client };
});

import { supabaseSync } from '../src/services/supabase/syncService.js';
import { storageAdapter } from '../src/services/storage/indexedDbAdapter.js';
import { vaultKeyManager } from '../src/services/vaultKeyManager.js';
import { importVaultBackup, createVaultBackupObject } from '../src/services/backup.js';
import { generatePhrase, encryptNote, encryptBytes, bytesToBase64, encodeUtf8, wipe } from '../src/crypto/index.js';

// Real ciphertext: remote rows that do not authenticate are never written locally
const rec = (id: string, updatedAt: number) => {
  const key = vaultKeyManager.getKeyCopy();
  const record = encryptNote({ id, title: id, body: '', tags: [], createdAt: 1, updatedAt }, key);
  wipe(key);
  return record;
};

const row = (id: string, updatedAt: number, deleted = false): SupabaseNoteRow => {
  const { nonce, ciphertext } = deleted ? { nonce: '', ciphertext: '' } : rec(id, updatedAt);
  return {
    id,
    vault_id: vaultKeyManager.getVaultId()!,
    nonce,
    ciphertext,
    created_at: deleted ? 0 : 1,
    updated_at: updatedAt,
    is_deleted: deleted,
  };
};

const putRemote = (r: SupabaseNoteRow) => h.remote.set(r.id, r);
const local = async (id: string) => (await storageAdapter.getAllEncrypted()).find((r) => r.id === id);
const tombstone = async (id: string) => (await storageAdapter.getTombstones()).find((t) => t.id === id);

/** What App does for a permanent delete. */
const deletePermanently = async (id: string) => {
  const deletedAt = await storageAdapter.deleteWithTombstone(id);
  await supabaseSync.pushRecord({ id, nonce: '', ciphertext: '', createdAt: 0, updatedAt: deletedAt }, true);
  return deletedAt;
};

beforeEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  vi.restoreAllMocks();
  Object.assign(h, { cap: 1000, pages: 0, failPage: null, pushFail: false, offline: false, onPage: null, onClaim: null, claims: 0, realtime: null });
  h.remote.clear();
  h.pushSizes.length = 0;
  await storageAdapter.resetVault();
  vaultKeyManager.unlock(generatePhrase());
  supabaseSync.resetClaim();
});

describe('vault claim', () => {
  it('does not trust a claim that was reset while its request was pending', async () => {
    h.onClaim = () => {
      h.onClaim = null;
      supabaseSync.resetClaim();
    };
    await supabaseSync.syncAll();
    expect(h.pages).toBe(0);
    expect(supabaseSync.getStatus()).toBe('idle');

    await supabaseSync.syncAll();
    expect(h.claims).toBe(2);
    expect(supabaseSync.getStatus()).toBe('synced');
  });
});

describe('permanent delete', () => {
  it('stays deleted after an offline delete and reconnect', async () => {
    await storageAdapter.saveEncrypted(rec('a', 10));
    putRemote(row('a', 10));

    h.offline = true;
    const deletedAt = await deletePermanently('a');
    expect((await tombstone('a'))?.synced).toBe(0);

    h.offline = false;
    await supabaseSync.syncAll();

    expect(await local('a')).toBeUndefined();
    expect(h.remote.get('a')).toMatchObject({ is_deleted: true, updated_at: deletedAt, ciphertext: '' });
    expect((await tombstone('a'))?.synced).toBe(1);
  });

  it('marks the tombstone synced after a successful pushRecord', async () => {
    await deletePermanently('a');
    expect((await tombstone('a'))?.synced).toBe(1);
  });

  it('lets a newer remote edit win over an older tombstone', async () => {
    const deletedAt = await storageAdapter.deleteWithTombstone('a');
    putRemote(row('a', deletedAt + 100));
    await supabaseSync.syncAll();

    expect((await local('a'))?.updatedAt).toBe(deletedAt + 100);
    expect(await tombstone('a')).toBeUndefined();
  });

  it('pushes an unsynced tombstone that has no remote row', async () => {
    const deletedAt = await storageAdapter.deleteWithTombstone('a');
    await supabaseSync.syncAll();

    expect(h.remote.get('a')).toMatchObject({ is_deleted: true, updated_at: deletedAt });
    expect((await tombstone('a'))?.synced).toBe(1);
  });

  it('keeps the tombstone unsynced when the bulk push fails', async () => {
    await storageAdapter.deleteWithTombstone('a');
    h.pushFail = true;
    await supabaseSync.syncAll();
    expect((await tombstone('a'))?.synced).toBe(0);
  });
});

describe('remote tombstones', () => {
  it('revives a strictly newer local record', async () => {
    await storageAdapter.saveEncrypted(rec('a', 30));
    putRemote(row('a', 20, true));
    await supabaseSync.syncAll();

    expect(await local('a')).toBeDefined();
    expect(h.remote.get('a')).toMatchObject({ is_deleted: false, updated_at: 30 });
  });

  it('deletes an older local record and remembers the delete as synced', async () => {
    await storageAdapter.saveEncrypted(rec('a', 20));
    putRemote(row('a', 20, true));
    putRemote(row('b', 25, true));
    await supabaseSync.syncAll();

    expect(await local('a')).toBeUndefined();
    expect(await tombstone('a')).toEqual({ id: 'a', deletedAt: 20, synced: 1 });
    expect(await tombstone('b')).toEqual({ id: 'b', deletedAt: 25, synced: 1 });
  });

  it('wipes residual ciphertext without changing updated_at', async () => {
    putRemote({ ...row('a', 20, true), nonce: 'left', ciphertext: 'over' });
    await supabaseSync.syncAll();
    expect(h.remote.get('a')).toMatchObject({ nonce: '', ciphertext: '', updated_at: 20 });
  });
});

describe('server row cap', () => {
  it('sees rows beyond the cap, even a cap below the requested limit', async () => {
    h.cap = 100;
    for (let i = 0; i < 250; i++) putRemote(row(`b${String(i).padStart(4, '0')}`, 5, true));
    putRemote(row('z1', 99));
    putRemote(row('z2', 99, true));
    await storageAdapter.saveEncrypted(rec('z1', 10));
    await storageAdapter.saveEncrypted(rec('z2', 10));

    await supabaseSync.syncAll();

    expect(h.remote.get('z1').updated_at).toBe(99);
    expect((await local('z1'))?.updatedAt).toBe(99);
    expect(h.remote.get('z2').is_deleted).toBe(true);
    expect(await local('z2')).toBeUndefined();
    expect(supabaseSync.getStatus()).toBe('synced');
  });

  it('writes nothing when a later page fails', async () => {
    h.cap = 1;
    h.failPage = 1;
    putRemote(row('a', 99));
    putRemote(row('b', 99));
    await storageAdapter.saveEncrypted(rec('c', 10));

    await supabaseSync.syncAll();

    expect(supabaseSync.getStatus()).toBe('error');
    expect((await storageAdapter.getAllEncrypted()).map((r) => r.id)).toEqual(['c']);
    expect(h.pushSizes).toEqual([]);
  });

  it('pushes in chunks of 500', async () => {
    for (let i = 0; i < 1200; i++) await storageAdapter.saveEncrypted(rec(`p${i}`, 10));
    await supabaseSync.syncAll();
    expect(h.pushSizes).toEqual([500, 500, 200]);
  });
});

describe('failed bulk push', () => {
  it('reports the error and still notifies about pulled changes', async () => {
    await storageAdapter.saveEncrypted(rec('mine', 10));
    putRemote(row('theirs', 10));
    h.pushFail = true;
    const cb = vi.fn();

    await supabaseSync.syncAll(cb);

    expect(supabaseSync.getStatus()).toBe('error');
    expect(supabaseSync.getLastError()).toBe('push failed');
    expect(await local('theirs')).toBeDefined();
    expect(cb).toHaveBeenCalledTimes(1);
  });
});

describe('changes while syncing', () => {
  it('does not overwrite a save made after the local snapshot', async () => {
    await storageAdapter.saveEncrypted(rec('a', 10));
    putRemote(row('a', 20));
    const apply = storageAdapter.applyRemoteRow.bind(storageAdapter);
    vi.spyOn(storageAdapter, 'applyRemoteRow').mockImplementationOnce(async (r, isAuthentic) => {
      await storageAdapter.saveEncrypted(rec('a', 30));
      return apply(r, isAuthentic);
    });

    await supabaseSync.syncAll();

    expect((await local('a'))?.updatedAt).toBe(30);
    expect(h.remote.get('a').updated_at).toBe(30);
  });

  it.each([
    ['locked', () => vaultKeyManager.lock()],
    ['switched', () => void vaultKeyManager.unlock(generatePhrase())],
  ])('writes and pushes nothing when the vault is %s mid-sync', async (_name, change) => {
    await storageAdapter.saveEncrypted(rec('mine', 10));
    putRemote(row('theirs', 10));
    h.onPage = change;

    await supabaseSync.syncAll();

    expect((await storageAdapter.getAllEncrypted()).map((r) => r.id)).toEqual(['mine']);
    expect(h.pushSizes).toEqual([]);
  });
});

describe('realtime events', () => {
  const emit = async (eventType: string, newRow: unknown, oldRow: unknown = {}) => {
    // Fail the follow-up sweep so only the handler's own writes are observed.
    h.offline = true;
    const onChange = vi.fn();
    const unsubscribe = supabaseSync.subscribeRealtime(onChange);
    await vi.waitFor(() => expect(h.realtime).not.toBeNull());
    await h.realtime!({ eventType, new: newRow, old: oldRow });
    unsubscribe();
    return onChange;
  };

  it('ignores a stale delete for a newer local note', async () => {
    await storageAdapter.saveEncrypted(rec('a', 30));
    const onChange = await emit('UPDATE', row('a', 20, true));
    expect(await local('a')).toBeDefined();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('applies a newer delete and remembers it', async () => {
    await storageAdapter.saveEncrypted(rec('a', 10));
    const onChange = await emit('UPDATE', row('a', 20, true));
    expect(await local('a')).toBeUndefined();
    expect(await tombstone('a')).toEqual({ id: 'a', deletedAt: 20, synced: 1 });
    expect(onChange).toHaveBeenCalled();
  });

  it('does not resurrect a tombstoned note from a stale live event', async () => {
    const deletedAt = await storageAdapter.deleteWithTombstone('a');
    await emit('UPDATE', row('a', deletedAt));
    expect(await local('a')).toBeUndefined();
  });

  it('accepts a live event newer than the tombstone', async () => {
    const deletedAt = await storageAdapter.deleteWithTombstone('a');
    await emit('UPDATE', row('a', deletedAt + 1));
    expect(await local('a')).toBeDefined();
    expect(await tombstone('a')).toBeUndefined();
  });

  it('keeps deleting locally on a hard DELETE', async () => {
    await storageAdapter.saveEncrypted(rec('a', 30));
    await emit('DELETE', {}, { id: 'a' });
    expect(await local('a')).toBeUndefined();
  });
});

describe('unverified remote rows', () => {
  const garbage = (id: string, updatedAt: number): SupabaseNoteRow => ({
    ...row(id, updatedAt),
    nonce: bytesToBase64(new Uint8Array(24)),
    ciphertext: bytesToBase64(new Uint8Array(48)),
  });
  const swapped = (id: string, updatedAt: number): SupabaseNoteRow => ({ ...row('other', updatedAt), id });
  const legacy = (id: string, updatedAt: number): SupabaseNoteRow => {
    const key = vaultKeyManager.getKeyCopy();
    const { nonce, ciphertext } = encryptBytes(encodeUtf8(JSON.stringify({ title: 'old', body: '' })), key);
    wipe(key);
    return { ...row(id, updatedAt), nonce: bytesToBase64(nonce), ciphertext: bytesToBase64(ciphertext) };
  };
  const realtime = async (newRow: SupabaseNoteRow) => {
    h.offline = true;
    const onChange = vi.fn();
    const unsubscribe = supabaseSync.subscribeRealtime(onChange);
    await vi.waitFor(() => expect(h.realtime).not.toBeNull());
    await h.realtime!({ eventType: 'UPDATE', new: newRow, old: {} });
    unsubscribe();
    return onChange;
  };

  it.each([
    ['garbage', garbage],
    ["another note's ciphertext", swapped],
  ])('keeps the local note when the full sync receives %s', async (_name, forge) => {
    const mine = rec('a', 10);
    await storageAdapter.saveEncrypted(mine);
    const forged = forge('a', 20);
    putRemote(forged);
    putRemote(garbage('unknown', 20));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await supabaseSync.syncAll();

    expect(await storageAdapter.getAllEncrypted()).toEqual([mine]);
    expect(await storageAdapter.getTombstones()).toEqual([]);
    expect(h.remote.get('a')).toEqual(forged);
    expect(h.pushSizes).toEqual([]);
    expect(warn.mock.calls).toEqual([
      ['Rejected remote record that failed verification: a'],
      ['Rejected remote record that failed verification: unknown'],
    ]);
  });

  it.each([
    ['garbage', garbage],
    ["another note's ciphertext", swapped],
  ])('keeps the local note when a realtime event carries %s', async (_name, forge) => {
    const mine = rec('a', 10);
    await storageAdapter.saveEncrypted(mine);
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const onChange = await realtime(forge('a', 20));

    expect(await storageAdapter.getAllEncrypted()).toEqual([mine]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('accepts a newer row written by a version that did not bind the id', async () => {
    await storageAdapter.saveEncrypted(rec('a', 10));
    putRemote(legacy('a', 20));
    await supabaseSync.syncAll();
    expect((await local('a'))?.updatedAt).toBe(20);
  });

  it('does not verify rows that would not be applied', async () => {
    await storageAdapter.saveEncrypted(rec('a', 30));
    putRemote(garbage('a', 20));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await supabaseSync.syncAll();

    expect(warn).not.toHaveBeenCalled();
    expect(h.remote.get('a').updated_at).toBe(30);
  });

  it('writes nothing when the vault is locked just before verification', async () => {
    await storageAdapter.saveEncrypted(rec('a', 10));
    const mine = await local('a');
    putRemote(row('a', 20));
    const apply = storageAdapter.applyRemoteRow.bind(storageAdapter);
    vi.spyOn(storageAdapter, 'applyRemoteRow').mockImplementationOnce(async (r, isAuthentic) =>
      apply(r, (record) => {
        vaultKeyManager.lock();
        return isAuthentic(record);
      })
    );

    await supabaseSync.syncAll();

    expect(await local('a')).toEqual(mine);
    expect(h.pushSizes).toEqual([]);
    expect(supabaseSync.getStatus()).not.toBe('error');
  });
});

describe('backup import', () => {
  const backupOf = async (...records: ReturnType<typeof rec>[]) => {
    for (const r of records) await storageAdapter.saveEncrypted(r);
    return JSON.stringify(await createVaultBackupObject());
  };

  it('skips notes that are as new or newer locally and counts real writes', async () => {
    const backup = await backupOf(rec('newer', 10), rec('same', 10), rec('gone', 10));
    await storageAdapter.saveEncrypted(rec('newer', 99));
    await storageAdapter.deleteEncrypted('gone');

    const result = await importVaultBackup(backup);

    expect(result).toEqual({ imported: 1, skipped: 2, invalid: 0, version: 2 });
    expect((await local('newer'))?.updatedAt).toBe(99);
    expect((await local('gone'))?.updatedAt).toBe(10);
  });

  it.each([
    ['deleted on this device', async () => void (await deletePermanently('a'))],
    [
      'deleted on another device',
      async () => {
        putRemote(row('a', Date.now(), true));
        await supabaseSync.syncAll();
      },
    ],
  ])('restores a note %s so that it survives sync', async (_name, remove) => {
    const backup = await backupOf(rec('a', 10));
    await remove();
    const { deletedAt } = (await tombstone('a'))!;

    await importVaultBackup(backup);
    expect((await local('a'))!.updatedAt).toBeGreaterThan(deletedAt);
    expect(await tombstone('a')).toBeUndefined();

    await supabaseSync.syncAll();
    expect(await local('a')).toBeDefined();
    expect(h.remote.get('a').is_deleted).toBe(false);
  });
});
