/**
 * Storage Layer: Encrypted IndexedDB persistence via Dexie.
 *
 * Security Invariants:
 * 1. The `records` table stores only opaque ciphertext, 24-byte nonces, and IDs.
 * 2. NO plaintext titles, tags, or contents are stored in database columns.
 * 3. The `meta` table stores only the one-way HMAC challenge verifier token to confirm phrase match.
 * 4. localStorage may briefly hold encrypted records (never plaintext) while the page unloads.
 * 5. NO keys, seeds, or passphrases are EVER stored here.
 * 5. The `tombstones` table holds only IDs, deletion timestamps and a sync flag.
 */

import Dexie, { type EntityTable } from 'dexie';
import type { EncryptedSerializedRecord, SupabaseNoteRow } from '../../crypto/types.js';

interface MetaEntry {
  key: string;
  value: string;
}

export interface Tombstone {
  id: string;
  deletedAt: number;
  synced: 0 | 1;
}

class OwnNotesDatabase extends Dexie {
  records!: EntityTable<EncryptedSerializedRecord, 'id'>;
  meta!: EntityTable<MetaEntry, 'key'>;
  tombstones!: EntityTable<Tombstone, 'id'>;

  constructor() {
    super('OwnNotesVaultDB');
    this.version(1).stores({
      records: 'id, createdAt, updatedAt',
      meta: 'key',
    });
    // Tables not listed here are carried over from v1 untouched.
    this.version(2).stores({
      tombstones: 'id',
    });
  }
}

export const db = new OwnNotesDatabase();

/** Encrypted records whose IndexedDB write may be cut short by the page going away. */
const STAGED_RECORDS_KEY = 'ownnotes_staged_records';

function readStaged(): Record<string, EncryptedSerializedRecord> {
  try {
    return JSON.parse(localStorage.getItem(STAGED_RECORDS_KEY) || '{}');
  } catch {
    return {};
  }
}

function writeStaged(staged: Record<string, EncryptedSerializedRecord>): void {
  try {
    if (Object.keys(staged).length > 0) {
      localStorage.setItem(STAGED_RECORDS_KEY, JSON.stringify(staged));
    } else {
      localStorage.removeItem(STAGED_RECORDS_KEY);
    }
  } catch (err) {
    // Best effort (e.g. quota exceeded): the IndexedDB write is still attempted
    console.warn('Could not stage encrypted records:', err);
  }
}

function unstage(record: EncryptedSerializedRecord): void {
  const staged = readStaged();
  // A newer version may have been staged in the meantime
  if (staged[record.id]?.nonce !== record.nonce) return;
  delete staged[record.id];
  writeStaged(staged);
}

export class IndexedDbAdapter {
  /**
   * Initializes vault with the one-way HMAC verifier challenge token.
   */
  async initVault(verifierToken: string): Promise<void> {
    await db.meta.put({ key: 'verifierToken', value: verifierToken });
    await db.meta.put({ key: 'vaultCreatedAt', value: String(Date.now()) });
    await db.meta.put({ key: 'schemaVersion', value: '1' });
  }

  /**
   * Retrieves the stored challenge token to verify candidate passphrases.
   */
  async getVerifierToken(): Promise<string | null> {
    const entry = await db.meta.get('verifierToken');
    return entry ? entry.value : null;
  }

  /**
   * Check if a vault already exists on this machine.
   */
  async hasExistingVault(): Promise<boolean> {
    const token = await this.getVerifierToken();
    return token !== null;
  }

  /**
   * Fetches all encrypted records from local storage.
   */
  async getAllEncrypted(): Promise<EncryptedSerializedRecord[]> {
    return db.records.toArray();
  }

  /**
   * Saves or updates an encrypted record. A live record supersedes any earlier delete.
   */
  async saveEncrypted(record: EncryptedSerializedRecord): Promise<void> {
    await db.transaction('rw', db.records, db.tombstones, async () => {
      await db.records.put(record);
      await db.tombstones.delete(record.id);
    });
  }

  /**
   * Saves a record when the page may be about to unload. Browsers can kill the page before
   * an IndexedDB transaction commits, so the ciphertext is first copied synchronously to
   * localStorage, from where recoverStagedRecords() picks it up on the next unlock.
   */
  async saveBeforeUnload(record: EncryptedSerializedRecord): Promise<void> {
    writeStaged({ ...readStaged(), [record.id]: record });
    await this.saveEncrypted(record);
    unstage(record);
  }

  /**
   * Completes saves interrupted by an unload, unless something newer was stored since.
   */
  async recoverStagedRecords(): Promise<void> {
    for (const record of Object.values(readStaged())) {
      await db.transaction('rw', db.records, db.tombstones, async () => {
        const local = await db.records.get(record.id);
        const tombstone = await db.tombstones.get(record.id);
        if (local && local.updatedAt >= record.updatedAt) return;
        if (tombstone && tombstone.deletedAt >= record.updatedAt) return;
        await db.records.put(record);
        await db.tombstones.delete(record.id);
      });
      unstage(record);
    }
  }

  /**
   * Deletes an encrypted record by ID without remembering the delete.
   */
  async deleteEncrypted(id: string): Promise<void> {
    await db.records.delete(id);
  }

  /**
   * Permanently deletes a record and remembers it, so that a later sync cannot
   * resurrect it. Returns the deletion timestamp to push to the cloud.
   */
  async deleteWithTombstone(id: string): Promise<number> {
    return db.transaction('rw', db.records, db.tombstones, async () => {
      const existing = await db.records.get(id);
      // Must outrank the deleted version even if it came from a device with a fast clock.
      const deletedAt = Math.max(Date.now(), existing ? existing.updatedAt + 1 : 0);
      await db.records.delete(id);
      await db.tombstones.put({ id, deletedAt, synced: 0 });
      return deletedAt;
    });
  }

  async getTombstones(): Promise<Tombstone[]> {
    return db.tombstones.toArray();
  }

  /**
   * Flags a delete as known to the cloud, unless a newer delete replaced the pushed one.
   */
  async markTombstoneSynced(id: string, pushedDeletedAt: number): Promise<void> {
    await db.transaction('rw', db.tombstones, async () => {
      const tombstone = await db.tombstones.get(id);
      if (tombstone && tombstone.deletedAt <= pushedDeletedAt) {
        await db.tombstones.put({ ...tombstone, synced: 1 });
      }
    });
  }

  /**
   * Merges one cloud row into local storage by timestamp. This is the single place
   * that decides who wins, and it compares and writes in one transaction so a save
   * made meanwhile is never overwritten. Returns true if local records changed.
   *
   * `isAuthentic` is asked only about a live row that is about to be written. It must be
   * synchronous: awaiting anything but Dexie would end the transaction.
   */
  async applyRemoteRow(
    row: SupabaseNoteRow,
    isAuthentic: (record: EncryptedSerializedRecord) => boolean
  ): Promise<boolean> {
    return db.transaction('rw', db.records, db.tombstones, async () => {
      const local = await db.records.get(row.id);
      const tombstone = await db.tombstones.get(row.id);

      if (row.is_deleted) {
        if (local && local.updatedAt > row.updated_at) return false;
        await db.records.delete(row.id);
        // A newer local delete stays as it is, so that it still gets pushed.
        if (!tombstone || tombstone.deletedAt <= row.updated_at) {
          await db.tombstones.put({ id: row.id, deletedAt: row.updated_at, synced: 1 });
        }
        return local !== undefined;
      }

      if (tombstone && tombstone.deletedAt >= row.updated_at) return false;
      if (local && local.updatedAt >= row.updated_at) return false;
      const record = {
        id: row.id,
        nonce: row.nonce,
        ciphertext: row.ciphertext,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
      if (!isAuthentic(record)) return false;
      await db.records.put(record);
      await db.tombstones.delete(row.id);
      return true;
    });
  }

  /**
   * Writes a record from a backup unless the local copy is as new or newer.
   * Returns true if it was written.
   */
  async restoreRecord(record: EncryptedSerializedRecord): Promise<boolean> {
    return db.transaction('rw', db.records, db.tombstones, async () => {
      const local = await db.records.get(record.id);
      if (local && local.updatedAt >= record.updatedAt) return false;

      const tombstone = await db.tombstones.get(record.id);
      // Restoring a deleted note has to outrank the delete, or sync would undo it.
      // Timestamps are outside the AEAD, so no re-encryption is needed.
      const updatedAt = tombstone ? Math.max(Date.now(), tombstone.deletedAt + 1) : record.updatedAt;
      await db.records.put({ ...record, updatedAt });
      await db.tombstones.delete(record.id);
      return true;
    });
  }

  /**
   * Clears all encrypted data and metadata from this device (complete purge). All or nothing:
   * a failure must not leave notes without the token that tells which phrase opens them.
   */
  async resetVault(): Promise<void> {
    writeStaged({});
    await db.transaction('rw', db.records, db.meta, db.tombstones, async () => {
      await db.records.clear();
      await db.meta.clear();
      await db.tombstones.clear();
    });
  }
}

export const storageAdapter = new IndexedDbAdapter();
