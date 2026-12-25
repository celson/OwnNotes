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

const session = (token: string, expiresIn = 3600) =>
  JSON.stringify({
    access_token: token,
    refresh_token: 'refresh',
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + expiresIn,
    user: { id: 'u' },
  });

describe('clearStoredCredentials', () => {
  it('has removed everything local when it returns, and revokes the session on the server', () => {
    localStorage.setItem(SESSION, session('old-token'));
    const client = getSupabaseClient()!;
    const revoke = vi.spyOn(client.auth.admin, 'signOut').mockReturnValue(new Promise(() => {}));
    const resetClaim = vi.spyOn(supabaseSync, 'resetClaim');

    clearStoredCredentials();

    expectCleared();
    expect(revoke).toHaveBeenCalledWith('old-token', 'local');
    expect(resetClaim).toHaveBeenCalled();
    expect(getSupabaseClient()).not.toBe(client);
  });

  it.each([
    ['the server cannot be reached', () => Promise.reject(new Error('offline'))],
    ['the server refuses', () => Promise.resolve({ data: null, error: { message: 'no' } as never })],
  ])('only warns when %s', async (_name, answer) => {
    localStorage.setItem(SESSION, session('old-token'));
    vi.spyOn(getSupabaseClient()!.auth.admin, 'signOut').mockImplementation(answer);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    clearStoredCredentials();
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());

    expectCleared();
  });

  it('renews an expired session, without storing it, to revoke it on the server', async () => {
    localStorage.setItem(SESSION, session('expired', -60));
    const requests: { path: string; token: string | null }[] = [];
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const url = new URL(input);
      requests.push({ path: url.pathname, token: new Headers(init.headers).get('authorization') });
      return url.pathname.endsWith('/token')
        ? new Response(session('renewed'), { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response(null, { status: 204 });
    });

    try {
      clearStoredCredentials();
      expectCleared();
      const logouts = () => requests.filter((r) => r.path.endsWith('/logout'));
      await vi.waitFor(() => expect(logouts()).toHaveLength(1));
      expect(logouts()[0].token).toBe('Bearer renewed');
    } finally {
      vi.unstubAllGlobals();
    }

    expectCleared();
    expect(localStorage.getItem(`${SESSION}-revoke`)).toBeNull();
  });

  it('works with an unreadable session', () => {
    localStorage.setItem(SESSION, 'not json');
    clearStoredCredentials();
    expectCleared();
  });

  it('does not let a sign-in that was already running store a session', async () => {
    localStorage.removeItem(SESSION);
    let answer!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)));
    vi.stubGlobal('fetch', fetchMock);
    const signIn = getSupabaseClient()!.auth.signInAnonymously();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());

    clearStoredCredentials();
    answer(new Response(session('late'), { status: 200, headers: { 'content-type': 'application/json' } }));
    await signIn;
    vi.unstubAllGlobals();

    expectCleared();
  });

  it('keeps the old client away from the session of the next one', async () => {
    localStorage.setItem(SESSION, session('old-token'));
    const old = getSupabaseClient()!;
    vi.spyOn(old.auth.admin, 'signOut').mockResolvedValue({ data: null, error: null });
    clearStoredCredentials();

    localStorage.setItem(SESSION, session('new-token'));
    await old.auth.signOut({ scope: 'local' });

    expect((await old.auth.getSession()).data.session).toBeNull();
    expect((await getSupabaseClient()!.auth.getSession()).data.session?.access_token).toBe('new-token');
  });
});
