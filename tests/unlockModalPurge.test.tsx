// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({
  token: null as string | null,
  // Whether the phrase of the stored vault is held behind biometrics on this device
  biometricPhrase: true,
}));

vi.mock('../src/services/storage/indexedDbAdapter.js', () => ({
  storageAdapter: {
    getVerifierToken: async () => h.token,
    getAllEncrypted: async () => [{ id: 'a' }],
    initVault: async (t: string) => void (h.token = t),
    resetVault: async () => void (h.token = null),
  },
}));

vi.mock('../src/services/biometricService.js', () => ({
  biometricService: {
    isAvailable: async () => ({ isAvailable: true, canEnable: true }),
    isEnabled: async () => h.biometricPhrase,
    unlockWithBiometrics: async () => ({ success: false, error: 'cancelled', cancelled: true }),
    disableBiometrics: async () => void (h.biometricPhrase = false),
  },
}));

import { UnlockModal } from '../src/components/UnlockModal.js';
import { vaultKeyManager } from '../src/services/vaultKeyManager.js';
import { createVerifierToken, deriveAllKeys, generatePhrase, phraseToSeed } from '../src/crypto/index.js';

const BIOMETRIC_BUTTON = 'Desbloquear com Impressão Digital';

beforeEach(() => {
  h.token = createVerifierToken(deriveAllKeys(phraseToSeed(generatePhrase())).verifierKey);
  h.biometricPhrase = true;
});

afterEach(() => {
  cleanup();
  vaultKeyManager.lock();
});

describe('Removing the local vault from the unlock screen', () => {
  it('"Clear Local Data" also removes the phrase held behind biometrics', async () => {
    render(<UnlockModal onUnlocked={() => {}} onSwitchToCreate={() => {}} />);
    await screen.findByText(BIOMETRIC_BUTTON);

    fireEvent.click(screen.getByText('Clear Local Data'));
    const buttons = screen.getAllByRole('button');
    fireEvent.click(buttons[buttons.length - 1]);

    await screen.findByText(/Local vault cleared successfully/);
    expect(h.token).toBeNull();
    expect(h.biometricPhrase).toBe(false);
    expect(screen.queryByText(BIOMETRIC_BUTTON)).toBeNull();
  });

  it('"Replace & Open" removes the phrase of the vault that was replaced', async () => {
    const onUnlocked = vi.fn();
    const { container } = render(<UnlockModal onUnlocked={onUnlocked} onSwitchToCreate={() => {}} />);
    await screen.findByText(BIOMETRIC_BUTTON);

    const inputs = container.querySelectorAll('form input');
    generatePhrase()
      .split(' ')
      .forEach((word, i) => fireEvent.change(inputs[i], { target: { value: word } }));
    fireEvent.submit(container.querySelector('form')!);
    const replace = await screen.findByText('Replace & Open');
    expect(h.biometricPhrase).toBe(true);
    fireEvent.click(replace);

    await waitFor(() => expect(onUnlocked).toHaveBeenCalled());
    expect(h.biometricPhrase).toBe(false);
  });
});
