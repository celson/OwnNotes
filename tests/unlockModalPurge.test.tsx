// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({
  token: null as string | null,
  records: [] as { id: string }[],
  // A note whose save was cut short by closing the app
  staged: [] as { id: string }[],
  tombstones: [] as { id: string; synced: 0 | 1 }[],
  resetError: null as Error | null,
  biometricError: null as Error | null,
  unlockedAtReset: null as boolean | null,
  isUnlocked: (): boolean => false,
  // Whether the phrase of the stored vault is held behind biometrics on this device
  biometricPhrase: true,
}));

vi.mock('../src/services/storage/indexedDbAdapter.js', () => ({
  storageAdapter: {
    getVerifierToken: async () => h.token,
    getAllEncrypted: async () => h.records,
    getTombstones: async () => h.tombstones,
    recoverStagedRecords: async () => void h.records.push(...h.staged.splice(0)),
    initVault: async (t: string) => void (h.token = t),
    resetVault: async () => {
      h.unlockedAtReset = h.isUnlocked();
      if (h.resetError) throw h.resetError;
      h.token = null;
      h.records = [];
    },
  },
}));

vi.mock('../src/services/biometricService.js', () => ({
  biometricService: {
    isAvailable: async () => ({ isAvailable: true, canEnable: true }),
    isEnabled: async () => h.biometricPhrase,
    unlockWithBiometrics: async () => ({ success: false, error: 'cancelled', cancelled: true }),
    enableBiometrics: async () => {
      h.biometricPhrase = true;
      return { success: true };
    },
    disableBiometrics: async () => {
      if (h.biometricError) throw h.biometricError;
      h.biometricPhrase = false;
    },
  },
}));

import { OnboardingModal } from '../src/components/OnboardingModal.js';
import { UnlockModal } from '../src/components/UnlockModal.js';
import { eraseLocalVault } from '../src/services/eraseVault.js';
import { vaultKeyManager } from '../src/services/vaultKeyManager.js';
import { createVerifierToken, deriveAllKeys, generatePhrase, phraseToSeed } from '../src/crypto/index.js';

const BIOMETRIC_BUTTON = 'Desbloquear com Impressão Digital';
const CREDENTIALS = ['ownnotes_github_token', 'ownnotes-supabase-auth'];

const expectOldVaultGone = () => {
  expect(h.records).toEqual([]);
  expect(h.biometricPhrase).toBe(false);
  expect(CREDENTIALS.map((key) => localStorage.getItem(key))).toEqual([null, null]);
};

const tokenOf = (phrase: string) => createVerifierToken(deriveAllKeys(phraseToSeed(phrase)).verifierKey);

const submitPhrase = (container: HTMLElement, phrase: string) => {
  const inputs = container.querySelectorAll('form input');
  phrase.split(' ').forEach((word, i) => fireEvent.change(inputs[i], { target: { value: word } }));
  fireEvent.submit(container.querySelector('form')!);
};

const clearLocalData = async () => {
  await screen.findByText(BIOMETRIC_BUTTON);
  fireEvent.click(screen.getByText('Clear Local Data'));
  const buttons = screen.getAllByRole('button');
  fireEvent.click(buttons[buttons.length - 1]);
};

beforeEach(() => {
  h.token = tokenOf(generatePhrase());
  h.records = [{ id: 'a' }];
  h.staged = [];
  h.tombstones = [];
  h.resetError = null;
  h.biometricError = null;
  h.unlockedAtReset = null;
  h.isUnlocked = () => vaultKeyManager.isUnlocked();
  h.biometricPhrase = true;
  localStorage.clear();
  for (const key of CREDENTIALS) localStorage.setItem(key, '{}');
});

afterEach(() => {
  cleanup();
  vaultKeyManager.lock();
  vi.restoreAllMocks();
});

describe('Removing the local vault from the unlock screen', () => {
  it('"Clear Local Data" also removes the phrase held behind biometrics', async () => {
    render(<UnlockModal onUnlocked={() => {}} onSwitchToCreate={() => {}} />);
    await clearLocalData();

    await screen.findByText(/Local vault cleared successfully/);
    expect(h.token).toBeNull();
    expectOldVaultGone();
    expect(screen.queryByText(BIOMETRIC_BUTTON)).toBeNull();
  });

  it('"Clear Local Data" still removes the credentials, and says so, when storage fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.resetError = new Error('disk failure');
    render(<UnlockModal onUnlocked={() => {}} onSwitchToCreate={() => {}} />);
    await clearLocalData();

    await screen.findByText(/could not be completely erased \(disk failure\)/);
    h.records = [];
    expectOldVaultGone();
  });

  it('"Clear Local Data" says so when the biometric phrase could not be deleted', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.biometricError = new Error('keystore busy');
    render(<UnlockModal onUnlocked={() => {}} onSwitchToCreate={() => {}} />);
    await clearLocalData();

    await screen.findByText(/could not be completely erased \(keystore busy\)/);
    expect(h.records).toEqual([]);
  });

  it('"Replace & Open" removes the phrase and credentials of the vault that was replaced', async () => {
    const onUnlocked = vi.fn();
    const { container } = render(<UnlockModal onUnlocked={onUnlocked} onSwitchToCreate={() => {}} />);
    await screen.findByText(BIOMETRIC_BUTTON);

    submitPhrase(container, generatePhrase());
    const replace = await screen.findByText('Replace & Open');
    expect(h.biometricPhrase).toBe(true);
    expect(vaultKeyManager.isUnlocked()).toBe(false);
    fireEvent.click(replace);

    await waitFor(() => expect(onUnlocked).toHaveBeenCalled());
    expectOldVaultGone();
  });
});

describe('Opening another phrase over a vault without notes', () => {
  it('removes what the old vault left behind, and unlocks only afterwards', async () => {
    h.records = [];
    const onUnlocked = vi.fn();
    const { container } = render(<UnlockModal onUnlocked={onUnlocked} onSwitchToCreate={() => {}} />);
    const before = h.token;
    const unlocks: (string | null)[] = [];
    const off = vaultKeyManager.onUnlock(() => unlocks.push(h.token));
    submitPhrase(container, generatePhrase());

    await waitFor(() => expect(onUnlocked).toHaveBeenCalled());
    off();
    expectOldVaultGone();
    expect(unlocks).toEqual([h.token]);
    expect(h.token).not.toBe(before);
    expect(vaultKeyManager.isUnlocked()).toBe(true);
  });

  it('counts a note whose save was cut short', async () => {
    h.records = [];
    h.staged = [{ id: 'late' }];
    const { container } = render(<UnlockModal onUnlocked={() => {}} onSwitchToCreate={() => {}} />);
    submitPhrase(container, generatePhrase());

    await screen.findByText('Replace & Open');
    expect(h.records).toEqual([{ id: 'late' }]);
  });
});

describe('Opening another phrase over a vault whose notes were all deleted', () => {
  it.each([
    ['asks first while the cloud does not know about the deletes', 0 as const],
    ['opens directly once the cloud knows about them', 1 as const],
  ])('%s', async (_name, synced) => {
    h.records = [];
    h.tombstones = [{ id: 'a', synced }];
    const onUnlocked = vi.fn();
    const { container } = render(<UnlockModal onUnlocked={onUnlocked} onSwitchToCreate={() => {}} />);
    submitPhrase(container, generatePhrase());

    if (synced) await waitFor(() => expect(onUnlocked).toHaveBeenCalled());
    else await screen.findByText('Replace & Open');
    expect(h.unlockedAtReset).toBe(synced ? false : null);
  });
});

describe('Unlocking', () => {
  it('opens the stored vault without touching anything it holds', async () => {
    const phrase = generatePhrase();
    h.token = tokenOf(phrase);
    const onUnlocked = vi.fn();
    const { container } = render(<UnlockModal onUnlocked={onUnlocked} onSwitchToCreate={() => {}} />);
    submitPhrase(container, phrase);

    await waitFor(() => expect(onUnlocked).toHaveBeenCalled());
    expect(vaultKeyManager.isUnlocked()).toBe(true);
    expect(h.records).toEqual([{ id: 'a' }]);
    expect(h.biometricPhrase).toBe(true);
    expect(localStorage.getItem('ownnotes-supabase-auth')).toBe('{}');
  });
});

describe('Creating a vault over an existing one', () => {
  it('removes the phrase and credentials of the old vault', async () => {
    const onVaultCreated = vi.fn();
    render(<OnboardingModal onVaultCreated={onVaultCreated} onSwitchToUnlock={() => {}} />);
    await waitFor(() => expect(screen.getAllByRole('checkbox')).toHaveLength(2));
    // Turns biometrics off for the new vault, and confirms that the words were saved
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box);
    fireEvent.click(screen.getByText('Open My Vault'));

    await waitFor(() => expect(onVaultCreated).toHaveBeenCalled());
    expectOldVaultGone();
  });
});

describe('eraseLocalVault', () => {
  it('locks the vault before clearing storage, so a running sync cannot write to it', async () => {
    vaultKeyManager.unlock(generatePhrase());
    await eraseLocalVault();
    expect(h.unlockedAtReset).toBe(false);
  });
});
