// @vitest-environment happy-dom
import { it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

vi.mock('../src/services/biometricService.js', () => ({
  biometricService: {
    isAvailable: async () => ({ isAvailable: true, canEnable: true }),
    isEnabled: async () => false,
  },
}));

import { SettingsModal } from '../src/components/SettingsModal.js';
import { supabaseSync } from '../src/services/supabase/syncService.js';

const SESSION = 'ownnotes-supabase-auth';
const PHRASE_FIELD = /Digite suas 12 palavras/;
const noop = () => {};

const settings = (isOpen = true) => (
  <SettingsModal
    isOpen={isOpen}
    onClose={noop}
    autoLockMinutes={5}
    onChangeAutoLockMinutes={noop}
    onLockVault={noop}
    onPurgeVault={noop}
    onReloadNotes={noop}
  />
);

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('ownnotes_supabase_url', 'https://one.invalid');
  localStorage.setItem('ownnotes_supabase_anon_key', 'anon');
  localStorage.setItem(SESSION, '{}');
  vi.spyOn(supabaseSync, 'testConnection').mockResolvedValue({ success: false, message: 'test over' });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('forgets a typed recovery phrase when the dialog closes', async () => {
  const { rerender } = render(settings());
  fireEvent.click(await screen.findByText('Ativar'));
  fireEvent.change(screen.getByPlaceholderText(PHRASE_FIELD), { target: { value: 'secret words' } });

  rerender(settings(false));
  rerender(settings());
  expect(screen.queryByPlaceholderText(PHRASE_FIELD)).toBeNull();
  fireEvent.click(await screen.findByText('Ativar'));
  expect((screen.getByPlaceholderText(PHRASE_FIELD) as HTMLTextAreaElement).value).toBe('');
});

const openCloudTab = () => {
  render(settings());
  fireEvent.click(screen.getAllByRole('button').find((b) => /Supabase/.test(b.textContent ?? ''))!);
};
const save = async () => {
  fireEvent.click(screen.getAllByRole('button').find((b) => /Save|Test/.test(b.textContent ?? ''))!);
  await screen.findByText(/test over/);
};

it('keeps the Supabase session when the same project is saved again', async () => {
  openCloudTab();
  await save();
  expect(localStorage.getItem(SESSION)).toBe('{}');
});

it('does not take the Supabase session to another project', async () => {
  openCloudTab();
  fireEvent.change(screen.getByDisplayValue('https://one.invalid'), { target: { value: 'https://two.invalid' } });
  await save();
  expect(localStorage.getItem(SESSION)).toBeNull();
});

it('does not take a session that outlived its project to a new one', async () => {
  localStorage.removeItem('ownnotes_supabase_url');
  render(settings());
  fireEvent.click(screen.getAllByRole('button').find((b) => /Supabase/.test(b.textContent ?? ''))!);
  const [url, key] = screen.getAllByRole('textbox').concat([...document.querySelectorAll<HTMLElement>('input[type="password"]')]);
  fireEvent.change(url, { target: { value: 'https://two.invalid' } });
  fireEvent.change(key, { target: { value: 'anon' } });
  await save();
  expect(localStorage.getItem(SESSION)).toBeNull();
});

it('forgets the Supabase session when the project is disconnected', () => {
  openCloudTab();
  fireEvent.click(screen.getAllByRole('button').find((b) => /Disconnect/.test(b.textContent ?? ''))!);
  expect(localStorage.getItem(SESSION)).toBeNull();
});
