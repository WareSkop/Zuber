import {
  api,
  rawApi,
  registerOfflineSyncDelegate,
  ApiConflictError,
  ApiHttpError,
  getActiveProfile,
  getBaseUrl,
  getStoredProfiles,
  saveStoredProfiles,
} from '../api';
import { LocalDb, type OutboxMutation, type CachedAttachment, generateMutationId } from './localDb';
import {
  processIncomingShares,
  getIncomingShares,
  clearAllIncomingShares,
  isProcessingShares,
  type ProcessShareOptions,
} from './shareTargetService';
import { clientLogger } from '../utils/logger';
import { isZencPath, type FolderLockMetadata } from '../crypto/folderCrypto';
import { unlockedFoldersStore } from '../crypto/unlockedFoldersStore';
import type {
  BacklinkItem,
  FileTreeNode,
  FrontmatterProperty,
  GraphData,
  NoteData,
  SyncManifestEntry,
  VaultProfile,
} from '../../shared/types';
import {
  extractHeadings,
  extractLinksAndEmbeds,
  extractTags,
  extractCanvasLinksAndTags,
  parseMarkdownWithFrontmatter,
  serializeMarkdownWithFrontmatter,
  isNoteSendTarget,
  isNoteTemplate,
} from '../../shared/markdownUtils';

export type SyncState = 'online' | 'offline' | 'syncing' | 'synced' | 'conflict';

export interface ConflictItem {
  id: string;
  path: string;
  localBody: string;
  localProperties: FrontmatterProperty[];
  localTimestamp: number;
  serverNote: NoteData;
}

export type ConflictResolution = 'keep_local' | 'keep_server' | 'keep_both';

export interface SaveNotePayload {
  path: string;
  rawContent?: string;
  body?: string;
  properties?: FrontmatterProperty[];
  baseMtime?: number;
  expectedHash?: string;
  forceOverwrite?: boolean;
  explicitClear?: boolean;
}

/**
 * Exponential backoff with ±20% jitter: 2s -> 4s -> 8s -> 16s -> 30s (cap).
 */
export function computeExponentialBackoffMs(
  attempt: number,
  randomFn: () => number = Math.random
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  const baseMs = Math.min(30000, 2000 * Math.pow(2, safeAttempt));
  const jitterFactor = 0.8 + randomFn() * 0.4; // [0.8, 1.2] (±20%)
  return Math.round(baseMs * jitterFactor);
}

export function isFastForwardCompatible(
  localBody: string,
  serverBody: string
): { compatible: boolean; winner: 'local' | 'server' } {
  const normLocal = (localBody || '').replace(/\r\n/g, '\n').trim();
  const normServer = (serverBody || '').replace(/\r\n/g, '\n').trim();

  if (normLocal === normServer) {
    return { compatible: true, winner: 'local' };
  }

  // Local is ahead: local contains everything server has as a prefix or suffix
  if (normLocal.startsWith(normServer) || normLocal.endsWith(normServer)) {
    return { compatible: true, winner: 'local' };
  }

  // Server is ahead: server contains everything local has as a prefix or suffix
  if (normServer.startsWith(normLocal) || normServer.endsWith(normLocal)) {
    return { compatible: true, winner: 'server' };
  }

  return { compatible: false, winner: 'local' };
}

class SyncEngine {
  private localDb: LocalDb;
  private currentProfile: VaultProfile;
  private syncState: SyncState = 'offline';
  private listeners = new Set<(state: SyncState) => void>();
  private conflictListeners = new Set<(conflicts: ConflictItem[]) => void>();
  private activeConflicts: ConflictItem[] = [];
  private isSyncing = false;
  private syncedAttachmentFolders: string[] = ['attachments'];
  private blobUrls = new Map<string, string>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempt = 0;
  private inFlightSaveByPath = new Map<string, Promise<NoteData>>();
  private pendingSaveByPath = new Map<
    string,
    {
      payload: SaveNotePayload;
      resolvers: Array<{ resolve: (note: NoteData) => void; reject: (err: unknown) => void }>;
    }
  >();
  private lastServerMtimeByPath = new Map<string, number>();
  private lastSavedHashByPath = new Map<string, string>();
  private handleWindowOnline = () => {
    this.resetRetryBackoff();
    this.checkConnectionAndSync().catch(() => {});
  };
  private handleWindowOffline = () => {
    this.setSyncState('offline');
  };

  public getLastServerMtime(path: string): number | undefined {
    return this.lastServerMtimeByPath.get(path);
  }

  public getLastSavedHash(path: string): string | undefined {
    return this.lastSavedHashByPath.get(path);
  }

  public getRetryAttempt(): number {
    return this.retryAttempt;
  }

  public resetRetryBackoff(): void {
    this.retryAttempt = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  public recordServerRevision(note: Pick<NoteData, 'path' | 'updatedAt' | 'contentHash'>): void {
    if (typeof note.updatedAt === 'number' && note.updatedAt > 0) {
      this.lastServerMtimeByPath.set(note.path, note.updatedAt);
    }
    if (typeof note.contentHash === 'string' && note.contentHash.length > 0) {
      this.lastSavedHashByPath.set(note.path, note.contentHash);
    }
  }

  public isOwnEcho(path: string, serverHash?: string | null): boolean {
    if (!serverHash) return false;
    const savedHash = this.lastSavedHashByPath.get(path);
    return Boolean(savedHash && savedHash === serverHash);
  }

  private scheduleReconnectProbe(): void {
    if (typeof window === 'undefined') return;
    if (this.reconnectTimer) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;

    const delayMs = computeExponentialBackoffMs(this.retryAttempt);
    this.retryAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (
        typeof navigator !== 'undefined' &&
        navigator.onLine &&
        this.syncState === 'offline' &&
        !this.isSyncing
      ) {
        this.checkConnectionAndSync().catch(() => {});
      }
    }, delayMs);
  }

  constructor() {
    this.currentProfile = getActiveProfile();
    this.localDb = new LocalDb(this.currentProfile.id);
    registerOfflineSyncDelegate(this);
    unlockedFoldersStore.registerPurgeHandler((folder) =>
      this.localDb.purgeFolderNotes(folder)
    );
    this.init();
  }

  private async init() {
    if (typeof window === 'undefined') return;

    // Load user's chosen offline attachment folders from local DB
    try {
      const savedFolders = await this.localDb.getMeta<string[]>('syncedAttachmentFolders');
      if (savedFolders && Array.isArray(savedFolders)) {
        this.syncedAttachmentFolders = savedFolders;
      }
    } catch {}

    // Monitor browser online/offline events (using stable handler references)
    window.addEventListener('online', this.handleWindowOnline);
    window.addEventListener('offline', this.handleWindowOffline);

    // Initial check
    this.checkConnectionAndSync();
  }

  private revokeAllBlobUrls() {
    for (const url of this.blobUrls.values()) {
      try {
        URL.revokeObjectURL(url);
      } catch {}
    }
    this.blobUrls.clear();
  }

  public switchProfile(profileId: string) {
    this.revokeAllBlobUrls();
    this.currentProfile = getActiveProfile();
    this.localDb = new LocalDb(profileId);
    this.activeConflicts = [];
    this.notifyConflictListeners();
    this.checkConnectionAndSync();
  }

  public subscribe(cb: (state: SyncState) => void): () => void {
    this.listeners.add(cb);
    cb(this.syncState);
    return () => this.listeners.delete(cb);
  }

  public subscribeConflicts(cb: (conflicts: ConflictItem[]) => void): () => void {
    this.conflictListeners.add(cb);
    cb(this.activeConflicts);
    return () => this.conflictListeners.delete(cb);
  }

  public getSyncState(): SyncState {
    return this.syncState;
  }

  public getLocalDb(): LocalDb {
    return this.localDb;
  }

  public async hasLocalData(): Promise<boolean> {
    try {
      const notes = await this.localDb.getAllNotes();
      if (notes.length > 0) return true;
      const cachedTree = await this.localDb.getMeta<FileTreeNode[]>('tree');
      return Boolean(cachedTree && cachedTree.length > 0);
    } catch {
      return false;
    }
  }

  public getActiveConflicts(): ConflictItem[] {
    return [...this.activeConflicts];
  }

  private setSyncState(newState: SyncState) {
    this.syncState = newState;
    for (const cb of this.listeners) {
      cb(newState);
    }
  }

  private notifyConflictListeners() {
    for (const cb of this.conflictListeners) {
      cb([...this.activeConflicts]);
    }
  }

  private isContentIdentical(
    localBody: string,
    localProps: FrontmatterProperty[] = [],
    serverNote: NoteData
  ): boolean {
    const isCanvas = serverNote.path.endsWith('.canvas');
    const isBase = serverNote.path.endsWith('.base');
    if (isCanvas || isBase) {
      const incomingRaw = (localBody || '').replace(/\r\n/g, '\n').trim();
      const existingRaw = (serverNote.rawContent || serverNote.body || '').replace(/\r\n/g, '\n').trim();
      if (incomingRaw === existingRaw) return true;
      if (isCanvas) {
        try {
          const parsedIncoming = JSON.parse(incomingRaw);
          const parsedExisting = JSON.parse(existingRaw);
          return JSON.stringify(parsedIncoming) === JSON.stringify(parsedExisting);
        } catch {
          return incomingRaw === existingRaw;
        }
      }
      return false;
    }

    const normLocal = (localBody || '').replace(/\r\n/g, '\n').trim();
    const normServer = (serverNote.body || '').replace(/\r\n/g, '\n').trim();
    if (normLocal !== normServer) {
      return false;
    }

    // Body is identical! Now check frontmatter properties
    const serializedLocal = serializeMarkdownWithFrontmatter(localProps, '').replace(/\r\n/g, '\n').trim();
    const serializedServer = serializeMarkdownWithFrontmatter(serverNote.properties || [], '').replace(/\r\n/g, '\n').trim();
    if (serializedLocal !== serializedServer) {
      return JSON.stringify(localProps) === JSON.stringify(serverNote.properties || []);
    }

    return true;
  }

  private addOrUpdateConflict(item: ConflictItem): void {
    const normLocal = (item.localBody || '').replace(/\r\n/g, '\n').trim();
    const normServer = (item.serverNote.body || '').replace(/\r\n/g, '\n').trim();
    if (normLocal === normServer) {
      clientLogger.info('sync', `[addOrUpdateConflict] Identical body on "${item.path}", silently adopting server mtime.`);
      this.recordServerRevision(item.serverNote);
      this.localDb.putNote(item.serverNote).catch(() => {});
      this.localDb.removeOutboxMutation(item.id).catch(() => {});
      return;
    }

    const ff = isFastForwardCompatible(item.localBody, item.serverNote.body);
    if (ff.compatible) {
      clientLogger.info('sync', `[addOrUpdateConflict] Fast-forward compatible on "${item.path}", auto-resolving (${ff.winner}).`);
      if (ff.winner === 'local') {
        rawApi
          .saveNote({
            path: item.path,
            body: item.localBody,
            properties: item.localProperties,
            baseMtime: item.serverNote.updatedAt,
            expectedHash: item.serverNote.contentHash,
            forceOverwrite: true,
          })
          .then((saved) => {
            this.recordServerRevision(saved);
            return this.localDb.putNote(saved);
          })
          .catch(() => {});
        this.localDb.removeOutboxMutation(item.id).catch(() => {});
      } else {
        this.recordServerRevision(item.serverNote);
        this.localDb.putNote(item.serverNote).catch(() => {});
        this.localDb.removeOutboxMutation(item.id).catch(() => {});
      }
      return;
    }

    // Strictly deduplicate conflicts by path so a file never stacks multiple entries
    const existingIndex = this.activeConflicts.findIndex((c) => c.path === item.path);
    if (existingIndex >= 0) {
      this.activeConflicts[existingIndex] = item;
    } else {
      this.activeConflicts.push(item);
    }
    this.setSyncState('conflict');
    this.notifyConflictListeners();
  }

  public async getSyncedFolders(): Promise<string[]> {
    return [...this.syncedAttachmentFolders];
  }

  public async setSyncedFolders(folders: string[]): Promise<void> {
    this.syncedAttachmentFolders = folders;
    await this.localDb.setMeta('syncedAttachmentFolders', folders);
  }

  /**
   * Immediately marks the engine as online after a successful server authentication/login
   * and triggers a background delta sync (including flushing any offline outbox items).
   */
  public notifyAuthenticatedOnline(): void {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.setSyncState('offline');
      return;
    }
    if (this.syncState === 'offline') {
      this.setSyncState('online');
    }
    this.syncNow().catch((err) => {
      console.warn('[Knowmesh Sync] Post-auth sync error:', err);
    });
  }

  public async checkConnectionAndSync(): Promise<boolean> {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.setSyncState('offline');
      return false;
    }

    try {
      const status = await api.checkAuthStatus(4500);
      if (status.authenticated || status.authRequired === false) {
        this.resetRetryBackoff();
        if (this.syncState === 'offline') {
          this.setSyncState('online');
        }
        // Trigger background sync
        this.syncNow().catch((err) => {
          console.warn('[Knowmesh Sync] Sync error:', err);
        });
        return true;
      }
    } catch {
      this.setSyncState('offline');
      this.scheduleReconnectProbe();
      return false;
    }
    return false;
  }

  /**
   * Unified per-mutation server flush for `save_note` outbox items.
   * Used by both `saveNote()` (online immediate flush) and `flushOutbox()` (offline replay)
   * so there are never two competing write paths.
   */
  private async flushSaveMutation(
    m: OutboxMutation,
    fallbackNote?: NoteData
  ): Promise<{ saved?: NoteData; networkFailed?: boolean; conflicted?: boolean }> {
    const latestLocalNote = await this.localDb.getNote(m.path);
    const bodyToSend = latestLocalNote ? latestLocalNote.body : (m.body ?? '');
    const propsToSend = latestLocalNote ? latestLocalNote.properties : (m.properties ?? []);
    const rawToSend = m.rawContent ?? latestLocalNote?.rawContent;

    // Legacy baseMtime=0 outbox hygiene: recover known serverHash/mtime from cache when missing
    const effectiveExpectedHash =
      m.expectedHash ||
      this.lastSavedHashByPath.get(m.path) ||
      latestLocalNote?.contentHash ||
      undefined;
    const effectiveBaseMtime =
      m.baseMtime && m.baseMtime > 0
        ? m.baseMtime
        : (this.lastServerMtimeByPath.get(m.path) ??
          (latestLocalNote?.updatedAt && latestLocalNote.updatedAt > 0 ? latestLocalNote.updatedAt : 0));

    try {
      const saved = await rawApi.saveNote({
        path: m.path,
        body: bodyToSend,
        properties: propsToSend,
        rawContent: rawToSend,
        baseMtime: effectiveBaseMtime,
        expectedHash: effectiveExpectedHash,
        forceOverwrite: Boolean(m.forceOverwrite),
        explicitClear: m.explicitClear,
      });

      this.resetRetryBackoff();
      this.recordServerRevision(saved);

      // Delete the outbox entry ONLY if no newer edit arrived while this request was in flight
      const removed = await this.localDb.removeOutboxMutationIfRevision(m.id, m.revision);
      if (removed) {
        await this.localDb.putNote(saved);
      }
      return { saved };
    } catch (err: any) {
      if (err instanceof ApiConflictError) {
        const localBody = latestLocalNote?.body ?? m.body ?? '';
        const localProps = latestLocalNote?.properties ?? m.properties ?? [];

        // 1. Content equality check (including trimmed body equality)
        const trimmedLocal = localBody.replace(/\r\n/g, '\n').trim();
        const trimmedServer = (err.serverNote.body || '').replace(/\r\n/g, '\n').trim();
        if (trimmedLocal === trimmedServer || this.isContentIdentical(localBody, localProps, err.serverNote)) {
          clientLogger.info('sync', `[Sync Write] Content of "${m.path}" is identical to server version. Silently updating local cache and dropping mutation.`);
          this.recordServerRevision(err.serverNote);
          await this.localDb.putNote(err.serverNote);
          await this.localDb.removeOutboxMutationIfRevision(m.id, m.revision);
          return { saved: err.serverNote };
        }

        // 2. Empty local version protection (avoid wiping server note)
        if (trimmedLocal === '' && trimmedServer.length > 0 && !m.explicitClear) {
          clientLogger.warn('sync', `[Sync Write] Empty local version detected for "${m.path}" while server has content. Suppressing conflict and adopting server version.`);
          this.recordServerRevision(err.serverNote);
          await this.localDb.putNote(err.serverNote);
          await this.localDb.removeOutboxMutationIfRevision(m.id, m.revision);
          return { saved: err.serverNote };
        }

        // 3. Fast-forward auto-resolution
        const ff = isFastForwardCompatible(localBody, err.serverNote.body);
        if (ff.compatible) {
          if (ff.winner === 'local') {
            clientLogger.info('sync', `[Sync Write] Fast-forward compatible on "${m.path}" (local is ahead). Overwriting server.`);
            const saved = await rawApi.saveNote({
              path: m.path,
              body: localBody,
              properties: localProps,
              rawContent: rawToSend,
              baseMtime: err.serverNote.updatedAt,
              expectedHash: err.serverNote.contentHash,
              forceOverwrite: true,
            });
            this.resetRetryBackoff();
            this.recordServerRevision(saved);
            const removed = await this.localDb.removeOutboxMutationIfRevision(m.id, m.revision);
            if (removed) {
              await this.localDb.putNote(saved);
            }
            return { saved };
          } else {
            clientLogger.info('sync', `[Sync Write] Fast-forward compatible on "${m.path}" (server is ahead). Adopting server version.`);
            this.recordServerRevision(err.serverNote);
            await this.localDb.putNote(err.serverNote);
            await this.localDb.removeOutboxMutationIfRevision(m.id, m.revision);
            return { saved: err.serverNote };
          }
        }

        // 4. Genuine conflict: pause outbox entry immediately so it never replays in a loop
        await this.localDb.markOutboxMutationStatus(m.id, 'conflict');
        clientLogger.warn('sync', `[Sync Write] Conflict on "${m.path}": paused outbox mutation and queuing in ConflictModal.`);
        this.addOrUpdateConflict({
          id: m.id,
          path: m.path,
          localBody,
          localProperties: localProps,
          localTimestamp: m.timestamp,
          serverNote: err.serverNote,
        });
        if (fallbackNote) {
          throw err;
        }
        return { conflicted: true };
      }

      if (err instanceof ApiHttpError && err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 408) {
        console.warn(`[Knowmesh Sync] Dropping non-retryable mutation ${m.id} (HTTP ${err.status}):`, err);
        await this.localDb.removeOutboxMutation(m.id);
        return { saved: fallbackNote };
      }

      console.warn(`[Knowmesh Sync] Server unreachable during save for "${m.path}", keeping pending in outbox:`, err);
      this.setSyncState('offline');
      this.scheduleReconnectProbe();
      return { saved: fallbackNote, networkFailed: true };
    }
  }

  // --- Outbox Processing & Reconnect ---
  public async flushOutbox(): Promise<void> {
    const mutations = await this.localDb.getOutbox();
    if (mutations.length === 0) return;

    for (const m of mutations) {
      // Never replay mutations that are already paused in conflict state awaiting user resolution
      if (m.status === 'conflict' || this.activeConflicts.some((c) => c.path === m.path)) {
        continue;
      }

      // Never race against an active per-path save already in flight
      if (m.type === 'save_note' && this.inFlightSaveByPath.has(m.path)) {
        continue;
      }

      try {
        if (m.type === 'save_note') {
          const result = await this.flushSaveMutation(m);
          if (result.networkFailed) {
            break;
          }
          continue;
        } else if (m.type === 'create_folder') {
          await rawApi.createFolder(m.path);
        } else if (m.type === 'rename' && m.newPath) {
          await rawApi.renameEntry(m.path, m.newPath);
        } else if (m.type === 'delete') {
          await rawApi.deleteEntry(m.path);
        }

        // Non-save mutation succeeded on server, remove from outbox
        await this.localDb.removeOutboxMutation(m.id);
      } catch (err: any) {
        if (err instanceof ApiHttpError && err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 408) {
          console.warn(`[Knowmesh Sync] Dropping non-retryable mutation ${m.id} (HTTP ${err.status}):`, err);
          await this.localDb.removeOutboxMutation(m.id);
        } else {
          console.warn(`[Knowmesh Sync] Failed to replay mutation ${m.id}:`, err);
          // If offline or network issue, abort outbox flushing for now
          break;
        }
      }
    }
  }

  // --- Delta-Sync with Server ---
  public async syncNow(): Promise<void> {
    if (this.isSyncing) return;
    this.isSyncing = true;
    this.setSyncState('syncing');

    try {
      // Step 1: Flush local pending edits first
      await this.flushOutbox();

      const remainingOutbox = await this.localDb.getOutbox();
      const pendingLocalPaths = new Set<string>();
      for (const m of remainingOutbox) {
        if (m.type === 'save_note' && m.path) pendingLocalPaths.add(m.path);
        if (m.type === 'rename' && m.newPath) pendingLocalPaths.add(m.newPath);
      }

      // Step 2: Fetch server sync manifest
      const manifest = await api.getSyncManifest();
      const serverFileMap = new Map<string, SyncManifestEntry>();
      for (const entry of manifest) {
        serverFileMap.set(entry.path, entry);
      }

      // Step 3: Compare with local notes
      const localNotes = await this.localDb.getAllNotes();
      const localNoteMap = new Map<string, NoteData>();
      for (const n of localNotes) {
        localNoteMap.set(n.path, n);
      }

      const pathsToDownload: string[] = [];
      for (const [path, sEntry] of serverFileMap) {
        if (sEntry.type === 'markdown' && !pendingLocalPaths.has(path)) {
          const lNote = localNoteMap.get(path);
          const hashMatches =
            Boolean(sEntry.contentHash && lNote?.contentHash && sEntry.contentHash === lNote.contentHash) ||
            this.isOwnEcho(path, sEntry.contentHash);
          if (hashMatches) {
            continue;
          }
          if (!lNote || sEntry.mtime > lNote.updatedAt || (sEntry.contentHash && lNote.contentHash && sEntry.contentHash !== lNote.contentHash)) {
            pathsToDownload.push(path);
          }
        }
      }

      // Detect locally cached notes that were deleted on the server (preserve pending local creations!)
      for (const [lPath] of localNoteMap) {
        if (!serverFileMap.has(lPath) && !pendingLocalPaths.has(lPath)) {
          await this.localDb.deleteNote(lPath);
        }
      }

      // Step 4: Batch download changed/new notes in chunks of 50
      const chunkSize = 50;
      for (let i = 0; i < pathsToDownload.length; i += chunkSize) {
        const chunk = pathsToDownload.slice(i, i + chunkSize);
        const { notes } = await api.getNotesBatch(chunk);
        for (const n of notes) {
          this.recordServerRevision(n);
        }
        await this.localDb.putNotesBatch(notes);
      }

      // Step 5: Refresh tree & graph caches
      try {
        const treeData = await rawApi.getTree();
        await this.localDb.setMeta('tree', treeData.tree);
        await this.localDb.setMeta('files', treeData.files);
        const notesMeta = treeData.notes ?? (treeData.files || []).filter((f: any) => f.extension === 'md');
        await this.localDb.setMeta('allNotes', notesMeta);
        if (remainingOutbox.length > 0) {
          await this.localDb.reconcileTreeWithLocalState();
        }
      } catch {}

      try {
        const graphData = await api.getGraph();
        await this.localDb.setMeta('graph', graphData);
      } catch {}

      // Step 6: Background sync of binary attachments for selected offline folders
      this.syncAttachmentsBackground(manifest).catch((err) => {
        console.warn('[Knowmesh Sync] Attachment sync warning:', err);
      });

      this.resetRetryBackoff();
      if (this.activeConflicts.length > 0) {
        this.setSyncState('conflict');
      } else {
        this.setSyncState('synced');
      }
    } catch (err) {
      console.warn('[Knowmesh Sync] Sync failed:', err);
      this.setSyncState('offline');
      this.scheduleReconnectProbe();
    } finally {
      this.isSyncing = false;
    }
  }

  private async syncAttachmentsBackground(manifest: SyncManifestEntry[]): Promise<void> {
    const attachmentEntries = manifest.filter(
      (m) =>
        m.type === 'attachment' &&
        this.syncedAttachmentFolders.some((f) => m.path.startsWith(f) || f === '*')
    );

    for (const att of attachmentEntries) {
      const existing = await this.localDb.getAttachment(att.path);
      if (!existing || att.mtime > existing.mtime) {
        try {
          const url = api.getAttachmentUrl(att.path);
          const res = await fetch(url);
          if (res.ok) {
            const blob = await res.blob();
            const prevUrl = this.blobUrls.get(att.path);
            if (prevUrl) {
              try {
                URL.revokeObjectURL(prevUrl);
              } catch {}
              this.blobUrls.delete(att.path);
            }
            await this.localDb.putAttachment({
              path: att.path,
              blob,
              mtime: att.mtime,
              size: blob.size,
            });
          }
        } catch {
          // Ignore background attachment download errors
        }
      }
    }
  }

  // --- Offline-First Data Access Methods ---
  public async getTree(): Promise<FileTreeNode[]> {
    const outbox = await this.localDb.getOutbox();
    const hasOutbox = outbox.some((m) => m.status !== 'conflict');

    if (!hasOutbox && navigator.onLine && this.syncState !== 'offline') {
      try {
        const res = await rawApi.getTree();
        await this.localDb.setMeta('tree', res.tree);
        await this.localDb.setMeta('files', res.files);
        return res.tree;
      } catch {
        this.setSyncState('offline');
      }
    }
    const reconciled = await this.localDb.reconcileTreeWithLocalState();
    return reconciled.tree;
  }

  public async getTreeData(): Promise<{
    tree: FileTreeNode[];
    files: { path: string; name: string; basename: string; extension: string }[];
    vaultPath: string;
  }> {
    const outbox = await this.localDb.getOutbox();
    const hasOutbox = outbox.some((m) => m.status !== 'conflict');

    if (!hasOutbox && navigator.onLine && this.syncState !== 'offline') {
      try {
        const res = await rawApi.getTree();
        await this.localDb.setMeta('tree', res.tree);
        await this.localDb.setMeta('files', res.files);
        return res;
      } catch {
        this.setSyncState('offline');
      }
    }

    const reconciled = await this.localDb.reconcileTreeWithLocalState();
    return {
      tree: reconciled.tree,
      files: reconciled.files,
      vaultPath: 'Knowmesh Vault (Offline)',
    };
  }

  public async getFolderLockMetadata(folderPath: string): Promise<FolderLockMetadata> {
    const clean = folderPath.replace(/^\/+|\/+$/g, '');
    const cacheKey = `folder_lock:${clean}`;
    if (navigator.onLine && this.syncState !== 'offline') {
      try {
        const metadata = await rawApi.getFolderLockMetadata(clean);
        await this.localDb.setMeta(cacheKey, metadata);
        return metadata;
      } catch (err) {
        const cached = await this.localDb.getMeta<FolderLockMetadata>(cacheKey);
        if (cached) {
          return cached;
        }
        throw err;
      }
    }

    const cached = await this.localDb.getMeta<FolderLockMetadata>(cacheKey);
    if (cached) {
      return cached;
    }
    throw new Error('Folder lock metadata not available offline');
  }

  public async saveFolderLockMetadata(
    folderPath: string,
    metadata: FolderLockMetadata,
  ): Promise<{ ok: boolean; path: string }> {
    const clean = folderPath.replace(/^\/+|\/+$/g, '');
    const cacheKey = `folder_lock:${clean}`;
    await this.localDb.setMeta(cacheKey, metadata);
    return rawApi.saveFolderLockMetadata(clean, metadata);
  }

  public async getNote(path: string): Promise<NoteData> {
    if (isZencPath(path) || unlockedFoldersStore.findUnlockedFolderForPath(path)) {
      return rawApi.getNote(path);
    }

    // Check local database first if we have local uncommitted changes
    const localNote = await this.localDb.getNote(path);
    const outbox = await this.localDb.getOutbox();
    const hasOutbox = outbox.some((m) => m.path === path);

    if (hasOutbox && localNote) {
      return localNote;
    }

    if (navigator.onLine && this.syncState !== 'offline') {
      try {
        const serverNote = await rawApi.getNote(path);
        this.recordServerRevision(serverNote);
        if (!hasOutbox) {
          await this.localDb.putNote(serverNote);
          return serverNote;
        }
      } catch {
        this.setSyncState('offline');
        this.scheduleReconnectProbe();
      }
    }

    if (localNote) return localNote;
    throw new Error(`Notiz nicht gefunden: ${path}`);
  }

  public async saveNote(payload: SaveNotePayload): Promise<NoteData> {
    if (isZencPath(payload.path) || unlockedFoldersStore.findUnlockedFolderForPath(payload.path)) {
      return rawApi.saveNote(payload);
    }

    const targetPath = payload.path;

    // Single-flight queue: if a save is already in flight for this path, coalesce into
    // pendingSaveByPath so we only ever send the latest state after the current save finishes.
    if (this.inFlightSaveByPath.has(targetPath)) {
      return new Promise<NoteData>((resolve, reject) => {
        const existing = this.pendingSaveByPath.get(targetPath);
        if (existing) {
          existing.payload = {
            ...existing.payload,
            ...payload,
            explicitClear: existing.payload.explicitClear || payload.explicitClear,
            forceOverwrite: existing.payload.forceOverwrite || payload.forceOverwrite,
          };
          existing.resolvers.push({ resolve, reject });
        } else {
          this.pendingSaveByPath.set(targetPath, {
            payload,
            resolvers: [{ resolve, reject }],
          });
        }
      });
    }

    const runSave = async (initialPayload: SaveNotePayload): Promise<NoteData> => {
      let latestResult: NoteData;
      try {
        latestResult = await this.executeSaveNote(initialPayload);
      } finally {
        // Check if newer edits arrived while this save was in flight
        const nextPending = this.pendingSaveByPath.get(targetPath);
        if (nextPending) {
          this.pendingSaveByPath.delete(targetPath);
          const serverMtime = this.lastServerMtimeByPath.get(targetPath);
          const serverHash = this.lastSavedHashByPath.get(targetPath);
          const nextPayload: SaveNotePayload = {
            ...nextPending.payload,
            baseMtime: serverMtime ?? nextPending.payload.baseMtime,
            expectedHash: serverHash ?? nextPending.payload.expectedHash,
          };
          const followUp = runSave(nextPayload);
          this.inFlightSaveByPath.set(targetPath, followUp);
          followUp.then(
            (res) => {
              for (const r of nextPending.resolvers) r.resolve(res);
            },
            (err) => {
              for (const r of nextPending.resolvers) r.reject(err);
            }
          );
        } else {
          this.inFlightSaveByPath.delete(targetPath);
        }
      }
      return latestResult;
    };

    const currentPromise = runSave(payload);
    this.inFlightSaveByPath.set(targetPath, currentPromise);
    return currentPromise;
  }

  private async executeSaveNote(payload: SaveNotePayload): Promise<NoteData> {
    const isCanvas = payload.path.endsWith('.canvas');
    const isBase = payload.path.endsWith('.base');
    const raw =
      typeof payload.rawContent === 'string'
        ? payload.rawContent
        : isCanvas
          ? (payload.body || '{}')
          : isBase
            ? (payload.body || '')
            : serializeMarkdownWithFrontmatter(payload.properties || [], payload.body || '');

    let updatedNote: NoteData;

    if (isCanvas) {
      const { links, tags } = extractCanvasLinksAndTags(raw);
      updatedNote = {
        path: payload.path,
        name: payload.path.split('/').pop()?.replace(/\.canvas$/i, '') || payload.path,
        rawContent: raw,
        body: raw,
        frontmatter: {},
        properties: [],
        links,
        embeds: [],
        tags,
        headings: [],
        updatedAt: Date.now(),
      };
    } else if (isBase) {
      updatedNote = {
        path: payload.path,
        name: payload.path.split('/').pop()?.replace(/\.base$/i, '') || payload.path,
        rawContent: raw,
        body: raw,
        frontmatter: {},
        properties: [],
        links: [],
        embeds: [],
        tags: [],
        headings: [],
        updatedAt: Date.now(),
      };
    } else {
      const parsed = parseMarkdownWithFrontmatter(raw);
      const { links, embeds } = extractLinksAndEmbeds(parsed.body);
      const tags = extractTags(parsed.properties, parsed.body);
      const headings = extractHeadings(parsed.body);
      const isSendTarget = isNoteSendTarget(parsed.frontmatter, parsed.properties);
      const isTemplate = isNoteTemplate(parsed.frontmatter, parsed.properties);

      updatedNote = {
        path: payload.path,
        name: payload.path.split('/').pop()?.replace(/\.md$/i, '') || payload.path,
        rawContent: raw,
        body: parsed.body,
        frontmatter: parsed.frontmatter,
        properties: parsed.properties,
        links,
        embeds,
        tags,
        headings,
        updatedAt: Date.now(),
        isSendTarget,
        isTemplate,
      };
    }

    // Preserve last confirmed server contentHash on optimistic cache record until server confirms
    const existingCached = await this.localDb.getNote(payload.path).catch(() => null);
    const knownServerHash =
      payload.expectedHash ||
      this.lastSavedHashByPath.get(payload.path) ||
      existingCached?.contentHash;
    if (knownServerHash) {
      updatedNote.contentHash = knownServerHash;
    }

    // Step 1: Optimistically update local database
    await this.localDb.putNote(updatedNote);
    await this.localDb.addEntryToTree(payload.path, 'file', updatedNote.isSendTarget);

    // Step 2: Upsert single pending save_note entry in IndexedDB outbox
    const effectiveBaseMtime =
      this.lastServerMtimeByPath.get(payload.path) ??
      (payload.baseMtime && payload.baseMtime > 0 ? payload.baseMtime : undefined) ??
      (existingCached?.updatedAt && existingCached.updatedAt > 0 ? existingCached.updatedAt : 0);

    const queued = await this.localDb.addOutboxMutation({
      id: generateMutationId('save', payload.path),
      type: 'save_note',
      path: payload.path,
      rawContent: payload.rawContent,
      body: updatedNote.body,
      properties: updatedNote.properties,
      baseMtime: effectiveBaseMtime,
      expectedHash: knownServerHash,
      timestamp: Date.now(),
      explicitClear: payload.explicitClear,
      forceOverwrite: payload.forceOverwrite,
      status: 'pending',
    });

    // Step 3: If online and not paused in conflict, flush through the unified write worker
    if (navigator.onLine && this.syncState !== 'offline' && queued?.status !== 'conflict') {
      const mutationToFlush: OutboxMutation = queued || {
        id: generateMutationId('save', payload.path),
        type: 'save_note',
        path: payload.path,
        rawContent: payload.rawContent,
        body: updatedNote.body,
        properties: updatedNote.properties,
        baseMtime: effectiveBaseMtime,
        expectedHash: knownServerHash,
        timestamp: Date.now(),
        explicitClear: payload.explicitClear,
        forceOverwrite: payload.forceOverwrite,
        status: 'pending',
      };
      const result = await this.flushSaveMutation(mutationToFlush, updatedNote);
      return result.saved || updatedNote;
    }

    return updatedNote;
  }

  public async createNote(
    relPath: string,
    body: string = '',
    properties: FrontmatterProperty[] = []
  ): Promise<NoteData> {
    return this.saveNote({
      path: relPath,
      body,
      properties,
    });
  }

  public async createFolder(relPath: string): Promise<{ ok: boolean; path: string }> {
    // 1. Locally insert into tree
    await this.localDb.addEntryToTree(relPath, 'folder');

    // 2. If online, call server API
    if (navigator.onLine && this.syncState !== 'offline') {
      try {
        const res = await rawApi.createFolder(relPath);
        return res;
      } catch (err: any) {
        console.warn(`[Knowmesh Sync] Server unreachable during createFolder, queueing in outbox:`, err);
        this.setSyncState('offline');
      }
    }

    // 3. Queue in outbox if offline or server unreachable
    const mutation: OutboxMutation = {
      id: generateMutationId('folder', relPath),
      type: 'create_folder',
      path: relPath,
      timestamp: Date.now(),
    };
    await this.localDb.addOutboxMutation(mutation);
    return { ok: true, path: relPath };
  }

  public async renameEntry(oldPath: string, newPath: string): Promise<{ newPath: string }> {
    // 1. Locally rename in DB and tree
    await this.localDb.renameEntryInTree(oldPath, newPath);

    // 2. If online, call server API
    if (navigator.onLine && this.syncState !== 'offline') {
      try {
        const res = await rawApi.renameEntry(oldPath, newPath);
        return res;
      } catch (err: any) {
        console.warn(`[Knowmesh Sync] Server unreachable during renameEntry, queueing in outbox:`, err);
        this.setSyncState('offline');
      }
    }

    // 3. Queue in outbox
    const mutation: OutboxMutation = {
      id: generateMutationId('rename', oldPath),
      type: 'rename',
      path: oldPath,
      newPath,
      timestamp: Date.now(),
    };
    await this.localDb.addOutboxMutation(mutation);
    return { newPath };
  }

  public async moveBatch(moves: Array<{ oldPath: string; newPath: string }>): Promise<{ ok: boolean; results: Array<{ oldPath: string; newPath: string }> }> {
    // 1. Locally rename in DB and tree for each move
    for (const m of moves) {
      await this.localDb.renameEntryInTree(m.oldPath, m.newPath);
    }

    // 2. If online, call server API
    if (navigator.onLine && this.syncState !== 'offline') {
      try {
        const res = await rawApi.moveBatch(moves);
        return res;
      } catch (err: any) {
        console.warn(`[Knowmesh Sync] Server unreachable during moveBatch, queueing in outbox:`, err);
        this.setSyncState('offline');
      }
    }

    // 3. Queue in outbox if offline
    for (const m of moves) {
      const mutation: OutboxMutation = {
        id: generateMutationId('rename', m.oldPath),
        type: 'rename',
        path: m.oldPath,
        newPath: m.newPath,
        timestamp: Date.now(),
      };
      await this.localDb.addOutboxMutation(mutation);
    }

    return { ok: true, results: moves };
  }

  public async copyEntry(sourcePath: string, targetPath?: string): Promise<{ newPath: string }> {
    if (navigator.onLine && this.syncState !== 'offline') {
      try {
        const res = await rawApi.copyEntry(sourcePath, targetPath);
        return res;
      } catch (err: any) {
        this.setSyncState('offline');
      }
    }

    const note = await this.localDb.getNote(sourcePath);
    if (note) {
      const parts = sourcePath.split('/');
      const originalFileName = parts.pop() || '';
      const extMatch = originalFileName.match(/\.(md|canvas|base)$/i);
      const ext = extMatch ? extMatch[0] : '.md';
      const originalBaseName = originalFileName.replace(/\.(md|canvas|base)$/i, '');
      const folder = targetPath ?? parts.join('/');
      const newName = `${originalBaseName} (Copy)${ext}`;
      const newPath = folder ? `${folder}/${newName}` : newName;

      const saved = await this.saveNote({
        path: newPath,
        rawContent: note.rawContent,
        body: note.body,
        properties: note.properties,
        baseMtime: 0,
      });
      return { newPath: saved.path };
    }
    throw new Error(`Quelle nicht gefunden: ${sourcePath}`);
  }

  public async deleteEntry(relPath: string): Promise<void> {
    const prevUrl = this.blobUrls.get(relPath);
    if (prevUrl) {
      try {
        URL.revokeObjectURL(prevUrl);
      } catch {}
      this.blobUrls.delete(relPath);
    }
    // 1. Purge from local IndexedDB immediately
    await this.localDb.deleteEntry(relPath);

    // 2. If online, call server API
    if (navigator.onLine && this.syncState !== 'offline') {
      try {
        await rawApi.deleteEntry(relPath);
        return;
      } catch (err: any) {
        console.warn(`[Knowmesh Sync] Server unreachable during deleteEntry, queueing in outbox:`, err);
        this.setSyncState('offline');
      }
    }

    // 3. If offline or network issue, queue in Outbox
    const mutation: OutboxMutation = {
      id: generateMutationId('delete', relPath),
      type: 'delete',
      path: relPath,
      timestamp: Date.now(),
    };
    await this.localDb.addOutboxMutation(mutation);
  }

  public async resolveAttachmentUrl(target: string, fromNotePath?: string): Promise<string> {
    // Check if we have this attachment cached in IndexedDB
    const cached = await this.localDb.getAttachment(target);
    if (cached && cached.blob) {
      if (!this.blobUrls.has(target)) {
        this.blobUrls.set(target, URL.createObjectURL(cached.blob));
      }
      return this.blobUrls.get(target)!;
    }
    // Fallback to online attachment URL
    return api.getAttachmentUrl(target, fromNotePath);
  }

  // --- Interactive Conflict Resolution ---
  public async resolveConflict(
    conflictId: string,
    resolution: ConflictResolution
  ): Promise<void> {
    const conflict = this.activeConflicts.find((c) => c.id === conflictId);
    if (!conflict) return;

    if (resolution === 'keep_local') {
      // Overwrite server with local version
      const saved = await rawApi.saveNote({
        path: conflict.path,
        body: conflict.localBody,
        properties: conflict.localProperties,
        baseMtime: conflict.serverNote.updatedAt,
        expectedHash: conflict.serverNote.contentHash,
        forceOverwrite: true,
      });
      this.recordServerRevision(saved);
      await this.localDb.putNote(saved);
      await this.localDb.removeOutboxMutationsForPath(conflict.path);
    } else if (resolution === 'keep_server') {
      // Overwrite local DB with server version and drop mutation
      this.recordServerRevision(conflict.serverNote);
      await this.localDb.putNote(conflict.serverNote);
      await this.localDb.removeOutboxMutationsForPath(conflict.path);
    } else if (resolution === 'keep_both') {
      // 1. Accept server note for original path
      this.recordServerRevision(conflict.serverNote);
      await this.localDb.putNote(conflict.serverNote);
      await this.localDb.removeOutboxMutationsForPath(conflict.path);

      // 2. Create conflict copy for local version
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const timeStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}-${pad(now.getMinutes())}`;
      const baseName = conflict.path.replace(/\.md$/, '');
      const conflictPath = `${baseName} (Konflikt ${timeStr}).md`;

      await this.saveNote({
        path: conflictPath,
        body: conflict.localBody,
        properties: conflict.localProperties,
      });
    }

    this.activeConflicts = this.activeConflicts.filter((c) => c.id !== conflictId);
    if (this.activeConflicts.length === 0) {
      this.setSyncState(navigator.onLine ? 'synced' : 'offline');
    }
    this.notifyConflictListeners();
  }

  public async resolveAllConflicts(resolution: ConflictResolution): Promise<void> {
    const list = [...this.activeConflicts];
    for (const c of list) {
      await this.resolveConflict(c.id, resolution);
    }
  }

  public async getStats() {
    return this.localDb.getStats();
  }

  public async clearCache() {
    this.revokeAllBlobUrls();
    return this.localDb.clearCache();
  }

  public async processIncomingShares(options?: ProcessShareOptions): Promise<string | null> {
    return processIncomingShares(options);
  }

  public async getIncomingShares() {
    return getIncomingShares();
  }

  public async clearIncomingShares() {
    return clearAllIncomingShares();
  }

  public isProcessingShares(): boolean {
    return isProcessingShares();
  }
}

export const syncEngine = new SyncEngine();
export {
  processIncomingShares,
  getIncomingShares,
  clearAllIncomingShares,
  isProcessingShares,
};

