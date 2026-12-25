// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { clearStoredCredentials } from '../src/services/credentials.js';
import { getSupabaseClient } from '../src/services/supabase/client.js';
import { supabaseSync } from '../src/services/supabase/syncService.js';

const SESSION = 'ownnotes-supabase-auth';

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('ownnotes_github_token', 'token');
  localStorage.setItem('ownnotes_supabase_url', 'https://example.invalid');
  localStorage.setItem('ownnotes_supabase_anon_key', 'anon');
  localStorage.setItem(SESSION, '{}');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const expectCleared = () => {
  expect(localStorage.getItem('ownnotes_github_token')).toBeNull();
  expect(localStorage.getItem(SESSION)).toBeNull();
  expect(localStorage.getItem('ownnotes_supabase_url')).toBe('https://example.invalid');
  expect(localStorage.getItem('ownnotes_supabase_anon_key')).toBe('anon');
};

describe('clearStoredCredentials', () => {
  it('signs out locally and resets the claim and client', async () => {
    const client = getSupabaseClient()!;
    const signOut = vi.spyOn(client.auth, 'signOut').mockResolvedValue({ error: null });
    const resetClaim = vi.spyOn(supabaseSync, 'resetClaim');

    await clearStoredCredentials();

    expect(signOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(resetClaim).toHaveBeenCalled();
    expect(getSupabaseClient()).not.toBe(client);
    expectCleared();
  });

  it('removes the session when signing out fails', async () => {
    vi.spyOn(getSupabaseClient()!.auth, 'signOut').mockRejectedValue(new Error('offline'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await clearStoredCredentials();

    expectCleared();
  });

  it('does not wait forever for an unreachable server', async () => {
    vi.spyOn(getSupabaseClient()!.auth, 'signOut').mockReturnValue(new Promise(() => {}));
    vi.useFakeTimers();

    const done = clearStoredCredentials();
    await vi.advanceTimersByTimeAsync(3000);
    await done;

    expectCleared();
  });
});
