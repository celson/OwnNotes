// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import Dexie from 'dexie';

type Adapter = typeof import('../src/services/storage/indexedDbAdapter.js');

const rec = (id: string, updatedAt: number) => ({
  id,
  nonce: `n${updatedAt}`,
  ciphertext: `c${updatedAt}`,
  createdAt: 1,
  updatedAt,
});

let storageAdapter: Adapter['storageAdapter'];

beforeAll(async () => {
  // A database exactly as the released v1 schema left it on users' devices.
  const legacy = new Dexie('OwnNotesVaultDB');
  legacy.version(1).stores({ records: 'id, createdAt, updatedAt', meta: 'key' });
  await legacy.table('records').put(rec('legacy', 5));
  await legacy.table('meta').put({ key: 'verifierToken', value: 'token' });
  legacy.close();

  ({ storageAdapter } = await import('../src/services/storage/indexedDbAdapter.js'));
});

describe('v1 -> v2 upgrade', () => {
  it('keeps records and meta and adds an empty tombstones table', async () => {
    expect(await storageAdapter.getAllEncrypted()).toEqual([rec('legacy', 5)]);
    expect(await storageAdapter.getVerifierToken()).toBe('token');
    expect(await storageAdapter.getTombstones()).toEqual([]);
  });
});

describe('tombstones', () => {
  beforeEach(async () => {
    await storageAdapter.resetVault();
  });

  it('deleteWithTombstone removes the record and remembers the delete', async () => {
    await storageAdapter.saveEncrypted(rec('a', 10));
    const before = Date.now();
    const deletedAt = await storageAdapter.deleteWithTombstone('a');

    expect(deletedAt).toBeGreaterThanOrEqual(before);
    expect(await storageAdapter.getAllEncrypted()).toEqual([]);
    expect(await storageAdapter.getTombstones()).toEqual([{ id: 'a', deletedAt, synced: 0 }]);
  });

  it('deleteWithTombstone is always newer than the record it removes', async () => {
    const future = Date.now() + 60_000;
    await storageAdapter.saveEncrypted(rec('a', future));
    expect(await storageAdapter.deleteWithTombstone('a')).toBe(future + 1);
  });

  it('saving a live record clears its tombstone', async () => {
    await storageAdapter.deleteWithTombstone('a');
    await storageAdapter.saveEncrypted(rec('a', 10));
    expect(await storageAdapter.getTombstones()).toEqual([]);
  });

  it('marks a tombstone synced only up to the pushed timestamp', async () => {
    const deletedAt = await storageAdapter.deleteWithTombstone('a');
    await storageAdapter.markTombstoneSynced('a', deletedAt - 1);
    expect((await storageAdapter.getTombstones())[0].synced).toBe(0);
    await storageAdapter.markTombstoneSynced('a', deletedAt);
    expect((await storageAdapter.getTombstones())[0].synced).toBe(1);
  });

  it('resetVault clears tombstones', async () => {
    await storageAdapter.deleteWithTombstone('a');
    await storageAdapter.resetVault();
    expect(await storageAdapter.getTombstones()).toEqual([]);
  });
});

describe('saves interrupted by a page unload', () => {
  const KEY = 'ownnotes_staged_records';
  const local = async (id: string) => (await storageAdapter.getAllEncrypted()).find((r) => r.id === id);

  /** Leaves the database write unfinished, as when the browser kills the page. */
  const interruptSave = (...records: ReturnType<typeof rec>[]) => {
    const spy = vi.spyOn(storageAdapter, 'saveEncrypted').mockReturnValue(new Promise(() => {}));
    for (const r of records) void storageAdapter.saveBeforeUnload(r);
    spy.mockRestore();
  };

  beforeEach(async () => {
    await storageAdapter.resetVault();
  });

  it('stages synchronously and recovers every record on the next load', async () => {
    interruptSave(rec('a', 10), rec('b', 10));
    expect(Object.keys(JSON.parse(localStorage.getItem(KEY)!))).toEqual(['a', 'b']);

    await storageAdapter.recoverStagedRecords();
    expect(await local('a')).toEqual(rec('a', 10));
    expect(await local('b')).toEqual(rec('b', 10));
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('leaves nothing staged once the database write succeeds', async () => {
    await storageAdapter.saveBeforeUnload(rec('a', 10));
    expect(await local('a')).toEqual(rec('a', 10));
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('does not override a newer version or a later delete', async () => {
    interruptSave(rec('a', 10), rec('b', 10));
    await storageAdapter.saveEncrypted(rec('a', 20));
    await storageAdapter.deleteWithTombstone('b');

    await storageAdapter.recoverStagedRecords();
    expect((await local('a'))?.updatedAt).toBe(20);
    expect(await local('b')).toBeUndefined();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('resetVault discards staged records', async () => {
    interruptSave(rec('a', 10));
    await storageAdapter.resetVault();
    await storageAdapter.recoverStagedRecords();
    expect(await local('a')).toBeUndefined();
  });
});
