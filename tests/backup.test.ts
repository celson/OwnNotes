import { describe, it, expect, beforeEach, vi } from 'vitest';
import { vaultKeyManager } from '../src/services/vaultKeyManager.js';
import { generatePhrase } from '../src/crypto/mnemonic.js';
import { encryptNote, encryptBytes, bytesToBase64, encodeUtf8, wipe } from '../src/crypto/index.js';
import {
  createVaultBackupObject,
  validateBackupFile,
  importVaultBackup,
  type VaultBackupFileV2,
  type VaultBackupFileV1,
} from '../src/services/backup.js';
import { storageAdapter } from '../src/services/storage/indexedDbAdapter.js';

describe('Vault Encrypted Backup Service', () => {
  const phraseA = generatePhrase();
  const phraseB = generatePhrase();

  beforeEach(() => {
    vaultKeyManager.lock();
    vi.restoreAllMocks();
  });

  it('provides volatile backup key copy when unlocked and wipes on lock', () => {
    expect(() => vaultKeyManager.getBackupKeyCopy()).toThrow('Vault is locked');
    vaultKeyManager.unlock(phraseA);
    const backupKey = vaultKeyManager.getBackupKeyCopy();
    expect(backupKey.length).toBe(32);
    expect(backupKey.some((b) => b !== 0)).toBe(true);

    vaultKeyManager.lock();
    expect(() => vaultKeyManager.getBackupKeyCopy()).toThrow('Vault is locked');
  });

  it('generates a valid v2 signed backup object with HMAC', async () => {
    vaultKeyManager.unlock(phraseA);
    const key = vaultKeyManager.getKeyCopy();
    const mockRecord = encryptNote(
      {
        id: '11111111-1111-4111-8111-111111111111',
        title: 'Secret Note',
        body: 'Confidential text',
        tags: ['test'],
        createdAt: 1000,
        updatedAt: 1000,
      },
      key
    );
    wipe(key);

    vi.spyOn(storageAdapter, 'getAllEncrypted').mockResolvedValue([mockRecord]);

    const backup = await createVaultBackupObject();
    expect(backup.format).toBe('ownnotes-vault-backup');
    expect(backup.version).toBe(2);
    expect(backup.vaultId).toBe(vaultKeyManager.getVaultId());
    expect(backup.recordsCount).toBe(1);
    expect(backup.hmac.length).toBe(64);

    // Validation against current vault must succeed
    const validated = validateBackupFile(backup);
    expect(validated.version).toBe(2);
    expect(validated.records.length).toBe(1);
  });

  it('rejects a v2 backup if content is tampered with', async () => {
    vaultKeyManager.unlock(phraseA);
    const key = vaultKeyManager.getKeyCopy();
    const mockRecord = encryptNote(
      {
        id: '11111111-1111-4111-8111-111111111111',
        title: 'Original Note',
        body: 'Original text',
        tags: [],
        createdAt: 1000,
        updatedAt: 1000,
      },
      key
    );
    wipe(key);

    vi.spyOn(storageAdapter, 'getAllEncrypted').mockResolvedValue([mockRecord]);
    const backup = await createVaultBackupObject();

    // Tamper with record ciphertext
    const tamperedBackup: VaultBackupFileV2 = {
      ...backup,
      records: [
        {
          ...backup.records[0],
          ciphertext: 'tampered-ciphertext-content',
        },
      ],
    };

    expect(() => validateBackupFile(tamperedBackup)).toThrow(/Backup integrity verification failed/);
  });

  it('rejects a v2 backup if vault ID belongs to another vault', async () => {
    vaultKeyManager.unlock(phraseA);
    const key = vaultKeyManager.getKeyCopy();
    const mockRecord = encryptNote(
      {
        id: '11111111-1111-4111-8111-111111111111',
        title: 'Note',
        body: 'Text',
        tags: [],
        createdAt: 1000,
        updatedAt: 1000,
      },
      key
    );
    wipe(key);

    vi.spyOn(storageAdapter, 'getAllEncrypted').mockResolvedValue([mockRecord]);
    const backupA = await createVaultBackupObject();

    // Now switch vault to phrase B
    vaultKeyManager.unlock(phraseB);

    expect(() => validateBackupFile(backupA)).toThrow(/belongs to a different vault/);
  });

  it('accepts a valid v1 legacy backup if decryptable with active key', () => {
    vaultKeyManager.unlock(phraseA);
    const key = vaultKeyManager.getKeyCopy();
    const mockRecord = encryptNote(
      {
        id: '11111111-1111-4111-8111-111111111111',
        title: 'Legacy Note',
        body: 'Legacy body',
        tags: [],
        createdAt: 1000,
        updatedAt: 1000,
      },
      key
    );
    wipe(key);

    const legacyBackup: VaultBackupFileV1 = {
      format: 'ownnotes-vault-backup',
      version: 1,
      exportedAt: new Date().toISOString(),
      recordsCount: 1,
      records: [mockRecord],
    };

    const validated = validateBackupFile(legacyBackup);
    expect(validated.version).toBe(1);
    expect(validated.records.length).toBe(1);
  });

  it('rejects a v1 legacy backup if encrypted under a different vault key', () => {
    // Encrypted with Vault B
    vaultKeyManager.unlock(phraseB);
    const keyB = vaultKeyManager.getKeyCopy();
    const mockRecordB = encryptNote(
      {
        id: '22222222-2222-4222-8222-222222222222',
        title: 'Other Note',
        body: 'Other body',
        tags: [],
        createdAt: 1000,
        updatedAt: 1000,
      },
      keyB
    );
    wipe(keyB);

    const legacyBackup: VaultBackupFileV1 = {
      format: 'ownnotes-vault-backup',
      version: 1,
      exportedAt: new Date().toISOString(),
      recordsCount: 1,
      records: [mockRecordB],
    };

    // Active vault is Vault A
    vaultKeyManager.unlock(phraseA);

    expect(() => validateBackupFile(legacyBackup)).toThrow(/cannot be decrypted with the active vault key/);
  });

  const encrypted = (id: string, updatedAt: number) => {
    const key = vaultKeyManager.getKeyCopy();
    const record = encryptNote({ id, title: id, body: '', tags: [], createdAt: 1, updatedAt }, key);
    wipe(key);
    return record;
  };

  it.each([
    ['garbage', () => ({ ...encrypted('b', 9999), ciphertext: btoa('x'.repeat(48)) })],
    ["another note's ciphertext", () => ({ ...encrypted('other', 9999), id: 'b' })],
    ['a record with no ciphertext', () => ({ ...encrypted('b', 9999), ciphertext: '' })],
  ])('imports only the authentic notes of a v2 backup relabelled as v1 that holds %s', async (_name, forge) => {
    vaultKeyManager.unlock(phraseA);
    vi.spyOn(storageAdapter, 'getAllEncrypted').mockResolvedValue([encrypted('a', 10), encrypted('b', 10)]);
    const backup = await createVaultBackupObject();
    const write = vi.spyOn(storageAdapter, 'restoreRecord').mockResolvedValue(true);
    const forged = JSON.stringify({ ...backup, version: 1, records: [backup.records[0], forge()] });

    expect(await importVaultBackup(forged)).toEqual({ imported: 1, skipped: 0, invalid: 1, version: 1 });
    expect(write.mock.calls).toEqual([[backup.records[0]]]);
  });

  it('imports every record of a legitimate v1 backup, without version or bound ids', async () => {
    vaultKeyManager.unlock(phraseA);
    const key = vaultKeyManager.getKeyCopy();
    const records = ['a', 'b'].map((id) => {
      const { nonce, ciphertext } = encryptBytes(encodeUtf8(JSON.stringify({ title: id, body: '' })), key);
      return { id, nonce: bytesToBase64(nonce), ciphertext: bytesToBase64(ciphertext), createdAt: 1, updatedAt: 2 };
    });
    wipe(key);
    vi.spyOn(storageAdapter, 'restoreRecord').mockResolvedValue(true);

    const file = JSON.stringify({ format: 'ownnotes-vault-backup', records });

    expect(await importVaultBackup(file)).toEqual({ imported: 2, skipped: 0, invalid: 0, version: 1 });
  });

  it('counts notes that are already up to date apart from damaged ones', async () => {
    vaultKeyManager.unlock(phraseA);
    vi.spyOn(storageAdapter, 'restoreRecord').mockResolvedValue(false);
    const damaged = { ...encrypted('b', 1), nonce: '' };
    const file = JSON.stringify({
      format: 'ownnotes-vault-backup',
      records: [damaged, encrypted('a', 1), null],
    });

    expect(await importVaultBackup(file)).toEqual({ imported: 0, skipped: 1, invalid: 2, version: 1 });
  });

  it('imports nothing if no note of a v1 backup is authentic', async () => {
    vaultKeyManager.unlock(phraseA);
    const write = vi.spyOn(storageAdapter, 'restoreRecord').mockResolvedValue(true);
    const file = JSON.stringify({
      format: 'ownnotes-vault-backup',
      records: [{ ...encrypted('a', 1), ciphertext: '' }],
    });

    await expect(importVaultBackup(file)).rejects.toThrow(/Nothing was imported/);
    expect(write).not.toHaveBeenCalled();
  });

  it('stops writing when the vault is erased during an import', async () => {
    vaultKeyManager.unlock(phraseA);
    const key = vaultKeyManager.getKeyCopy();
    const records = ['1', '2', '3'].map((n) =>
      encryptNote(
        { id: `${n.repeat(8)}-1111-4111-8111-111111111111`, title: n, body: '', tags: [], createdAt: 1, updatedAt: 1 },
        key
      )
    );
    wipe(key);
    vi.spyOn(storageAdapter, 'getAllEncrypted').mockResolvedValue(records);
    const file = JSON.stringify(await createVaultBackupObject());
    const restore = vi.spyOn(storageAdapter, 'restoreRecord').mockImplementation(async () => {
      vaultKeyManager.lock();
      return true;
    });

    await expect(importVaultBackup(file)).rejects.toThrow(/locked during the import, after 1 notes/);
    expect(restore).toHaveBeenCalledTimes(1);
  });
});
