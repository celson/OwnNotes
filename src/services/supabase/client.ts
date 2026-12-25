/**
 * Supabase Client Factory.
 */

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseConfig, type SupabaseConfig } from './config.js';

export const SUPABASE_AUTH_STORAGE_KEY = 'ownnotes-supabase-auth';

/** The parts of the session stored by supabase-js that are needed to revoke it */
interface StoredSession {
  access_token?: string;
  refresh_token?: string;
  expires_at?: number;
}

let cachedClient: SupabaseClient | null = null;
/** Bumped to cut every existing client off from the stored session */
let sessionGeneration = 0;
let lastUsedUrl = '';
let lastUsedKey = '';

/**
 * Session storage for one client. After `discardSupabaseSession` it reads and writes nothing, so a
 * sign-in or token refresh still running in a discarded client can't bring a session back, nor
 * touch the session of the client that replaced it.
 */
function createSessionStorage() {
  const generation = sessionGeneration;
  const isCurrent = () => generation === sessionGeneration;
  return {
    getItem: (key: string) => (isCurrent() ? localStorage.getItem(key) : null),
    setItem: (key: string, value: string) => {
      if (isCurrent()) localStorage.setItem(key, value);
    },
    removeItem: (key: string) => {
      if (isCurrent()) localStorage.removeItem(key);
    },
  };
}

export function getSupabaseClient(): SupabaseClient | null {
  const config = getSupabaseConfig();
  if (!config) {
    cachedClient = null;
    return null;
  }

  if (cachedClient && lastUsedUrl === config.url && lastUsedKey === config.anonKey) {
    return cachedClient;
  }

  try {
    cachedClient = createClient(config.url, config.anonKey, {
      auth: {
        // A real (anonymous) auth session is required: Supabase Row Level Security and
        // Realtime authorization are both evaluated against auth.uid(), not against
        // client-supplied filters. The session token itself carries no vault secret —
        // it only identifies this device to the `vault_owners` ownership check.
        persistSession: true,
        autoRefreshToken: true,
        storageKey: SUPABASE_AUTH_STORAGE_KEY,
        ...(typeof localStorage !== 'undefined' && { storage: createSessionStorage() }),
      },
    });
    lastUsedUrl = config.url;
    lastUsedKey = config.anonKey;
    return cachedClient;
  } catch (err) {
    console.error('Failed to initialize Supabase client:', err);
    return null;
  }
}

export function resetSupabaseClient(): void {
  cachedClient = null;
  lastUsedUrl = '';
  lastUsedKey = '';
}

/**
 * Revokes a session that is no longer stored on this device. The server refuses an expired access
 * token, so that one is renewed first, in a client that stores and broadcasts nothing.
 */
async function revokeSession(
  client: SupabaseClient,
  session: StoredSession,
  config: SupabaseConfig
): Promise<void> {
  try {
    let token = session.access_token;
    const expiresAt = session.expires_at;
    // The margin covers a slow request and a clock that is slightly off
    if (session.refresh_token && typeof expiresAt === 'number' && expiresAt * 1000 < Date.now() + 60_000) {
      const temporary = createClient(config.url, config.anonKey, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
          storageKey: `${SUPABASE_AUTH_STORAGE_KEY}-revoke`,
        },
      });
      const { data, error } = await temporary.auth.refreshSession({ refresh_token: session.refresh_token });
      if (error) throw error;
      token = data.session?.access_token;
    }
    if (!token) return;
    // Not auth.signOut(): that also edits the stored session, which may be a new one by then
    const { error } = await client.auth.admin.signOut(token, 'local');
    if (error) throw error;
  } catch (err) {
    console.warn('Could not revoke the Supabase session on the server:', err instanceof Error ? err.message : err);
  }
}

/** Cuts this tab's client off from the stored session, without touching the session itself. */
export function detachSupabaseClient(): void {
  const client = cachedClient;
  sessionGeneration++;
  resetSupabaseClient();
  void client?.auth.stopAutoRefresh().catch(() => {});
}

/**
 * Forgets this device's Supabase session. Everything local happens before this returns, so a vault
 * opened right afterwards starts from a clean client. The server is told in the background.
 */
export function discardSupabaseSession(): void {
  const config = getSupabaseConfig();
  let session: StoredSession | null = null;
  let client: SupabaseClient | null = null;
  try {
    const stored = localStorage.getItem(SUPABASE_AUTH_STORAGE_KEY);
    session = stored ? (JSON.parse(stored) as StoredSession | null) : null;
    client = getSupabaseClient();
  } catch {
    // Unreadable session: there is nothing to revoke
  }

  detachSupabaseClient();
  try {
    localStorage.removeItem(SUPABASE_AUTH_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }

  if (client && session && config) void revokeSession(client, session, config);
}

/**
 * Ensures the client holds an authenticated (anonymous) session.
 * Required before any read/write/realtime call: RLS policies on `ownnotes_records`
 * only grant access to `authenticated` sessions that have claimed the vault via
 * the `claim_vault` RPC (see supabase/schema.sql).
 */
export async function ensureAuthenticated(client: SupabaseClient): Promise<boolean> {
  const { data } = await client.auth.getSession();
  if (data.session) return true;

  const { error } = await client.auth.signInAnonymously();
  if (error) {
    console.error('Supabase anonymous sign-in failed:', error);
    return false;
  }
  return true;
}
