// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ApiConflictError, getApiDefaultTimeoutMs, rawApi } from './api';
import { syncEngine, computeExponentialBackoffMs } from './sync/syncEngine';
import { clientLogger, isBenignResizeObserverError } from './utils/logger';
import type { NoteData } from '../shared/types';
import type { OutboxMutation } from './sync/localDb';

function makeServerNote(overrides: Partial<NoteData> = {}): NoteData {
  return {
    path: 'Testverzeichnis/Warte auf jemand.md',
    name: 'Warte auf jemand',
    rawContent: 'Server version content',
    body: 'Server version content',
    frontmatter: {},
    properties: [],
    links: [],
    embeds: [],
    tags: [],
    headings: [],
    updatedAt: 1700000005000,
    ...overrides,
  };
}

describe('Mobile Stability & Sync Hardening', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clientLogger.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('protects index.html against Android Chrome Auto-Translate DOM mutations', () => {
    const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf-8');
    expect(html).toMatch(/<html[^>]*translate="no"/);
    expect(html).toMatch(/<meta[^>]*name="google"[^>]*content="notranslate"/);
    expect(html).toMatch(/<body[^>]*translate="no"/);
  });

  it('filters harmless ResizeObserver loop errors in window error handler', () => {
    expect(isBenignResizeObserverError('ResizeObserver loop completed with undelivered notifications.')).toBe(true);
    expect(isBenignResizeObserverError('ResizeObserver loop limit exceeded')).toBe(true);
    expect(isBenignResizeObserverError('TypeError: Cannot read properties of undefined')).toBe(false);

    clientLogger.clear();
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'ResizeObserver loop completed with undelivered notifications.',
      })
    );
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'ResizeObserver loop limit exceeded',
      })
    );
    expect(clientLogger.getEntries().filter((e) => e.category === 'window')).toHaveLength(0);

    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'Real fatal error',
      })
    );
    const windowErrors = clientLogger.getEntries().filter((e) => e.category === 'window');
    expect(windowErrors).toHaveLength(1);
    expect(windowErrors[0].message).toContain('Real fatal error');
  });

  it('uses differentiated mobile timeouts (4500ms liveness, 15000ms vault payloads) and deduplicates concurrent GETs', async () => {
    expect(getApiDefaultTimeoutMs('/api/auth/status')).toBe(4500);
    expect(getApiDefaultTimeoutMs('/api/health')).toBe(4500);
    expect(getApiDefaultTimeoutMs('/api/vault/tree')).toBe(15000);
    expect(getApiDefaultTimeoutMs('/api/vault/graph')).toBe(15000);
    expect(getApiDefaultTimeoutMs('/api/vault/sync-manifest')).toBe(15000);
    expect(getApiDefaultTimeoutMs('/api/vault/notes-batch')).toBe(15000);
    expect(getApiDefaultTimeoutMs('/api/vault/note')).toBe(15000);
    expect(getApiDefaultTimeoutMs('/api/vault/upload', true)).toBe(120000);

    let resolveFetch!: (res: any) => void;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }) as any
    );

    const p1 = rawApi.getTree();
    const p2 = rawApi.getTree();
    const p3 = rawApi.getTree();

    expect(fetchSpy).toHaveBeenCalledTimes(1);

    resolveFetch({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ tree: [], files: [], vaultPath: '/tmp' }),
    });

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual(r2);
    expect(r2).toEqual(r3);
  });

  it('pauses outbox mutation with status="conflict" on 409 so flushOutbox does not loop', async () => {
    const outboxStore: OutboxMutation[] = [
      {
        id: 'mut-409-1',
        type: 'save_note',
        path: 'Testverzeichnis/Warte auf jemand.md',
        body: 'Divergent local edit',
        properties: [],
        baseMtime: 0,
        timestamp: 1700000001000,
        status: 'pending',
      },
    ];

    const localDb = syncEngine.getLocalDb();
    vi.spyOn(localDb, 'getOutbox').mockImplementation(async () => outboxStore.map((m) => ({ ...m })));
    vi.spyOn(localDb, 'getNote').mockResolvedValue(null);
    vi.spyOn(localDb, 'putNote').mockResolvedValue(undefined);
    vi.spyOn(localDb, 'removeOutboxMutation').mockImplementation(async (id: string) => {
      const idx = outboxStore.findIndex((m) => m.id === id);
      if (idx >= 0) outboxStore.splice(idx, 1);
    });
    vi.spyOn(localDb, 'removeOutboxMutationsForPath').mockImplementation(async (p: string) => {
      for (let i = outboxStore.length - 1; i >= 0; i--) {
        if (outboxStore[i].path === p) outboxStore.splice(i, 1);
      }
    });
    vi.spyOn(localDb, 'markOutboxMutationStatus').mockImplementation(async (id, status) => {
      const target = outboxStore.find((m) => m.id === id);
      if (target) target.status = status;
    });

    const serverNote = makeServerNote({ body: 'Completely different server text' });
    const saveSpy = vi.spyOn(rawApi, 'saveNote').mockRejectedValue(
      new ApiConflictError('Conflict', serverNote)
    );

    // First flush triggers 409 -> marks mutation as 'conflict' and queues once
    await syncEngine.flushOutbox();
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(outboxStore[0].status).toBe('conflict');
    expect(syncEngine.getActiveConflicts().filter((c) => c.path === serverNote.path)).toHaveLength(1);

    // Subsequent flushes must NOT replay the conflicted mutation
    await syncEngine.flushOutbox();
    await syncEngine.flushOutbox();
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(syncEngine.getActiveConflicts().filter((c) => c.path === serverNote.path)).toHaveLength(1);

    // Clean up active conflict
    await syncEngine.resolveConflict('mut-409-1', 'keep_server');
    expect(syncEngine.getActiveConflicts()).toHaveLength(0);
    expect(outboxStore).toHaveLength(0);
  });

  it('serializes and coalesces rapid saveNote calls using serverMtime from previous response', async () => {
    const localDb = syncEngine.getLocalDb();
    vi.spyOn(localDb, 'putNote').mockResolvedValue(undefined);
    vi.spyOn(localDb, 'addEntryToTree').mockResolvedValue(undefined);

    // Ensure syncEngine considers itself online
    (syncEngine as any).syncState = 'synced';
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });

    let rev = 0;
    vi.spyOn(localDb, 'getNote').mockResolvedValue(null);
    vi.spyOn(localDb, 'addOutboxMutation').mockImplementation(async (m) => {
      rev += 1;
      return { ...m, revision: rev };
    });
    vi.spyOn(localDb, 'removeOutboxMutationIfRevision').mockResolvedValue(true);

    const seenPayloads: Array<{ body?: string; baseMtime?: number; expectedHash?: string }> = [];
    let releaseFirst!: () => void;
    let callCount = 0;

    vi.spyOn(rawApi, 'saveNote').mockImplementation(async (req) => {
      callCount += 1;
      seenPayloads.push({ body: req.body, baseMtime: req.baseMtime, expectedHash: req.expectedHash });
      if (callCount === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        return makeServerNote({
          path: req.path,
          body: req.body || '',
          updatedAt: 1700000100000,
          contentHash: 'hash-v1',
        });
      }
      return makeServerNote({
        path: req.path,
        body: req.body || '',
        updatedAt: 1700000200000,
        contentHash: 'hash-v6',
      });
    });

    const notePath = 'Serialization/TestNote.md';
    const p1 = syncEngine.saveNote({ path: notePath, body: 'v1', baseMtime: 1700000000000, expectedHash: 'hash-v0' });
    const p2 = syncEngine.saveNote({ path: notePath, body: 'v2', baseMtime: 1700000000000, expectedHash: 'hash-v0' });
    const p3 = syncEngine.saveNote({ path: notePath, body: 'v3', baseMtime: 1700000000000, expectedHash: 'hash-v0' });
    const p4 = syncEngine.saveNote({ path: notePath, body: 'v4', baseMtime: 1700000000000, expectedHash: 'hash-v0' });
    const p5 = syncEngine.saveNote({ path: notePath, body: 'v5', baseMtime: 1700000000000, expectedHash: 'hash-v0' });
    const p6 = syncEngine.saveNote({ path: notePath, body: 'v6', baseMtime: 1700000000000, expectedHash: 'hash-v0' });

    // Wait a tick for p1 to enter rawApi.saveNote
    await new Promise((r) => setTimeout(r, 10));
    expect(seenPayloads).toHaveLength(1);
    expect(seenPayloads[0]).toEqual({ body: 'v1', baseMtime: 1700000000000, expectedHash: 'hash-v0' });

    // Release first save -> only ONE coalesced follow-up with v6 and exact serverMtime + expectedHash from v1
    releaseFirst();
    const results = await Promise.all([p1, p2, p3, p4, p5, p6]);

    expect(seenPayloads).toHaveLength(2);
    expect(seenPayloads[1]).toEqual({ body: 'v6', baseMtime: 1700000100000, expectedHash: 'hash-v1' });
    expect(results[0].updatedAt).toBe(1700000100000);
    expect(results[5].updatedAt).toBe(1700000200000);
    expect(syncEngine.getLastServerMtime(notePath)).toBe(1700000200000);
    expect(syncEngine.getLastSavedHash(notePath)).toBe('hash-v6');
    expect(syncEngine.isOwnEcho(notePath, 'hash-v6')).toBe(true);
    expect(syncEngine.isOwnEcho(notePath, 'hash-other')).toBe(false);
  });

  it('computes exponential backoff with jitter (2s->4s->8s->16s->30s cap) and resets cleanly', () => {
    // Midpoint random (0.5) => jitter factor 1.0 (no distortion)
    expect(computeExponentialBackoffMs(0, () => 0.5)).toBe(2000);
    expect(computeExponentialBackoffMs(1, () => 0.5)).toBe(4000);
    expect(computeExponentialBackoffMs(2, () => 0.5)).toBe(8000);
    expect(computeExponentialBackoffMs(3, () => 0.5)).toBe(16000);
    expect(computeExponentialBackoffMs(4, () => 0.5)).toBe(30000);
    expect(computeExponentialBackoffMs(10, () => 0.5)).toBe(30000);

    // ±20% jitter bounds on attempt 0 (2000ms)
    expect(computeExponentialBackoffMs(0, () => 0)).toBe(1600);
    expect(computeExponentialBackoffMs(0, () => 1)).toBe(2400);

    // Reset behavior on SyncEngine
    (syncEngine as any).retryAttempt = 4;
    expect(syncEngine.getRetryAttempt()).toBe(4);
    syncEngine.resetRetryBackoff();
    expect(syncEngine.getRetryAttempt()).toBe(0);
  });

  it('serializes non-Error object unhandled rejections instead of logging [object Object]', () => {
    clientLogger.clear();
    const rejectionEvent = new Event('unhandledrejection') as any;
    rejectionEvent.reason = { code: 'CHUNK_ERR', detail: 'stale module' };
    window.dispatchEvent(rejectionEvent);

    const promiseErrors = clientLogger.getEntries().filter((e) => e.category === 'promise');
    expect(promiseErrors).toHaveLength(1);
    expect(promiseErrors[0].message).toContain('CHUNK_ERR');
    expect(promiseErrors[0].message).not.toContain('[object Object]');
  });
});
