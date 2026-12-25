/**
 * Supabase Zero-Knowledge Sync Service.
 *
 * Security Invariants:
 * 1. ONLY encrypted payloads (ciphertext + 24-byte nonce) are sent to Supabase.
 * 2. The vault encryption key NEVER leaves the local machine.
 * 3. The vault_id is a deterministic public pseudonym derived via HKDF-SHA256,
 *    mathematically independent of the vault encryption key.
 * 4. A live remote row only reaches local storage if it decrypts under the vault key.
 */

import { getSupabaseClient, ensureAuthenticated } from './client.js';
import { vaultKeyManager } from '../vaultKeyManager.js';
import { storageAdapter } from '../storage/indexedDbAdapter.js';
import { decryptNote, wipe } from '../../crypto/index.js';
import type { EncryptedSerializedRecord, SupabaseNoteRow } from '../../crypto/types.js';

export type SyncStatus = 'idle' | 'syncing' | 'synced' | 'error' | 'not_configured';

// PostgREST silently caps responses (1000 rows by default) and large request bodies can be rejected.
const FETCH_PAGE_SIZE = 1000;
const PUSH_CHUNK_SIZE = 500;

/**
 * Tells whether a remote record decrypts and authenticates under the active key of `vaultId`.
 * False, without a warning, if that vault has been locked or switched away from.
 */
function isAuthenticRecord(record: EncryptedSerializedRecord, vaultId: string): boolean {
  if (vaultKeyManager.getVaultId() !== vaultId) return false;
  const key = vaultKeyManager.getKeyCopy();
  try {
    decryptNote(record, key);
    return true;
  } catch {
    console.warn(`Rejected remote record that failed verification: ${record.id}`);
    return false;
  } finally {
    wipe(key);
  }
}

class SupabaseSyncService {
  private syncStatus: SyncStatus = 'idle';
  private lastError: string | null = null;
  private statusListeners = new Set<(status: SyncStatus) => void>();
  private activeChannel: ReturnType<NonNullable<ReturnType<typeof getSupabaseClient>>['channel']> | null = null;
  private claimedVaultId: string | null = null;
  private claimGeneration = 0;
  private isSyncing = false;
  private syncQueued = false;
  private queuedCallbacks: (() => void)[] = [];

  /**
   * Ensures this device holds an authenticated session and has claimed/attached
   * itself as an owner of `vaultId` (via the `claim_vault` RPC). Row Level Security
   * on `ownnotes_records` rejects every read/write until this succeeds, so a stale
   * or missing claim surfaces as an explicit error rather than silently no-op'ing.
   */
  private async ensureClaimed(
    client: NonNullable<ReturnType<typeof getSupabaseClient>>,
    vaultId: string
  ): Promise<boolean> {
    if (this.claimedVaultId === vaultId) return true;

    // resetClaim() may run while a request is pending: its answer then belongs to a discarded session
    const generation = this.claimGeneration;
    const isStale = () => {
      if (generation === this.claimGeneration) return false;
      if (this.syncStatus === 'syncing') this.setStatus('idle');
      return true;
    };

    const syncProof = vaultKeyManager.getSyncProof();
    if (!syncProof) {
      this.setStatus('error', 'Vault is locked; cannot claim sync ownership.');
      return false;
    }

    const authed = await ensureAuthenticated(client);
    if (isStale()) return false;
    if (!authed) {
      this.setStatus('error', 'Could not establish an authenticated Supabase session.');
      return false;
    }

    const { error } = await client.rpc('claim_vault', { p_vault_id: vaultId, p_proof: syncProof });
    if (isStale()) return false;
    if (error) {
      console.error('claim_vault RPC failed:', error);
      this.setStatus('error', `Vault ownership claim failed: ${error.message}`);
      return false;
    }

    this.claimedVaultId = vaultId;
    return true;
  }

  public getStatus(): SyncStatus {
    return this.syncStatus;
  }

  public getLastError(): string | null {
    return this.lastError;
  }

  public onStatusChange(cb: (status: SyncStatus) => void): () => void {
    this.statusListeners.add(cb);
    return () => this.statusListeners.delete(cb);
  }

  private setStatus(status: SyncStatus, error: string | null = null): void {
    this.syncStatus = status;
    this.lastError = error;
    for (const cb of this.statusListeners) {
      try {
        cb(status);
      } catch (err) {
        console.error('Sync status listener error:', err);
      }
    }
  }

  /**
   * Tests the Supabase connection and verifies the ownnotes_records table exists.
   */
  public async testConnection(): Promise<{ success: boolean; message: string }> {
    const client = getSupabaseClient();
    if (!client) {
      return { success: false, message: 'Supabase URL or Anon Key is missing.' };
    }

    try {
      const { error } = await client.from('ownnotes_records').select('id').limit(1);
      if (error) {
        if (error.code === '42P01' || error.message.includes('relation "public.ownnotes_records" does not exist')) {
          return {
            success: false,
            message: 'Connected to Supabase, but the "ownnotes_records" table was not found. Please run the SQL schema in your Supabase SQL Editor.',
          };
        }
        return { success: false, message: error.message };
      }
      return { success: true, message: 'Successfully connected to Supabase vault table!' };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, message: `Connection failed: ${msg}` };
    }
  }

  /**
   * Pushes a single encrypted note record to Supabase.
   */
  public async pushRecord(record: EncryptedSerializedRecord, isDeleted = false): Promise<void> {
    const client = getSupabaseClient();
    const vaultId = vaultKeyManager.getVaultId();

    if (!client || !vaultId) return;
    if (!(await this.ensureClaimed(client, vaultId))) return;

    this.setStatus('syncing');

    try {
      const row: SupabaseNoteRow = {
        id: record.id,
        vault_id: vaultId,
        nonce: isDeleted ? '' : record.nonce,
        ciphertext: isDeleted ? '' : record.ciphertext,
        created_at: isDeleted ? 0 : record.createdAt,
        updated_at: record.updatedAt,
        is_deleted: isDeleted,
      };

      const { error } = await client.from('ownnotes_records').upsert(row);
      if (error) {
        console.error('Supabase push error:', error);
        this.setStatus('error', error.message);
      } else {
        if (isDeleted) {
          await storageAdapter.markTombstoneSynced(record.id, record.updatedAt);
        }
        this.setStatus('synced');
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('Failed to push note to Supabase:', err);
      this.setStatus('error', msg);
    }
  }

  /**
   * Full bi-directional sync: pushes local pending records and pulls remote updates.
   * Serialized with a concurrency lock to avoid race conditions.
   */
  public async syncAll(onRemoteChanges?: () => void): Promise<void> {
    if (onRemoteChanges) {
      this.queuedCallbacks.push(onRemoteChanges);
    }

    if (this.isSyncing) {
      this.syncQueued = true;
      return;
    }

    this.isSyncing = true;
    try {
      await this.executeSyncAll();
    } finally {
      this.isSyncing = false;
      if (this.syncQueued) {
        this.syncQueued = false;
        queueMicrotask(() => {
          this.syncAll();
        });
      }
    }
  }

  private async executeSyncAll(): Promise<void> {
    const client = getSupabaseClient();
    const vaultId = vaultKeyManager.getVaultId();

    if (!client || !vaultId) {
      this.setStatus('not_configured');
      return;
    }

    this.setStatus('syncing');

    if (!(await this.ensureClaimed(client, vaultId))) return;

    // Set once remote rows are being applied, after which the UI has to be refreshed even on failure.
    let pulled = false;
    const isSameVault = () => vaultKeyManager.getVaultId() === vaultId;

    try {
      // 1. Fetch all remote records for this vault (complete or not at all)
      const { rows: remoteRows, error } = await this.fetchRemoteRows(client, vaultId);
      if (error !== null) {
        this.setStatus('error', error);
        return;
      }

      // 2. Merge remote rows into the local database
      for (const r of remoteRows) {
        if (!isSameVault()) {
          this.setStatus('idle');
          return;
        }
        pulled = true;
        await storageAdapter.applyRemoteRow(r, (record) => isAuthenticRecord(record, vaultId));

        // Auto-clean any residual ciphertext/nonce on deleted tombstones in cloud.
        // updated_at is left alone: it is the deletion time that conflicts are resolved by.
        if (r.is_deleted && (r.nonce || r.ciphertext) && isSameVault()) {
          await client
            .from('ownnotes_records')
            .update({ nonce: '', ciphertext: '', created_at: 0 })
            .eq('id', r.id)
            .eq('vault_id', vaultId)
            .eq('is_deleted', true);
        }
      }

      // 3. Push local records and deletes that the server is missing or has older versions of.
      // Read after merging, so that saves made during the sync are included.
      const localRecords = await storageAdapter.getAllEncrypted();
      const tombstones = await storageAdapter.getTombstones();
      const remoteMap = new Map(remoteRows.map((r) => [r.id, r]));

      const rowsToPush: SupabaseNoteRow[] = [];
      for (const local of localRecords) {
        const remote = remoteMap.get(local.id);
        if (!remote || local.updatedAt > remote.updated_at) {
          rowsToPush.push({
            id: local.id,
            vault_id: vaultId,
            nonce: local.nonce,
            ciphertext: local.ciphertext,
            created_at: local.createdAt,
            updated_at: local.updatedAt,
            is_deleted: false,
          });
        }
      }

      for (const { id, deletedAt, synced } of tombstones) {
        const remote = remoteMap.get(id);
        const outranksLiveRow = remote && !remote.is_deleted && deletedAt >= remote.updated_at;
        const unknownToServer = synced === 0 && (!remote || deletedAt > remote.updated_at);
        if (outranksLiveRow || unknownToServer) {
          rowsToPush.push({
            id,
            vault_id: vaultId,
            nonce: '',
            ciphertext: '',
            created_at: 0,
            updated_at: deletedAt,
            is_deleted: true,
          });
        }
      }

      for (let i = 0; i < rowsToPush.length; i += PUSH_CHUNK_SIZE) {
        if (!isSameVault()) {
          this.setStatus('idle');
          return;
        }
        const chunk = rowsToPush.slice(i, i + PUSH_CHUNK_SIZE);
        const { error: pushError } = await client.from('ownnotes_records').upsert(chunk);
        if (pushError) {
          console.error('Supabase bulk push error:', pushError);
          this.setStatus('error', pushError.message);
          return;
        }
        for (const row of chunk) {
          if (row.is_deleted) {
            await storageAdapter.markTombstoneSynced(row.id, row.updated_at);
          }
        }
      }

      pulled = true;
      this.setStatus('synced');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatus('error', msg);
    } finally {
      if (pulled) this.flushCallbacks();
    }
  }

  private flushCallbacks(): void {
    const callbacks = [...this.queuedCallbacks];
    this.queuedCallbacks = [];
    for (const cb of callbacks) {
      try {
        cb();
      } catch (cbErr) {
        console.error('Remote changes callback error:', cbErr);
      }
    }
  }

  /**
   * Reads every row of the vault with keyset pagination. Only an empty page ends
   * the loop, because the server's row cap may be smaller than the requested limit.
   */
  private async fetchRemoteRows(
    client: NonNullable<ReturnType<typeof getSupabaseClient>>,
    vaultId: string
  ): Promise<{ rows: SupabaseNoteRow[]; error: string | null }> {
    const rows: SupabaseNoteRow[] = [];
    for (;;) {
      let query = client.from('ownnotes_records').select('*').eq('vault_id', vaultId);
      if (rows.length > 0) {
        query = query.gt('id', rows[rows.length - 1].id);
      }
      const { data, error } = await query.order('id', { ascending: true }).limit(FETCH_PAGE_SIZE);
      if (error) return { rows: [], error: error.message };
      if (!data || data.length === 0) return { rows, error: null };
      rows.push(...(data as SupabaseNoteRow[]));
    }
  }

  /**
   * Subscribe to real-time changes on Supabase.
   */
  public subscribeRealtime(onRemoteChange: () => void): () => void {
    const client = getSupabaseClient();
    const vaultId = vaultKeyManager.getVaultId();

    if (!client || !vaultId) return () => {};

    if (this.activeChannel) {
      client.removeChannel(this.activeChannel);
      this.activeChannel = null;
    }

    let cancelled = false;

    void (async () => {
      const claimed = await this.ensureClaimed(client, vaultId);
      if (!claimed || cancelled) return;

      try {
        const channel = client
          .channel(`vault-${vaultId}`)
          .on<SupabaseNoteRow>(
            'postgres_changes',
            {
              event: '*',
              schema: 'public',
              table: 'ownnotes_records',
              filter: `vault_id=eq.${vaultId}`,
            },
            async (payload) => {
              try {
                const eventType = payload.eventType;
                const newRow = payload.new as SupabaseNoteRow | undefined;
                const oldRow = payload.old as Partial<SupabaseNoteRow> | undefined;

                let changedLocally = false;

                // The event may arrive after the vault was locked or switched.
                if (vaultKeyManager.getVaultId() !== vaultId) return;

                if (eventType === 'DELETE') {
                  const idToDelete = oldRow?.id;
                  if (idToDelete) {
                    await storageAdapter.deleteEncrypted(idToDelete);
                    changedLocally = true;
                  }
                } else if (newRow && newRow.id) {
                  changedLocally = await storageAdapter.applyRemoteRow(newRow, (record) =>
                    isAuthenticRecord(record, vaultId)
                  );
                }

                // If immediate local persistence succeeded, notify listeners right away for instant live UI update
                if (changedLocally && onRemoteChange) {
                  onRemoteChange();
                }

                // Follow up with scheduled sync sweep to ensure full vault consistency
                this.syncAll(onRemoteChange);
              } catch (err) {
                console.error('Supabase Realtime payload error:', err);
                this.syncAll(onRemoteChange);
              }
            }
          )
          .subscribe((status, err) => {
            if (err) {
              console.error('Supabase Realtime subscription error:', status, err);
            }
          });

        if (cancelled) {
          client.removeChannel(channel);
          return;
        }

        this.activeChannel = channel;
      } catch (err) {
        console.error('Failed to subscribe to Supabase Realtime:', err);
      }
    })();

    return () => {
      cancelled = true;
      if (this.activeChannel) {
        client.removeChannel(this.activeChannel);
        this.activeChannel = null;
      }
    };
  }

  /**
   * Permanently purges all remote encrypted records belonging to this vault from Supabase.
   */
  public async purgeRemoteVault(): Promise<{ success: boolean; message?: string }> {
    const client = getSupabaseClient();
    const vaultId = vaultKeyManager.getVaultId();

    if (!client || !vaultId) {
      return { success: false, message: 'Supabase client or vault ID not available.' };
    }

    if (!(await this.ensureClaimed(client, vaultId))) {
      return { success: false, message: 'Could not prove vault ownership to authorize cloud purge.' };
    }

    try {
      const { error } = await client
        .from('ownnotes_records')
        .delete()
        .eq('vault_id', vaultId);

      if (error) {
        console.error('Failed to purge remote vault notes:', error);
        return { success: false, message: error.message };
      }

      return { success: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, message: msg };
    }
  }

  /**
   * Forgets the current claim cache. Call this on vault lock or when the
   * Supabase configuration changes, so the next sync re-authenticates and
   * re-claims against the (possibly different) vault/project.
   */
  public resetClaim(): void {
    this.claimGeneration++;
    this.claimedVaultId = null;
  }
}

export const supabaseSync = new SupabaseSyncService();
