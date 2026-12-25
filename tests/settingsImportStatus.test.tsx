// @vitest-environment happy-dom
import { it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';

const importVaultBackup = vi.hoisted(() => vi.fn());
vi.mock('../src/services/backup.js', () => ({ importVaultBackup, exportVaultBackup: vi.fn() }));
vi.mock('../src/services/biometricService.js', () => ({
  biometricService: { isAvailable: async () => ({ isAvailable: false }), isEnabled: async () => false },
}));

import { SettingsModal } from '../src/components/SettingsModal.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const noop = () => {};

async function importFile(container: HTMLElement, result: { imported: number; invalid: number }) {
  importVaultBackup.mockResolvedValueOnce({ skipped: 0, version: 1, ...result });
  const input = container.querySelector('input[type="file"]')!;
  await act(async () => {
    fireEvent.change(input, { target: { files: [{ text: async () => '{}' }] } });
    await vi.advanceTimersByTimeAsync(0);
  });
}

it('keeps the warning about notes left out when the timer of an earlier import runs out', async () => {
  vi.useFakeTimers();
  const { container } = render(
    <SettingsModal
      isOpen
      onClose={noop}
      autoLockMinutes={5}
      onChangeAutoLockMinutes={noop}
      onLockVault={noop}
      onPurgeVault={noop}
      onReloadNotes={noop}
    />
  );

  await importFile(container, { imported: 1, invalid: 0 });
  screen.getByText(/Restored 1 encrypted notes/);
  await importFile(container, { imported: 2, invalid: 3 });
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  screen.getByText(/3 could not be verified and were left out/);

  // A clean import still clears its own message
  await importFile(container, { imported: 4, invalid: 0 });
  screen.getByText(/Restored 4 encrypted notes/);
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(screen.queryByText(/Restored/)).toBeNull();
});
