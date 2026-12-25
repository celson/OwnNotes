/**
 * Complete removal of a vault from this device. Every flow that erases or replaces the local vault
 * goes through here, so that none of them leaves something of the old vault behind.
 */

import { biometricService } from './biometricService.js';
import { clearStoredCredentials } from './credentials.js';
import { detachSupabaseClient } from './supabase/client.js';
import { storageAdapter } from './storage/indexedDbAdapter.js';
import { vaultKeyManager } from './vaultKeyManager.js';

let channel: BroadcastChannel | null = null;

/** One channel per tab for both directions: a channel does not receive its own messages */
function getChannel(): BroadcastChannel | null {
  if (!channel && typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel('ownnotes-vault-erased');
  }
  return channel;
}

/**
 * Calls back when another tab erases the vault, which all tabs share. The callback has to discard
 * unsaved edits and lock.
 */
export function onVaultErasedElsewhere(cb: () => void): () => void {
  const listener = () => {
    detachSupabaseClient();
    cb();
  };
  const current = getChannel();
  current?.addEventListener('message', listener);
  return () => current?.removeEventListener('message', listener);
}

/**
 * Runs every step even if an earlier one fails, and then rejects if the removal is incomplete.
 * The order matters:
 * - other tabs are told first, so that they stop writing before storage is cleared;
 * - the biometric phrase goes before the lock, because locking shows the unlock screen, which would ask for it;
 * - the vault is locked before storage is cleared, so that a sync still running can't write to it.
 */
export async function eraseLocalVault(): Promise<void> {
  const steps: (() => void | Promise<void>)[] = [
    () => getChannel()?.postMessage('erased'),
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
