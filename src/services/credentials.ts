/**
 * Removal of the account credentials this device holds, as part of a complete purge.
 * The Supabase URL and anon key are configuration and are kept.
 */

import { discardSupabaseSession } from './supabase/client.js';
import { supabaseSync } from './supabase/syncService.js';
import { setStoredGitHubToken } from './updateService.js';

/** Done when it returns, even offline: a vault can be created or opened right afterwards. */
export function clearStoredCredentials(): void {
  setStoredGitHubToken('');
  discardSupabaseSession();
  supabaseSync.resetClaim();
}
