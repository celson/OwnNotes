import React, { useState, useEffect, useRef, useCallback } from 'react';
import { vaultKeyManager } from './services/vaultKeyManager.js';
import { storageAdapter } from './services/storage/indexedDbAdapter.js';
import { encryptNote, decryptNote, wipe, generateUUID } from './crypto/index.js';
import type { NoteItem } from './crypto/types.js';
import { supabaseSync, isSupabaseConfigured, type SyncStatus } from './services/supabase/index.js';
import { eraseLocalVault, onVaultErasedElsewhere } from './services/eraseVault.js';

import { SecurityHeader } from './components/SecurityHeader.js';
import { Sidebar, type FilterType } from './components/Sidebar.js';
import { Editor } from './components/Editor.js';
import { UnlockModal } from './components/UnlockModal.js';
import { OnboardingModal } from './components/OnboardingModal.js';
import { SettingsModal } from './components/SettingsModal.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';

export const App: React.FC = () => {
  const [isUnlocked, setIsUnlocked] = useState(() => vaultKeyManager.isUnlocked());
  const [, setHasExistingVault] = useState<boolean | null>(null);
  const [showCreateModal, setShowCreateModal] = useState(false);

  // Decrypted note items held in volatile React state
  const [notes, setNotes] = useState<NoteItem[]>([]);
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(null);

  // Updated synchronously, so several edits before a re-render build on each other
  const notesRef = useRef<NoteItem[]>([]);
  const commitNotes = useCallback((update: (prev: NoteItem[]) => NoteItem[]) => {
    notesRef.current = update(notesRef.current);
    setNotes(notesRef.current);
  }, []);

  // Filters & Search
  const [searchQuery, setSearchQuery] = useState('');
  const [activeFilter, setActiveFilter] = useState<FilterType>('all');
  const [selectedTag, setSelectedTag] = useState<string | null>(null);

  // UI & Sync state
  const [isSaving, setIsSaving] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [autoLockMinutes, setAutoLockMinutes] = useState(() => vaultKeyManager.getAutoLockMinutes());
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>(() => supabaseSync.getStatus());
  const [cloudConfigured, setCloudConfigured] = useState(() => isSupabaseConfigured());

  // Debounced saves, one per note
  const pendingSavesRef = useRef(new Map<string, { timer: ReturnType<typeof setTimeout>; note: NoteItem }>());
  // Storage writes and cloud pushes still running, mapped to their note id
  const writesRef = useRef(new Map<Promise<void>, string>());
  const pushesRef = useRef(new Map<Promise<void>, string>());
  // Latest local change per note, so a reload based on an older read can't undo it (null = erased)
  const localChangesRef = useRef(
    new Map<string, { seq: number; note: NoteItem | null; deleting?: boolean }>()
  );
  const changeSeqRef = useRef(0);
  const isPurgingRef = useRef(false);
  const isPurgingCloudRef = useRef(false);

  const recordChange = (id: string, note: NoteItem | null, deleting = false) => {
    localChangesRef.current.set(id, { seq: ++changeSeqRef.current, note, deleting });
  };

  const track = (running: Map<Promise<void>, string>, id: string, task: Promise<void>) => {
    running.set(task, id);
    return task.finally(() => running.delete(task));
  };

  const runningFor = (running: Map<Promise<void>, string>, id?: string) =>
    [...running].filter(([, noteId]) => id === undefined || noteId === id).map(([task]) => task);

  const getEditableNote = (id: string) => {
    if (isPurgingRef.current || localChangesRef.current.get(id)?.deleting) return undefined;
    return notesRef.current.find((n) => n.id === id);
  };

  const cancelPendingSave = (id: string) => {
    const pending = pendingSavesRef.current.get(id);
    if (!pending) return undefined;
    clearTimeout(pending.timer);
    pendingSavesRef.current.delete(id);
    return pending.note;
  };

  const discardPendingSaves = () => {
    for (const id of [...pendingSavesRef.current.keys()]) cancelPendingSave(id);
  };

  // Persist a note encrypted. Encryption and the storage write both start before this returns.
  const persistNoteEncrypted = (noteToSave: NoteItem, isUnloading = false): Promise<void> => {
    if (!vaultKeyManager.isUnlocked() || isPurgingRef.current) return Promise.resolve();

    const { id } = noteToSave;
    const logError = (err: unknown) => console.error('Error encrypting and saving note:', err);

    let record: ReturnType<typeof encryptNote>;
    try {
      const key = vaultKeyManager.getKeyCopy();
      record = encryptNote(noteToSave, key);
      wipe(key);
    } catch (err) {
      logError(err);
      return Promise.resolve();
    }

    recordChange(id, noteToSave);
    setIsSaving(true);

    const saving = isUnloading
      ? storageAdapter.saveBeforeUnload(record)
      : storageAdapter.saveEncrypted(record);
    const write = saving
      .then(() => {
        // A read issued before this point may still hold the previous version
        if (localChangesRef.current.get(id)?.note === noteToSave) recordChange(id, noteToSave);

        // Cloud Sync push (skipped during a cloud purge so it can't re-create the row)
        if (isSupabaseConfigured() && !isPurgingCloudRef.current) {
          track(pushesRef.current, id, Promise.resolve(supabaseSync.pushRecord(record, false)));
        }
      })
      .catch(logError);

    return track(writesRef.current, id, write).then(() => {
      if (writesRef.current.size === 0) setIsSaving(false);
    });
  };

  const scheduleSave = (note: NoteItem) => {
    cancelPendingSave(note.id);
    recordChange(note.id, note);
    const timer = setTimeout(() => {
      pendingSavesRef.current.delete(note.id);
      persistNoteEncrypted(note);
    }, 350);
    pendingSavesRef.current.set(note.id, { timer, note });
  };

  const flushPendingSaves = () => {
    for (const id of [...pendingSavesRef.current.keys()]) {
      const note = cancelPendingSave(id);
      // lock() also runs on beforeunload/pagehide, and the two cases can't be told apart here
      if (note) persistNoteEncrypted(note, true);
    }
  };

  // Check if vault exists on mount
  useEffect(() => {
    storageAdapter.hasExistingVault().then((exists) => {
      setHasExistingVault(exists);
      if (!exists) {
        setShowCreateModal(true);
      }
    });

    const unregBeforeLock = vaultKeyManager.onBeforeLock(flushPendingSaves);

    const unregLock = vaultKeyManager.onLock(() => {
      discardPendingSaves();
      setIsUnlocked(false);
      // Settings would stay on top of the unlock screen, with whatever was typed there
      setIsSettingsOpen(false);
      // Evict decrypted plaintext from React state immediately
      localChangesRef.current.clear();
      commitNotes(() => []);
      setSelectedNoteId(null);
      // Search terms and tags are vault content too, and would hide the notes of another vault
      setSearchQuery('');
      setSelectedTag(null);
      setActiveFilter('all');
      // The sync proof is gone now; force re-claim on next unlock/sync.
      supabaseSync.resetClaim();
    });

    const unregUnlock = vaultKeyManager.onUnlock(() => {
      setIsUnlocked(true);
      setShowCreateModal(false);
    });

    const unregErased = onVaultErasedElsewhere(() => {
      discardPendingSaves();
      vaultKeyManager.lock();
    });

    const unregSync = supabaseSync.onStatusChange((status) => {
      setSyncStatus(status);
    });

    return () => {
      unregBeforeLock();
      unregLock();
      unregUnlock();
      unregErased();
      unregSync();
    };
    // Subscribe once: the save helpers only touch refs and state setters, so first-render copies stay valid
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load and decrypt notes when vault is unlocked
  const loadDecryptedNotes = useCallback(async () => {
    if (!vaultKeyManager.isUnlocked()) return;

    try {
      // e.g. a flush started by lock() right before a quick unlock
      await Promise.all(runningFor(writesRef.current));
      await storageAdapter.recoverStagedRecords();
      const readSeq = changeSeqRef.current;
      const records = await storageAdapter.getAllEncrypted();
      const key = vaultKeyManager.getKeyCopy();

      const decryptedList: NoteItem[] = [];
      for (const rec of records) {
        try {
          const item = decryptNote(rec, key);
          decryptedList.push(item);
        } catch (decErr) {
          console.error(`Failed to decrypt note ${rec.id}:`, decErr);
        }
      }

      wipe(key);

      // If this is a brand-new vault with 0 notes, seed a welcome note!
      if (decryptedList.length === 0 && records.length === 0) {
        const welcomeNote: NoteItem = {
          id: generateUUID(),
          title: 'Welcome to OwnNotes 🔐',
          body: `# Welcome to OwnNotes!

OwnNotes is your private, zero-knowledge encrypted vault.

### 🛡️ Why your notes are secure:
- **Zero-Persistence Keys**: Your encryption key is NEVER written to local storage, cookies, or files.
- **XChaCha20-Poly1305**: Encrypted at rest and in transit with 24-byte random nonces.
- **RAM-only Lifecycle**: Keys reside solely in memory and are overwritten with zeroes upon locking.
- **Full Privacy**: Titles, bodies, and tags are encrypted inside the ciphertext payload.
- **Supabase Cloud Sync**: Encrypted records sync across devices. Supabase sees only ciphertext!

Enjoy private note taking!
`,
          tags: ['welcome', 'privacy'],
          category: 'Getting Started',
          isFavorite: true,
          isPinned: true,
          isTrashed: false,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };

        const encKey = vaultKeyManager.getKeyCopy();
        const encRec = encryptNote(welcomeNote, encKey);
        wipe(encKey);
        await storageAdapter.saveEncrypted(encRec);

        if (isSupabaseConfigured()) {
          supabaseSync.pushRecord(encRec);
        }

        decryptedList.push(welcomeNote);
      }

      // Sort notes: pinned first, then updatedAt desc
      decryptedList.sort((a, b) => (b.isPinned ? 1 : 0) - (a.isPinned ? 1 : 0) || b.updatedAt - a.updatedAt);

      // Storage decides which notes exist (never resurrect deleted ones); newer local edits win
      const writing = new Set(writesRef.current.values());
      const merged = decryptedList.flatMap((stored) => {
        const local = localChangesRef.current.get(stored.id);
        if (!local) return [stored];
        const changedSinceRead = local.seq > readSeq;
        if (!local.note) return local.deleting || changedSinceRead ? [] : [stored];
        if (pendingSavesRef.current.has(stored.id) || writing.has(stored.id)) return [local.note];
        return [changedSinceRead && local.note.updatedAt >= stored.updatedAt ? local.note : stored];
      });

      commitNotes(() => merged);

      setSelectedNoteId((prevId) => {
        // If the current note still exists in storage, preserve selection
        if (prevId && merged.some((n) => n.id === prevId)) {
          return prevId;
        }
        // If the selected note was deleted remotely, select the first visible non-trashed note, or first note, or null
        const firstVisible = merged.find((n) => !n.isTrashed);
        return firstVisible ? firstVisible.id : (merged.length > 0 ? merged[0].id : null);
      });
    } catch (err) {
      console.error('Error loading encrypted notes:', err);
    }
  }, [commitNotes]);

  // Initial load and cloud sync trigger on unlock
  useEffect(() => {
    if (isUnlocked) {
      loadDecryptedNotes().then(() => {
        if (isSupabaseConfigured()) {
          supabaseSync.syncAll(loadDecryptedNotes);
        }
      });

      // Subscribe to real-time sync across devices
      const unsubscribeRealtime = supabaseSync.subscribeRealtime(() => {
        loadDecryptedNotes();
      });

      return () => {
        unsubscribeRealtime();
      };
    }
  }, [isUnlocked, loadDecryptedNotes]);

  // Create new note
  const handleNewNote = async () => {
    // Reset filters and search so user immediately sees their new note
    setActiveFilter('all');
    setSelectedTag(null);
    setSearchQuery('');

    const newNote: NoteItem = {
      id: generateUUID(),
      title: '',
      body: '',
      tags: [],
      category: '',
      isFavorite: false,
      isPinned: false,
      isTrashed: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    commitNotes((prev) => [newNote, ...prev]);
    setSelectedNoteId(newNote.id);
    await persistNoteEncrypted(newNote);
  };

  // Update selected note
  const handleUpdateNote = (updatedFields: Partial<NoteItem>) => {
    if (!selectedNoteId) return;

    const current = getEditableNote(selectedNoteId);
    if (!current) return;

    const updated = { ...current, ...updatedFields, updatedAt: Date.now() };
    commitNotes((prev) => prev.map((n) => (n.id === updated.id ? updated : n)));
    scheduleSave(updated);
  };

  const firstActiveNoteId = (excludedId: string) =>
    notesRef.current.find((n) => n.id !== excludedId && !n.isTrashed)?.id ?? null;

  const erasePermanently = async (id: string) => {
    const draft = cancelPendingSave(id);
    recordChange(id, null, true);

    let deletedAt: number;
    try {
      // A save already running must land before the delete, not after it
      await Promise.all(runningFor(writesRef.current, id));
      deletedAt = await storageAdapter.deleteWithTombstone(id);
    } catch (err) {
      localChangesRef.current.delete(id);
      if (draft) persistNoteEncrypted(draft);
      throw err;
    }
    recordChange(id, null);

    if (isSupabaseConfigured()) {
      const pushDeletion = () =>
        supabaseSync.pushRecord(
          { id, nonce: '', ciphertext: '', createdAt: 0, updatedAt: deletedAt },
          true
        );
      // An older upsert still on the wire must not arrive after the deletion
      const earlier = runningFor(pushesRef.current, id);
      if (earlier.length > 0) {
        Promise.allSettled(earlier).then(pushDeletion);
      } else {
        pushDeletion();
      }
    }

    commitNotes((prev) => prev.filter((n) => n.id !== id));
    setSelectedNoteId((prevId) => (prevId === id ? firstActiveNoteId(id) : prevId));
  };

  // Delete or move to trash
  const handleDeleteNote = async (id: string, permanent = false) => {
    if (permanent) {
      await erasePermanently(id);
      return;
    }

    const noteToTrash = getEditableNote(id);
    if (!noteToTrash) return;

    // noteToTrash already carries the unsaved draft, so its pending save is redundant
    cancelPendingSave(id);
    const updated = { ...noteToTrash, isTrashed: true, updatedAt: Date.now() };
    commitNotes((prev) => prev.map((n) => (n.id === id ? updated : n)));
    await persistNoteEncrypted(updated);
    if (activeFilter !== 'trash') {
      setSelectedNoteId(firstActiveNoteId(id));
    }
  };

  // Navigate to a note from a mention or link, adjusting filters to ensure visibility
  const handleSelectNoteFromMention = useCallback((targetId: string) => {
    const target = notes.find((n) => n.id === targetId);
    if (!target) return;

    if (target.isTrashed) {
      setActiveFilter('trash');
    } else {
      if (activeFilter !== 'all') {
        setActiveFilter('all');
      }
      if (selectedTag && !target.tags.includes(selectedTag)) {
        setSelectedTag(null);
      }
    }

    setSelectedNoteId(targetId);
    setIsMobileSidebarOpen(false);
  }, [notes, activeFilter, selectedTag]);

  const handleLockVault = () => {
    vaultKeyManager.lock();
  };

  const handlePurgeVault = async (purgeCloud = false) => {
    if (purgeCloud && isSupabaseConfigured()) {
      isPurgingCloudRef.current = true;
      try {
        await Promise.all(runningFor(pushesRef.current));
        const result = await supabaseSync.purgeRemoteVault();
        if (!result.success) {
          alert(
            `Could not delete your notes from Supabase (${result.message || 'unknown error'}). ` +
              'Local data was NOT reset, so nothing is lost — fix the connection and try again.'
          );
          return;
        }
      } catch (err) {
        console.error('Failed to purge remote vault notes:', err);
        const msg = err instanceof Error ? err.message : String(err);
        alert(
          `Could not delete your notes from Supabase (${msg}). ` +
            'Local data was NOT reset, so nothing is lost — fix the connection and try again.'
        );
        return;
      } finally {
        isPurgingCloudRef.current = false;
      }
    }

    // The purge is now certain: nothing may be written back, including by the flush on lock()
    isPurgingRef.current = true;
    try {
      discardPendingSaves();
      await Promise.all(runningFor(writesRef.current));
      await eraseLocalVault();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      alert(
        `Your notes could not be completely erased from this device (${msg}). ` +
          'Reload the app and use "Clear Local Data" on the unlock screen to try again.'
      );
      return;
    } finally {
      isPurgingRef.current = false;
    }
    setHasExistingVault(false);
    setShowCreateModal(true);
    setIsSettingsOpen(false);
  };

  const handleChangeAutoLockMinutes = (mins: number) => {
    vaultKeyManager.setAutoLockMinutes(mins);
    setAutoLockMinutes(mins);
  };

  const handleManualSync = async () => {
    if (isSupabaseConfigured()) {
      await supabaseSync.syncAll(loadDecryptedNotes);
      await loadDecryptedNotes();
    }
  };

  const selectedNote = notes.find((n) => n.id === selectedNoteId) || null;

  return (
    <div className="h-full flex flex-col bg-ctp-base text-ctp-text antialiased overflow-hidden font-sans">
      {/* Top Security Header */}
      <SecurityHeader
        onLock={handleLockVault}
        onOpenSettings={() => setIsSettingsOpen(true)}
        autoLockMinutes={autoLockMinutes}
        syncStatus={syncStatus}
        onManualSync={handleManualSync}
        isCloudConfigured={cloudConfigured}
      />

      {/* Main Workspace */}
      <div className="flex-1 flex overflow-hidden relative">
        <Sidebar
          notes={notes}
          selectedNoteId={selectedNoteId}
          onSelectNote={setSelectedNoteId}
          onNewNote={handleNewNote}
          searchQuery={searchQuery}
          onSearchChange={setSearchQuery}
          activeFilter={activeFilter}
          onFilterChange={setActiveFilter}
          selectedTag={selectedTag}
          onSelectTag={setSelectedTag}
          isOpenMobile={isMobileSidebarOpen}
          onCloseMobile={() => setIsMobileSidebarOpen(false)}
        />

        <ErrorBoundary>
          {/* Remounted on lock, which drops its search text and the undo history */}
          <Editor
            key={isUnlocked ? 'unlocked' : 'locked'}
            note={selectedNote}
            notes={notes}
            onSelectNote={handleSelectNoteFromMention}
            onUpdateNote={handleUpdateNote}
            onDeleteNote={handleDeleteNote}
            onNewNote={handleNewNote}
            onToggleMobileSidebar={() => setIsMobileSidebarOpen(!isMobileSidebarOpen)}
            isSaving={isSaving}
            syncStatus={syncStatus}
            isCloudConfigured={cloudConfigured}
          />
        </ErrorBoundary>
      </div>

      {/* Unlock Dialog (if locked and not creating) */}
      {!isUnlocked && !showCreateModal && (
        <UnlockModal
          onUnlocked={() => {
            setIsUnlocked(true);
            setHasExistingVault(true);
          }}
          onSwitchToCreate={() => setShowCreateModal(true)}
        />
      )}

      {/* Onboarding Dialog (for new vaults) */}
      {!isUnlocked && showCreateModal && (
        <OnboardingModal
          onVaultCreated={() => {
            setIsUnlocked(true);
            setHasExistingVault(true);
            setShowCreateModal(false);
          }}
          onSwitchToUnlock={() => setShowCreateModal(false)}
        />
      )}

      {/* Settings Modal */}
      <SettingsModal
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        autoLockMinutes={autoLockMinutes}
        onChangeAutoLockMinutes={handleChangeAutoLockMinutes}
        onLockVault={handleLockVault}
        onPurgeVault={handlePurgeVault}
        onReloadNotes={loadDecryptedNotes}
        onSyncStatusChange={() => setCloudConfigured(isSupabaseConfigured())}
      />
    </div>
  );
};
