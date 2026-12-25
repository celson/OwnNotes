import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { biometricService } from '../src/services/biometricService.js';
import { Capacitor } from '@capacitor/core';
import { AccessControl, NativeBiometric } from '@capgo/capacitor-native-biometric';

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: vi.fn(),
  },
}));

vi.mock('@capgo/capacitor-native-biometric', async (importOriginal) => {
  const { AccessControl, BiometricAuthError } =
    await importOriginal<typeof import('@capgo/capacitor-native-biometric')>();
  return {
    AccessControl,
    BiometricAuthError,
    NativeBiometric: {
      isAvailable: vi.fn(),
      verifyIdentity: vi.fn(),
      setCredentials: vi.fn(),
      getCredentials: vi.fn(),
      getSecureCredentials: vi.fn(),
      isCredentialsSaved: vi.fn(),
      deleteCredentials: vi.fn(),
    },
  };
});

const store = new Map<string, string>();
const localStorageMock = {
  getItem: vi.fn((key: string) => store.get(key) ?? null),
  setItem: vi.fn((key: string, value: string) => store.set(key, String(value))),
  removeItem: vi.fn((key: string) => store.delete(key)),
  clear: vi.fn(() => store.clear()),
};
Object.defineProperty(globalThis, 'localStorage', {
  value: localStorageMock,
  writable: true,
});

describe('BiometricService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
  });

  describe('Non-native (Web / Desktop)', () => {
    beforeEach(() => {
      vi.mocked(Capacitor.isNativePlatform).mockReturnValue(false);
    });

    it('returns isAvailable: false on non-native platform', async () => {
      const res = await biometricService.isAvailable();
      expect(res.isAvailable).toBe(false);
      expect(res.reason).toContain('native mobile');
    });

    it('returns isEnabled: false on non-native platform', async () => {
      localStorage.setItem('ownnotes_biometric_enabled', 'true');
      const enabled = await biometricService.isEnabled();
      expect(enabled).toBe(false);
    });

    it('fails enableBiometrics on non-native platform', async () => {
      const res = await biometricService.enableBiometrics('abandon abandon ...');
      expect(res.success).toBe(false);
      expect(res.error).toContain('apenas em dispositivos móveis');
    });

    it('fails unlockWithBiometrics on non-native platform', async () => {
      const res = await biometricService.unlockWithBiometrics();
      expect(res.success).toBe(false);
      expect(res.error).toContain('apenas em dispositivos móveis');
    });

    it('handles disableBiometrics gracefully on non-native platform', async () => {
      localStorage.setItem('ownnotes_biometric_enabled', 'true');
      await biometricService.disableBiometrics();
      expect(localStorage.getItem('ownnotes_biometric_enabled')).toBeNull();
    });
  });

  describe('Native Platform (Android)', () => {
    const PROTECTED = 'com.ownnotes.app.vault';
    const LEGACY = 'com.ownnotes.app';
    const PHRASE = 'test phrase twelve words recovery key';
    const FLAG = 'ownnotes_biometric_enabled';

    // Follows the Android side of the plugin: protected and unprotected credentials are separate
    // entries, and storing or reading a protected one shows the biometric prompt.
    let plain: Map<string, string>;
    let guarded: Map<string, string>;
    let prompts: number;
    let promptError: (Error & { code?: string }) | null;

    const pluginError = (message: string, code: string) => Object.assign(new Error(message), { code });
    const prompt = () => {
      prompts++;
      if (promptError) throw promptError;
    };
    const setBiometry = (strong: boolean) =>
      vi.mocked(NativeBiometric.isAvailable).mockResolvedValue({
        isAvailable: true,
        biometryType: 3 as never,
        authenticationStrength: (strong ? 1 : 2) as never,
        deviceIsSecure: true,
        strongBiometryIsAvailable: strong,
      });

    beforeEach(() => {
      vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      plain = new Map();
      guarded = new Map();
      prompts = 0;
      promptError = null;
      setBiometry(true);

      vi.mocked(NativeBiometric.verifyIdentity).mockImplementation(async () => prompt());
      vi.mocked(NativeBiometric.setCredentials).mockImplementation(async (o) => {
        if (!o.accessControl) {
          plain.set(o.server, o.password);
          return;
        }
        prompt();
        guarded.set(o.server, o.password);
      });
      vi.mocked(NativeBiometric.getCredentials).mockImplementation(async ({ server }) => {
        const password = plain.get(server);
        if (password === undefined) throw new Error('No credentials found');
        return { username: 'vault_owner', password };
      });
      vi.mocked(NativeBiometric.getSecureCredentials).mockImplementation(async ({ server }) => {
        const password = guarded.get(server);
        if (password === undefined) throw pluginError('No protected credentials found', '21');
        prompt();
        return { username: 'vault_owner', password };
      });
      vi.mocked(NativeBiometric.isCredentialsSaved).mockImplementation(async ({ server }) => ({
        isSaved: plain.has(server) || guarded.has(server),
      }));
      vi.mocked(NativeBiometric.deleteCredentials).mockImplementation(async ({ server }) => {
        plain.delete(server);
        guarded.delete(server);
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('reports availability, and that only strong biometrics can be enabled', async () => {
      expect(await biometricService.isAvailable()).toMatchObject({ isAvailable: true, canEnable: true });
      setBiometry(false);
      expect(await biometricService.isAvailable()).toMatchObject({ isAvailable: true, canEnable: false });
    });

    it('handles native isAvailable error gracefully', async () => {
      vi.mocked(NativeBiometric.isAvailable).mockRejectedValue(new Error('Hardware missing'));
      expect(await biometricService.isAvailable()).toEqual({
        isAvailable: false,
        canEnable: false,
        reason: 'Hardware missing',
      });
    });

    describe('enabling', () => {
      it('stores the phrase only behind the biometric check, with one prompt', async () => {
        expect(await biometricService.enableBiometrics(` ${PHRASE} `)).toEqual({ success: true });

        expect(NativeBiometric.setCredentials).toHaveBeenCalledWith(
          expect.objectContaining({ accessControl: AccessControl.BIOMETRY_CURRENT_SET })
        );
        // A validity window would let the phrase be read without a new check
        expect(vi.mocked(NativeBiometric.setCredentials).mock.calls[0][0].authValidityDuration).toBeUndefined();
        expect(guarded.get(PROTECTED)).toBe(PHRASE);
        expect(plain.size).toBe(0);
        expect(prompts).toBe(1);
        expect(localStorage.getItem(FLAG)).toBe('true');
      });

      it('removes an unprotected copy left by an older version', async () => {
        plain.set(LEGACY, 'old');
        await biometricService.enableBiometrics(PHRASE);
        expect(plain.size).toBe(0);
      });

      it('stores nothing if the user cancels', async () => {
        promptError = pluginError('User canceled', '16');
        expect(await biometricService.enableBiometrics(PHRASE)).toEqual({ success: false, error: 'User canceled' });
        expect(guarded.size + plain.size).toBe(0);
        expect(localStorage.getItem(FLAG)).toBeNull();
      });

      it('refuses when the device only has weak biometrics', async () => {
        setBiometry(false);
        expect((await biometricService.enableBiometrics(PHRASE)).success).toBe(false);
        expect(NativeBiometric.setCredentials).not.toHaveBeenCalled();
      });
    });

    describe('unlocking', () => {
      it('reads the protected phrase with one prompt and no separate identity check', async () => {
        guarded.set(PROTECTED, PHRASE);
        expect(await biometricService.unlockWithBiometrics()).toEqual({ success: true, phrase: PHRASE });
        expect(prompts).toBe(1);
        expect(NativeBiometric.verifyIdentity).not.toHaveBeenCalled();
        expect(NativeBiometric.getCredentials).not.toHaveBeenCalled();
      });

      it('marks a dismissed prompt as cancelled and keeps the credential, in any language', async () => {
        localStorage.setItem(FLAG, 'true');
        guarded.set(PROTECTED, PHRASE);
        promptError = pluginError('Fechar', '16');
        const res = await biometricService.unlockWithBiometrics();
        expect(res).toEqual({ success: false, error: 'Fechar', cancelled: true });
        expect(guarded.get(PROTECTED)).toBe(PHRASE);
        expect(await biometricService.isEnabled()).toBe(true);
      });

      it('turns itself off with an explanation when new biometrics destroyed the key', async () => {
        localStorage.setItem(FLAG, 'true');
        guarded.set(PROTECTED, PHRASE);
        vi.mocked(NativeBiometric.getSecureCredentials).mockImplementation(async ({ server }) => {
          guarded.delete(server);
          throw pluginError('Biometric crypto object unavailable', '0');
        });
        const res = await biometricService.unlockWithBiometrics();
        expect(res.success).toBe(false);
        expect(res.error).toContain('12 palavras');
        expect(await biometricService.isEnabled()).toBe(false);
      });

      it('returns an error if nothing is stored', async () => {
        const res = await biometricService.unlockWithBiometrics();
        expect(res.success).toBe(false);
        expect(res.error).toContain('12 palavras');
      });
    });

    describe('unlocking with a credential from 0.5.14 or older', () => {
      beforeEach(() => {
        localStorage.setItem(FLAG, 'true');
        plain.set(LEGACY, PHRASE);
      });

      it('moves the phrase behind the biometric check with a single prompt', async () => {
        expect(await biometricService.unlockWithBiometrics()).toEqual({ success: true, phrase: PHRASE });
        expect(prompts).toBe(1);
        expect(guarded.get(PROTECTED)).toBe(PHRASE);
        expect(plain.size).toBe(0);
      });

      it('never returns the phrase when the check fails, and keeps it for the next try', async () => {
        for (const code of ['2', '4', '10', '15', '16']) {
          promptError = pluginError('failed', code);
          const res = await biometricService.unlockWithBiometrics();
          expect(res.success).toBe(false);
          expect(res.phrase).toBeUndefined();
        }
        expect(NativeBiometric.verifyIdentity).not.toHaveBeenCalled();
        expect(plain.get(LEGACY)).toBe(PHRASE);
      });

      it('still unlocks, after an identity check, with weak biometrics or a refused key', async () => {
        setBiometry(false);
        expect((await biometricService.unlockWithBiometrics()).phrase).toBe(PHRASE);
        expect(NativeBiometric.setCredentials).not.toHaveBeenCalled();

        setBiometry(true);
        vi.mocked(NativeBiometric.setCredentials).mockRejectedValue(pluginError('crypto object unavailable', '0'));
        expect((await biometricService.unlockWithBiometrics()).phrase).toBe(PHRASE);
        expect(NativeBiometric.verifyIdentity).toHaveBeenCalledTimes(2);
        expect(plain.get(LEGACY)).toBe(PHRASE);

        promptError = pluginError('no', '16');
        expect((await biometricService.unlockWithBiometrics()).phrase).toBeUndefined();
      });

      it('removes a leftover unprotected copy on the next unlock', async () => {
        guarded.set(PROTECTED, PHRASE);
        vi.mocked(NativeBiometric.deleteCredentials).mockRejectedValueOnce(new Error('busy'));
        expect((await biometricService.unlockWithBiometrics()).success).toBe(true);
        expect(plain.has(LEGACY)).toBe(true);
        expect((await biometricService.unlockWithBiometrics()).success).toBe(true);
        expect(plain.has(LEGACY)).toBe(false);
      });
    });

    it('disabling deletes both credentials, even if one deletion fails', async () => {
      localStorage.setItem(FLAG, 'true');
      plain.set(LEGACY, PHRASE);
      guarded.set(PROTECTED, PHRASE);
      vi.mocked(NativeBiometric.deleteCredentials).mockRejectedValueOnce(new Error('busy'));
      await expect(biometricService.disableBiometrics()).rejects.toThrow(/could not be deleted/);
      expect(plain.has(LEGACY)).toBe(false);
      expect(NativeBiometric.deleteCredentials).toHaveBeenCalledTimes(2);
      expect(localStorage.getItem(FLAG)).toBeNull();
    });

    it('does not report a failed deletion when no phrase was stored', async () => {
      vi.mocked(NativeBiometric.deleteCredentials).mockRejectedValueOnce(new Error('busy'));
      await expect(biometricService.disableBiometrics()).resolves.toBeUndefined();
    });
  });
});
