/**
 * Removal of the account credentials this device holds, as part of a complete purge.
 * The Supabase URL and anon key are configuration and are kept.
 */

import { getSupabaseClient, resetSupabaseClient, SUPABASE_AUTH_STORAGE_KEY } from './supabase/client.js';
import { supabaseSync } from './supabase/syncService.js';
import { setStoredGitHubToken } from './updateService.js';

// Refreshing an expired session retries for a long time when offline
const SIGN_OUT_TIMEOUT_MS = 3000;

/** Never throws: the local purge must complete even offline or with a broken configuration. */
export async function clearStoredCredentials(): Promise<void> {
  setStoredGitHubToken('');

  try {
    const signOut = getSupabaseClient()?.auth.signOut({ scope: 'local' });
    await Promise.race([signOut, new Promise((resolve) => setTimeout(resolve, SIGN_OUT_TIMEOUT_MS))]);
  } catch (err) {
    console.warn('Supabase sign-out failed; removing the stored session anyway:', err);
  }

  try {
    // signOut keeps the session when the server cannot be reached
    localStorage.removeItem(SUPABASE_AUTH_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
  resetSupabaseClient();
  supabaseSync.resetClaim();
}
