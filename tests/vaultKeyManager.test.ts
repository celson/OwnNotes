// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { vaultKeyManager } from '../src/services/vaultKeyManager.js';
import { generatePhrase } from '../src/crypto/mnemonic.js';

describe('VaultKeyManager Security Lifecycle', () => {
  beforeEach(() => {
    vaultKeyManager.lock();
  });

  it('starts locked with no key in memory', () => {
    expect(vaultKeyManager.isUnlocked()).toBe(false);
    expect(() => vaultKeyManager.getKeyCopy()).toThrow('Vault is locked');
  });

  it('unlocks with a valid phrase and provides volatile key copy', () => {
    const phrase = generatePhrase();
    const { verifierKey, syncProof } = vaultKeyManager.unlock(phrase);

    expect(vaultKeyManager.isUnlocked()).toBe(true);
    expect(verifierKey.length).toBe(32);
    expect(syncProof.length).toBe(64);
    expect(vaultKeyManager.getSyncProof()).toBe(syncProof);

    const keyCopy = vaultKeyManager.getKeyCopy();
    expect(keyCopy.length).toBe(32);
    expect(keyCopy.some((b) => b !== 0)).toBe(true);
  });

  it('locks immediately, wipes volatile key memory and triggers listeners', () => {
    const phrase = generatePhrase();
    vaultKeyManager.unlock(phrase);

    let lockNotified = false;
    const unsubscribe = vaultKeyManager.onLock(() => {
      lockNotified = true;
    });

    vaultKeyManager.lock();

    expect(vaultKeyManager.isUnlocked()).toBe(false);
    expect(lockNotified).toBe(true);
    expect(() => vaultKeyManager.getKeyCopy()).toThrow('Vault is locked');
    expect(vaultKeyManager.getSyncProof()).toBeNull();

    unsubscribe();
  });

  it('tracks remaining auto-lock seconds when unlocked and resets to 0 on lock', () => {
    expect(vaultKeyManager.getRemainingSeconds()).toBe(0);

    const phrase = generatePhrase();
    vaultKeyManager.unlock(phrase);

    const remaining = vaultKeyManager.getRemainingSeconds();
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThanOrEqual(vaultKeyManager.getAutoLockMinutes() * 60);

    vaultKeyManager.lock();
    expect(vaultKeyManager.getRemainingSeconds()).toBe(0);
  });

  it('notifies onActivity when timer resets', () => {
    const phrase = generatePhrase();
    vaultKeyManager.unlock(phrase);

    let activityCount = 0;
    const unsub = vaultKeyManager.onActivity(() => {
      activityCount++;
    });

    vaultKeyManager.resetAutoLockTimer(true);
    expect(activityCount).toBe(1);

    unsub();
  });
});

describe('formatAutoLockTime', () => {
  it('formats countdown times correctly', async () => {
    const { formatAutoLockTime } = await import('../src/services/vaultKeyManager.js');

    expect(formatAutoLockTime(900)).toBe('15m 00s');
    expect(formatAutoLockTime(899)).toBe('14m 59s');
    expect(formatAutoLockTime(65)).toBe('1m 05s');
    expect(formatAutoLockTime(60)).toBe('1m 00s');
    expect(formatAutoLockTime(59)).toBe('59s');
    expect(formatAutoLockTime(1)).toBe('1s');
    expect(formatAutoLockTime(0)).toBe('0s');
    expect(formatAutoLockTime(-10)).toBe('0s');
  });
});

describe('onBeforeLock', () => {
  beforeEach(() => {
    vaultKeyManager.lock();
  });

  it('runs before the keys are wiped, only when unlocked', () => {
    const seen: boolean[] = [];
    const unsubscribe = vaultKeyManager.onBeforeLock(() => {
      seen.push(vaultKeyManager.getKeyCopy().some((b) => b !== 0));
    });

    vaultKeyManager.lock();
    vaultKeyManager.unlock(generatePhrase());
    vaultKeyManager.lock();
    vaultKeyManager.lock();
    expect(seen).toEqual([true]);

    unsubscribe();
    vaultKeyManager.unlock(generatePhrase());
    vaultKeyManager.lock();
    expect(seen).toEqual([true]);
  });

  it('still locks when a listener throws or re-enters lock()', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let calls = 0;
    const unsubscribeThrowing = vaultKeyManager.onBeforeLock(() => {
      throw new Error('boom');
    });
    const unsubscribeReentrant = vaultKeyManager.onBeforeLock(() => {
      calls++;
      vaultKeyManager.lock();
    });

    vaultKeyManager.unlock(generatePhrase());
    vaultKeyManager.lock();

    expect(vaultKeyManager.isUnlocked()).toBe(false);
    expect(calls).toBe(1);
    unsubscribeThrowing();
    unsubscribeReentrant();
    error.mockRestore();
  });
});

describe('auto-lock after timers were suspended', () => {
  const HOUR = 3600e3;

  beforeEach(() => {
    vaultKeyManager.lock();
    vaultKeyManager.setAutoLockMinutes(15);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vaultKeyManager.lock();
    vi.useRealTimers();
    vaultKeyManager.setAutoLockMinutes(15);
  });

  // Moves the clock without firing timers, like a sleeping machine
  const sleep = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it.each([
    ['mousemove', () => void window.dispatchEvent(new Event('mousemove'))],
    ['a forced timer reset', () => vaultKeyManager.resetAutoLockTimer(true)],
    ['an auto-lock setting change', () => vaultKeyManager.setAutoLockMinutes(60)],
    ['disabling auto-lock', () => vaultKeyManager.setAutoLockMinutes(0)],
    ['visibilitychange', () => void document.dispatchEvent(new Event('visibilitychange'))],
    ['focus', () => void window.dispatchEvent(new Event('focus'))],
    ['pageshow', () => void window.dispatchEvent(new Event('pageshow'))],
  ])('locks on %s once the deadline has passed', (_name, wake) => {
    vaultKeyManager.unlock(generatePhrase());
    sleep(8 * HOUR);
    wake();
    expect(vaultKeyManager.isUnlocked()).toBe(false);
  });

  it('checks the deadline before the activity throttle', () => {
    vaultKeyManager.setAutoLockMinutes(0.005); // 300 ms, shorter than the 1 s throttle
    vaultKeyManager.unlock(generatePhrase());
    sleep(500);
    window.dispatchEvent(new Event('mousemove'));
    expect(vaultKeyManager.isUnlocked()).toBe(false);
  });

  it('can unlock again after an expired session', () => {
    vaultKeyManager.unlock(generatePhrase());
    sleep(8 * HOUR);
    vaultKeyManager.unlock(generatePhrase());
    expect(vaultKeyManager.isUnlocked()).toBe(true);
  });

  it('does not lock on wake while the deadline is still ahead', () => {
    vaultKeyManager.unlock(generatePhrase());
    sleep(60e3);
    window.dispatchEvent(new Event('focus'));
    expect(vaultKeyManager.isUnlocked()).toBe(true);
  });

  it('never locks when auto-lock is disabled', () => {
    vaultKeyManager.setAutoLockMinutes(0);
    vaultKeyManager.unlock(generatePhrase());
    sleep(8 * HOUR);
    window.dispatchEvent(new Event('mousemove'));
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(vaultKeyManager.isUnlocked()).toBe(true);
  });
});
