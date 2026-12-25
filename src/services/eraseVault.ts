/**
 * Complete removal of a vault from this device. Every flow that erases or replaces the local vault
 * goes through here, so that none of them leaves something of the old vault behind.
 */

import { biometricService } from './biometricService.js';
import { clearStoredCredentials } from './credentials.js';
import { storageAdapter } from './storage/indexedDbAdapter.js';
import { vaultKeyManager } from './vaultKeyManager.js';

/**
 * Runs every step even if an earlier one fails, and then rejects if the removal is incomplete.
 * The order matters:
 * - the biometric phrase goes first, because locking shows the unlock screen, which would ask for it;
 * - the vault is locked before storage is cleared, so that a sync still running can't write to it.
 */
export async function eraseLocalVault(): Promise<void> {
  const steps: (() => void | Promise<void>)[] = [
    () => biometricService.disableBiometrics(),
    () => vaultKeyManager.lock(),
    () => clearStoredCredentials(),
    () => storageAdapter.resetVault(),
  ];

  const errors: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (err) {
      console.error('A step of the local vault removal failed:', err);
      errors.push(err);
    }
  }
  if (errors.length > 0) throw errors[0];
}
