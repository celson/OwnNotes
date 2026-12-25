/**
 * Biometric Authentication Service.
 *
 * Security Invariants:
 * 1. The BIP-39 mnemonic phrase is stored strictly inside the device's
 *    hardware-backed secure storage (Android KeyStore / iOS Keychain).
 * 2. The key that encrypts the phrase can only be used after a strong (Class 3)
 *    biometric check: the prompt is bound to the decryption itself, so app code
 *    cannot read the phrase without it. Enrolling a new fingerprint or face
 *    destroys the key, and the 12 words are needed to turn biometrics on again.
 * 3. Once retrieved to unlock the vault, memory is handled through VaultKeyManager
 *    and wiped with zeroes (`fill(0)`) after key derivation.
 * 4. Disabling biometrics immediately deletes the stored credentials from KeyStore.
 *
 * Up to 0.5.14 the phrase was stored without invariant 2: the prompt was only a
 * screen in front of a credential that could be read without it. That copy is
 * replaced by a protected one on the first biometric unlock.
 */

import { Capacitor } from '@capacitor/core';
import { AccessControl, BiometricAuthError, NativeBiometric } from '@capgo/capacitor-native-biometric';

const PROTECTED_SERVER_ID = 'com.ownnotes.app.vault';
/** Where versions up to 0.5.14 kept the phrase, readable without a biometric check */
const LEGACY_SERVER_ID = 'com.ownnotes.app';
const BIOMETRIC_USERNAME = 'vault_owner';
const BIOMETRIC_STORAGE_KEY = 'ownnotes_biometric_enabled';

export interface BiometricAvailability {
  isAvailable: boolean;
  /** Whether biometric unlock can be turned on: this needs a strong (Class 3) biometric */
  canEnable: boolean;
  biometryType?: string;
  reason?: string;
}

export interface BiometricUnlockResult {
  success: boolean;
  phrase?: string;
  error?: string;
  /** The user dismissed the prompt: not worth an error message */
  cancelled?: boolean;
}

const NOT_NATIVE_ERROR = 'Disponível apenas em dispositivos móveis.';
const NOT_FOUND_ERROR =
  'A chave biométrica não está mais disponível, o que acontece quando as digitais ou o rosto cadastrados no aparelho mudam. ' +
  'Digite suas 12 palavras e ative a biometria de novo nas configurações.';

function describeError(err: unknown): { message: string; code: number | null } {
  const message = err instanceof Error ? err.message : String(err);
  const raw = (err as { code?: unknown } | null)?.code;
  const code = raw === undefined || raw === null || raw === '' ? NaN : Number(raw);
  return { message, code: Number.isNaN(code) ? null : code };
}

function failure(err: unknown): BiometricUnlockResult {
  const { message, code } = describeError(err);
  const cancelled = code === BiometricAuthError.USER_CANCEL || code === BiometricAuthError.SYSTEM_CANCEL;
  return cancelled ? { success: false, error: message, cancelled } : { success: false, error: message };
}

class BiometricService {
  /**
   * Checks whether biometric hardware is present, enrolled, and supported on this platform.
   */
  public async isAvailable(): Promise<BiometricAvailability> {
    if (!Capacitor.isNativePlatform()) {
      return { isAvailable: false, canEnable: false, reason: 'Biometrics only supported on native mobile devices' };
    }

    try {
      const result = await NativeBiometric.isAvailable();
      return {
        isAvailable: Boolean(result.isAvailable),
        canEnable: Boolean(result.isAvailable && result.strongBiometryIsAvailable),
        biometryType: result.biometryType != null ? String(result.biometryType) : undefined,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { isAvailable: false, canEnable: false, reason: msg };
    }
  }

  /**
   * Checks whether the user has previously enabled biometric unlock for this vault.
   */
  public async isEnabled(): Promise<boolean> {
    if (!Capacitor.isNativePlatform()) return false;
    return localStorage.getItem(BIOMETRIC_STORAGE_KEY) === 'true';
  }

  /**
   * Stores the phrase under a key that needs a biometric check, which also shows the prompt.
   * Any unprotected copy left by an older version is then removed.
   */
  private async storeProtected(phrase: string, title: string): Promise<void> {
    await NativeBiometric.setCredentials({
      server: PROTECTED_SERVER_ID,
      username: BIOMETRIC_USERNAME,
      password: phrase,
      accessControl: AccessControl.BIOMETRY_CURRENT_SET,
      title,
      negativeButtonText: 'Cancelar',
    });
    await this.removeLegacyCopy();
  }

  /** Retried on every unlock, so a failure here must not make the unlock fail */
  private async removeLegacyCopy(): Promise<void> {
    try {
      if (await this.isSaved(LEGACY_SERVER_ID)) {
        await NativeBiometric.deleteCredentials({ server: LEGACY_SERVER_ID });
      }
    } catch (err) {
      console.warn('Could not remove the unprotected biometric credential:', err);
    }
  }

  private async isSaved(server: string): Promise<boolean> {
    return (await NativeBiometric.isCredentialsSaved({ server })).isSaved;
  }

  /**
   * Enables biometric unlock by storing the mnemonic phrase in the hardware-backed
   * keystore, under a key that only a biometric check can use.
   */
  public async enableBiometrics(phrase: string): Promise<{ success: boolean; error?: string }> {
    if (!Capacitor.isNativePlatform()) {
      return { success: false, error: NOT_NATIVE_ERROR };
    }

    try {
      if (!(await this.isAvailable()).canEnable) {
        return {
          success: false,
          error: 'Este aparelho não oferece uma biometria forte o bastante para proteger a sua frase.',
        };
      }

      await this.storeProtected(phrase.trim(), 'Ativar Biometria');
      localStorage.setItem(BIOMETRIC_STORAGE_KEY, 'true');
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: describeError(err).message };
    }
  }

  /**
   * Disables biometric unlock and purges the stored credentials from hardware KeyStore.
   * Rejects if a copy of the phrase is still stored afterwards.
   */
  public async disableBiometrics(): Promise<void> {
    try {
      if (Capacitor.isNativePlatform()) {
        const results = await Promise.all(
          [PROTECTED_SERVER_ID, LEGACY_SERVER_ID].map((server) => this.deleteCredential(server))
        );
        if (results.includes(false)) {
          throw new Error('the recovery phrase stored for biometric unlock could not be deleted');
        }
      }
    } finally {
      localStorage.removeItem(BIOMETRIC_STORAGE_KEY);
    }
  }

  /** Returns false if the credential is, or may be, still stored */
  private async deleteCredential(server: string): Promise<boolean> {
    try {
      await NativeBiometric.deleteCredentials({ server });
      return true;
    } catch (err) {
      console.warn('Could not purge biometric credentials from KeyStore:', err);
      // Without a stored credential there was nothing to delete, and nothing is left behind
      return this.isSaved(server).then((saved) => !saved, () => false);
    }
  }

  /**
   * Prompts the user for biometric verification and retrieves the stored phrase.
   */
  public async unlockWithBiometrics(): Promise<BiometricUnlockResult> {
    if (!Capacitor.isNativePlatform()) {
      return { success: false, error: NOT_NATIVE_ERROR };
    }

    try {
      if (await this.isSaved(PROTECTED_SERVER_ID)) return await this.unlockProtected();
      if (await this.isSaved(LEGACY_SERVER_ID)) return await this.unlockLegacy();
      return this.credentialLost();
    } catch (err: unknown) {
      return failure(err);
    }
  }

  private credentialLost(): BiometricUnlockResult {
    localStorage.removeItem(BIOMETRIC_STORAGE_KEY);
    return { success: false, error: NOT_FOUND_ERROR };
  }

  private async unlockProtected(): Promise<BiometricUnlockResult> {
    try {
      const { password } = await NativeBiometric.getSecureCredentials({
        server: PROTECTED_SERVER_ID,
        reason: 'Desbloquear cofre com sua impressão digital',
        title: 'Desbloquear OwnNotes',
        subtitle: 'Autenticação Biométrica',
        description: 'Toque no sensor de impressão digital para continuar.',
        negativeButtonText: 'Cancelar',
      });
      if (!password) return this.credentialLost();

      await this.removeLegacyCopy();
      return { success: true, phrase: password };
    } catch (err: unknown) {
      // When the enrolled biometrics change, the plugin reports a generic error and drops the credential
      if (!(await this.isSaved(PROTECTED_SERVER_ID))) return this.credentialLost();
      return failure(err);
    }
  }

  /**
   * Unlocks with a credential stored by version 0.5.14 or older. Storing the protected copy
   * asks for the biometric check, so the user sees a single prompt.
   */
  private async unlockLegacy(): Promise<BiometricUnlockResult> {
    const { password: phrase } = await NativeBiometric.getCredentials({ server: LEGACY_SERVER_ID });
    if (!phrase) return this.credentialLost();

    if ((await this.isAvailable()).canEnable) {
      try {
        await this.storeProtected(phrase, 'Desbloquear OwnNotes');
        return { success: true, phrase };
      } catch (err: unknown) {
        // Anything but a keystore failure means the user was not verified
        if (describeError(err).code !== BiometricAuthError.UNKNOWN_ERROR) return failure(err);
        console.warn('Could not protect the stored phrase with biometrics:', err);
      }
    }

    // No strong biometric, or the keystore refused the key: keep unlocking as before instead of
    // locking out someone who relies on it
    await NativeBiometric.verifyIdentity({
      reason: 'Desbloquear cofre com sua impressão digital',
      title: 'Desbloquear OwnNotes',
      subtitle: 'Autenticação Biométrica',
      description: 'Toque no sensor de impressão digital para continuar.',
      negativeButtonText: 'Cancelar',
    });
    return { success: true, phrase };
  }
}

export const biometricService = new BiometricService();
