// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, cleanup, fireEvent } from '@testing-library/react';

const h = vi.hoisted(() => ({
  local: new Map<string, any>(),
  token: null as string | null,
  pushed: [] as Array<{ record: any; isDeleted: boolean }>,
  cloud: false,
  reload: null as null | (() => void),
  saveGate: null as null | Promise<void>,
  readDelay: 5,
  purgeResult: { success: true } as { success: boolean; message?: string },
  deletedAt: 123456,
  resetError: null as Error | null,
}));

vi.mock('../src/services/storage/indexedDbAdapter.js', () => ({
  storageAdapter: {
    // Snapshot at call time, like a database read that started before a later write
    getAllEncrypted: async () => {
      const snapshot = [...h.local.values()];
      await new Promise((r) => setTimeout(r, h.readDelay));
      return snapshot;
    },
    saveEncrypted: async (r: any) => {
      if (h.saveGate) await h.saveGate;
      h.local.set(r.id, r);
    },
    saveBeforeUnload: async (r: any) => {
      if (h.saveGate) await h.saveGate;
      h.local.set(r.id, r);
    },
    recoverStagedRecords: async () => {},
    deleteWithTombstone: async (id: string) => {
      h.local.delete(id);
      return h.deletedAt;
    },
    getVerifierToken: async () => h.token,
    hasExistingVault: async () => h.token !== null,
    initVault: async (t: string) => void (h.token = t),
    resetVault: async () => {
      if (h.resetError) throw h.resetError;
      h.local.clear();
      h.token = null;
    },
  },
}));

vi.mock('../src/services/supabase/index.js', () => ({
  isSupabaseConfigured: () => h.cloud,
  supabaseSync: {
    getStatus: () => 'idle',
    onStatusChange: () => () => {},
    resetClaim() {},
    subscribeRealtime: (cb: () => void) => {
      h.reload = cb;
      return () => {};
    },
    pushRecord: async (record: any, isDeleted = false) => {
      h.pushed.push({ record, isDeleted });
    },
    syncAll: async () => {},
    purgeRemoteVault: async () => h.purgeResult,
  },
}));

vi.mock('../src/services/supabase/config.js', () => ({
  getSupabaseConfig: () => (h.cloud ? { url: 'https://example.invalid', anonKey: 'k' } : null),
  setSupabaseConfig: () => {},
  clearSupabaseConfig: () => {},
  isSupabaseConfigured: () => h.cloud,
}));

import { App } from '../src/App.js';
import { vaultKeyManager } from '../src/services/vaultKeyManager.js';
import {
  generatePhrase,
  phraseToSeed,
  deriveAllKeys,
  createVerifierToken,
  encryptNote,
  decryptNote,
} from '../src/crypto/index.js';

const PHRASE = generatePhrase();
const KEYS = deriveAllKeys(phraseToSeed(PHRASE));

const wait = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
const stored = (id: string) => decryptNote(h.local.get(id), KEYS.vaultKey);
const titleInput = () => screen.getByPlaceholderText('Untitled Note') as HTMLInputElement;
const type = (v: string) => fireEvent.change(titleInput(), { target: { value: v } });
const click = (text: string) => fireEvent.click(screen.getByText(text));
const reload = () => act(() => void h.reload!());

const seed = (trashed: string[] = []) => {
  h.token = createVerifierToken(KEYS.verifierKey);
  for (const [id, updatedAt] of [['a', 20], ['b', 10]] as const) {
    h.local.set(
      id,
      encryptNote(
        { id, title: 'T' + id, body: 'x', tags: [], createdAt: 1, updatedAt, isTrashed: trashed.includes(id) },
        KEYS.vaultKey
      )
    );
  }
};

const unlock = async () => {
  act(() => void vaultKeyManager.unlock(PHRASE));
  await wait(60);
};

const start = async (trashed: string[] = []) => {
  seed(trashed);
  render(<App />);
  await wait(30);
  await unlock();
};

const gateSaves = () => {
  let release!: () => void;
  h.saveGate = new Promise<void>((r) => (release = r));
  return () => {
    h.saveGate = null;
    release();
  };
};

const purge = async (cloud = false) => {
  fireEvent.click(screen.getByTitle('Vault Settings'));
  click('Reset Local Data on This Device');
  if (cloud) click('Also permanently delete all notes from Supabase cloud vault');
  click('Confirm Permanent Erase');
};

beforeEach(() => {
  h.local.clear();
  h.token = null;
  h.pushed = [];
  h.cloud = false;
  h.reload = null;
  h.saveGate = null;
  h.readDelay = 5;
  h.purgeResult = { success: true };
  h.resetError = null;
  vi.stubGlobal('fetch', async () => ({ ok: false, status: 500 }));
  vi.stubGlobal('alert', () => {});
});

afterEach(() => {
  cleanup();
  vaultKeyManager.lock();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('debounced saves', () => {
  it('saves a single edit', async () => {
    await start();
    type('A2');
    await wait(450);
    expect(stored('a').title).toBe('A2');
  });

  it('saves both notes when editing A then B within the debounce', async () => {
    await start();
    type('A2');
    click('Tb');
    type('B2');
    await wait(450);
    expect([stored('a').title, stored('b').title]).toEqual(['A2', 'B2']);
  });

  it('keeps both fields updated in the same tick', async () => {
    await start();
    act(() => {
      type('A2');
      fireEvent.click(screen.getByTitle('Pin Note'));
    });
    await wait(450);
    expect([stored('a').title, stored('a').isPinned]).toEqual(['A2', true]);
  });
});

describe('reload with unsaved drafts', () => {
  it('preserves the drafts of every pending note', async () => {
    h.cloud = true;
    await start();
    type('A2');
    click('Tb');
    type('B2');
    reload();
    await wait(60);
    expect(titleInput().value).toBe('B2');
    expect(screen.queryByText('A2')).not.toBeNull();
    await wait(450);
    expect([stored('a').title, stored('b').title]).toEqual(['A2', 'B2']);
  });

  it('does not show old text while a write is in flight', async () => {
    h.cloud = true;
    await start();
    const release = gateSaves();
    type('A2');
    await wait(400);
    reload();
    await wait(60);
    expect(titleInput().value).toBe('A2');
    release();
    await wait(60);
    expect(titleInput().value).toBe('A2');
  });

  it('does not show old text when the read started before the write', async () => {
    h.cloud = true;
    await start();
    type('A2');
    h.readDelay = 500;
    reload();
    await wait(600);
    expect(stored('a').title).toBe('A2');
    expect(titleInput().value).toBe('A2');
  });

  it('never resurrects a note that is absent from storage', async () => {
    h.cloud = true;
    await start();
    type('A2');
    await wait(450);
    h.local.delete('a');
    reload();
    await wait(60);
    expect(screen.queryByText('A2')).toBeNull();
  });
});

describe('locking within the debounce', () => {
  it.each([
    ['manual lock', () => click('Lock Vault')],
    ['beforeunload', () => void window.dispatchEvent(new Event('beforeunload'))],
    ['pagehide', () => void window.dispatchEvent(new Event('pagehide'))],
  ])('keeps the edits of all notes on %s', async (_name, lock) => {
    await start();
    type('A2');
    click('Tb');
    type('B2');
    act(lock);
    expect(vaultKeyManager.isUnlocked()).toBe(false);
    await wait(10);
    expect([stored('a').title, stored('b').title]).toEqual(['A2', 'B2']);
  });

  it('includes a flush still in flight after a quick unlock', async () => {
    await start();
    const release = gateSaves();
    type('A2');
    act(() => click('Lock Vault'));
    await unlock();
    release();
    await wait(60);
    expect(titleInput().value).toBe('A2');
  });
});

describe('trash and permanent delete', () => {
  it('includes the unsaved draft in the trashed version and keeps other pending saves', async () => {
    await start();
    click('Tb');
    type('B2');
    click('Ta');
    type('A2');
    fireEvent.click(screen.getByTitle('Move to Trash'));
    await wait(450);
    expect([stored('a').title, stored('a').isTrashed]).toEqual(['A2', true]);
    expect([stored('b').title, stored('b').isTrashed]).toEqual(['B2', false]);
  });

  const openTrashedA = () => {
    fireEvent.click(screen.getByTitle('Trash'));
    click('Ta');
  };

  it('does not let a pending save re-create an erased note', async () => {
    h.cloud = true;
    await start(['a']);
    openTrashedA();
    type('A2');
    fireEvent.click(screen.getByTitle('Delete Permanently'));
    await wait(450);
    expect(h.local.has('a')).toBe(false);
    expect(h.pushed).toEqual([
      {
        record: { id: 'a', nonce: '', ciphertext: '', createdAt: 0, updatedAt: h.deletedAt },
        isDeleted: true,
      },
    ]);
  });

  it('does not let an in-flight save re-create an erased note', async () => {
    h.cloud = true;
    await start(['a']);
    openTrashedA();
    const release = gateSaves();
    type('A2');
    await wait(400);
    fireEvent.click(screen.getByTitle('Delete Permanently'));
    await wait(10);
    release();
    await wait(60);
    expect(h.local.has('a')).toBe(false);
    expect(h.pushed.at(-1)).toMatchObject({ record: { id: 'a' }, isDeleted: true });
    expect(screen.queryByText('A2')).toBeNull();
  });
});

describe('purge credentials', () => {
  it('removes the GitHub token and the Supabase session but keeps the configuration', async () => {
    localStorage.setItem('ownnotes_github_token', 'token');
    localStorage.setItem('ownnotes-supabase-auth', '{}');
    localStorage.setItem('ownnotes_supabase_url', 'https://example.invalid');
    await start();

    await purge();
    await wait(30);

    expect(localStorage.getItem('ownnotes_github_token')).toBeNull();
    expect(localStorage.getItem('ownnotes-supabase-auth')).toBeNull();
    expect(localStorage.getItem('ownnotes_supabase_url')).toBe('https://example.invalid');
    expect(h.local.size).toBe(0);
    localStorage.clear();
  });
});

describe('a vault opened right after a purge', () => {
  it('stores its notes even while the server has not answered the sign-out', async () => {
    h.cloud = true;
    localStorage.setItem('ownnotes-supabase-auth', JSON.stringify({ access_token: 'token' }));
    vi.stubGlobal('fetch', () => new Promise(() => {}));
    await start();
    await purge();
    await wait(30);
    expect(vaultKeyManager.isUnlocked()).toBe(false);

    act(() => void vaultKeyManager.unlock(generatePhrase()));
    await wait(50);
    const before = h.local.size;
    click('New Encrypted Note');
    await wait(50);

    expect(h.local.size).toBe(before + 1);
    localStorage.clear();
  });
});

describe('settings', () => {
  it('close when the vault locks', async () => {
    await start();
    fireEvent.click(screen.getByTitle('Vault Settings'));
    screen.getByText('Danger Zone');
    act(() => vaultKeyManager.lock());
    expect(screen.queryByText('Danger Zone')).toBeNull();
  });
});

describe('locking', () => {
  it('forgets the search text and the filters', async () => {
    await start();
    const search = () => screen.getByPlaceholderText(/search/i) as HTMLInputElement;
    fireEvent.change(search(), { target: { value: 'private term' } });
    expect(search().value).toBe('private term');
    act(() => vaultKeyManager.lock());
    expect(search().value).toBe('');
  });

  it('happens, without saving the pending edit, when another tab erases the vault', async () => {
    await start();
    type('A2');
    h.local.clear();
    const otherTab = new BroadcastChannel('ownnotes-vault-erased');
    otherTab.postMessage('erased');
    await wait(450);
    otherTab.close();

    expect(vaultKeyManager.isUnlocked()).toBe(false);
    expect(h.local.size).toBe(0);
  });
});

describe('purge that fails', () => {
  it('locks the vault, tells the user and does not offer a new vault', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const alert = vi.fn();
    vi.stubGlobal('alert', alert);
    await start();
    h.resetError = new Error('disk failure');
    await purge();
    await wait(30);

    expect(alert).toHaveBeenCalledWith(expect.stringContaining('disk failure'));
    expect(vaultKeyManager.isUnlocked()).toBe(false);
    screen.getByText('Unlock OwnNotes Vault');
    vi.mocked(console.error).mockRestore();
  });
});

describe('purge with a pending edit', () => {
  it('does not write notes back into a purged vault', async () => {
    await start();
    type('A2');
    await purge();
    await wait(450);
    expect(vaultKeyManager.isUnlocked()).toBe(false);
    expect(h.local.size).toBe(0);
  });

  it('waits for an in-flight save before resetting storage', async () => {
    await start();
    const release = gateSaves();
    type('A2');
    await wait(400);
    await purge();
    await wait(10);
    release();
    await wait(60);
    expect(h.local.size).toBe(0);
  });

  it('neither stores nor pushes a pending edit after a successful cloud purge', async () => {
    h.cloud = true;
    await start();
    type('A2');
    await purge(true);
    await wait(450);
    expect(h.local.size).toBe(0);
    expect(h.pushed).toEqual([]);
  });

  it('keeps the edit when the cloud purge fails', async () => {
    h.cloud = true;
    h.purgeResult = { success: false, message: 'offline' };
    await start();
    type('A2');
    await purge(true);
    await wait(450);
    expect(vaultKeyManager.isUnlocked()).toBe(true);
    expect(stored('a').title).toBe('A2');
  });
});

describe('waking after the auto-lock deadline', () => {
  it('removes decrypted notes on focus and keeps the pending edit', async () => {
    await start();
    type('A2');
    const later = Date.now() + 8 * 3600e3;
    const spy = vi.spyOn(Date, 'now').mockReturnValue(later);
    act(() => void window.dispatchEvent(new Event('focus')));
    spy.mockRestore();
    expect(vaultKeyManager.isUnlocked()).toBe(false);
    expect(screen.queryByText('A2')).toBeNull();
    await wait(10);
    expect(stored('a').title).toBe('A2');
  });
});
