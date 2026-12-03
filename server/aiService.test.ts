import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ConfigService, configService } from './configService';
import { VaultService } from './vaultService';
import { createApp } from './index';
import { AiService, EXCERPT_SYSTEM_PROMPT, parseExcerptJsonResponse } from './aiService';
import { serverLogger } from './logger';
import type { AiConfig } from '../shared/types';

function makeJsonResponse(content: string, status = 200): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content } }],
    }),
    {
      status,
      headers: { 'Content-Type': 'application/json' },
    }
  );
}

function makeBaseAiConfig(overrides?: Partial<AiConfig>): AiConfig {
  return {
    enabled: true,
    primary: {
      enabled: true,
      preset: 'ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: 'local-secret',
      model: 'llama3.2',
      isLocal: true,
      maxInputChars: 12000,
    },
    fallback: {
      enabled: true,
      preset: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: 'cloud-secret-key',
      model: 'gemini-2.5-flash',
      isLocal: false,
    },
    ...overrides,
  };
}

const LONG_NOTE_BODY =
  'This architecture note explains how Zuber synchronizes offline Markdown notes using IndexedDB, ' +
  'an optimistic outbox queue, WebSocket delta notifications, and atomic temporary-file writes on the server.';

describe('AI Service (Primary/Fallback Router, Privacy Guard, Secret Masking & Idle Queue)', () => {
  let tmpRoot: string;
  let tmpVault: string;
  let server: http.Server;
  let baseUrl: string;
  let savedOriginalAiConfig: AiConfig;
  let savedOriginalSecurityEnabled: boolean;

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zuber-ai-test-'));
    tmpVault = path.join(tmpRoot, 'http-vault');
    fs.mkdirSync(tmpVault, { recursive: true });

    // Preserve global configService state and restore in afterAll
    savedOriginalAiConfig = configService.getAiConfig();
    savedOriginalSecurityEnabled = Boolean(configService.getConfig().authEnabled);
    configService.updateSecurity(false);

    const vaultService = new VaultService(tmpVault);
    const mockFetch = vi.fn(async () =>
      makeJsonResponse(JSON.stringify({ excerpt: 'Mocked HTTP excerpt summary.' }))
    );
    const aiService = new AiService(configService, vaultService, undefined, {
      fetchImpl: mockFetch as unknown as typeof fetch,
      idleDebounceMs: 60000,
    });

    const app = createApp(vaultService, undefined, undefined, aiService);
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    configService.updateAiConfig(savedOriginalAiConfig);
    configService.updateSecurity(savedOriginalSecurityEnabled);
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  describe('parseExcerptJsonResponse', () => {
    it('parses clean JSON, <think>-prefixed JSON, and markdown-fenced JSON responses', () => {
      expect(parseExcerptJsonResponse('{"excerpt": "Concise summary."}')).toBe('Concise summary.');
      expect(
        parseExcerptJsonResponse('```json\n{"excerpt": "Fenced summary."}\n```')
      ).toBe('Fenced summary.');
      expect(parseExcerptJsonResponse('```\n{"excerpt": "Plain fenced."}\n```')).toBe(
        'Plain fenced.'
      );
      expect(
        parseExcerptJsonResponse('<think>reasoning...</think>\n{"excerpt": "After think."}')
      ).toBe('After think.');
    });

    it('rejects empty, malformed, or missing-excerpt JSON', () => {
      expect(() => parseExcerptJsonResponse('')).toThrow();
      expect(() => parseExcerptJsonResponse('not json')).toThrow();
      expect(() => parseExcerptJsonResponse('{"summary": "wrong key"}')).toThrow();
      expect(() => parseExcerptJsonResponse('{"excerpt": "   "}')).toThrow();
    });
  });

  describe('Error-driven primary -> fallback router', () => {
    let unitVaultDir: string;
    let unitConfigPath: string;
    let unitConfig: ConfigService;
    let unitVault: VaultService;

    beforeEach(() => {
      const sub = fs.mkdtempSync(path.join(tmpRoot, 'unit-'));
      unitVaultDir = path.join(sub, 'vault');
      fs.mkdirSync(unitVaultDir, { recursive: true });
      unitConfigPath = path.join(sub, 'server-config.json');
      unitConfig = new ConfigService(unitConfigPath);
      unitConfig.updateAiConfig(makeBaseAiConfig());
      unitVault = new VaultService(unitVaultDir);
    });

    it('uses primary when healthy and sends hardcoded EXCERPT_SYSTEM_PROMPT with json_object response_format', async () => {
      const calls: Array<{ url: string; body: any }> = [];
      const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
        return makeJsonResponse('{"excerpt": "Primary summary."}');
      });

      const svc = new AiService(unitConfig, unitVault, undefined, {
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      const res = await svc.generateExcerptForText(LONG_NOTE_BODY);
      expect(res.excerpt).toBe('Primary summary.');
      expect(res.providerUsed).toBe('primary');
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe('http://127.0.0.1:11434/v1/chat/completions');
      expect(calls[0].body.response_format).toEqual({ type: 'json_object' });
      expect(calls[0].body.max_tokens).toBe(512);
      expect(calls[0].body.think).toBe(false);
      expect(calls[0].body.reasoning_effort).toBe('none');
      expect(calls[0].body.messages[0]).toEqual({ role: 'system', content: EXCERPT_SYSTEM_PROMPT });
    });

    it('falls back to fallback provider on HTTP 500 (OOM/server crash)', async () => {
      const urls: string[] = [];
      const fetchMock = vi.fn(async (url: string | URL | Request) => {
        const u = String(url);
        urls.push(u);
        if (u.includes('127.0.0.1:11434')) {
          return new Response('out of memory', { status: 500 });
        }
        return makeJsonResponse('{"excerpt": "Fallback after 500."}');
      });

      const svc = new AiService(unitConfig, unitVault, undefined, {
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      const res = await svc.generateExcerptForText(LONG_NOTE_BODY);
      expect(res.excerpt).toBe('Fallback after 500.');
      expect(res.providerUsed).toBe('fallback');
      expect(urls).toEqual([
        'http://127.0.0.1:11434/v1/chat/completions',
        'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      ]);
    });

    it('falls back to fallback provider on HTTP 413 (payload too large)', async () => {
      const fetchMock = vi.fn(async (url: string | URL | Request) => {
        if (String(url).includes('127.0.0.1:11434')) {
          return new Response('context length exceeded', { status: 413 });
        }
        return makeJsonResponse('{"excerpt": "Fallback after 413."}');
      });

      const svc = new AiService(unitConfig, unitVault, undefined, {
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      const res = await svc.generateExcerptForText(LONG_NOTE_BODY);
      expect(res.excerpt).toBe('Fallback after 413.');
      expect(res.providerUsed).toBe('fallback');
    });

    it('skips primary and goes directly to fallback when noteText.length > primary.maxInputChars', async () => {
      const cfg = makeBaseAiConfig();
      cfg.primary.maxInputChars = 50;
      unitConfig.updateAiConfig(cfg);

      const urls: string[] = [];
      const fetchMock = vi.fn(async (url: string | URL | Request) => {
        urls.push(String(url));
        return makeJsonResponse('{"excerpt": "Direct fallback for long note."}');
      });

      const svc = new AiService(unitConfig, unitVault, undefined, {
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      const res = await svc.generateExcerptForText(LONG_NOTE_BODY);
      expect(res.providerUsed).toBe('fallback');
      expect(res.excerpt).toBe('Direct fallback for long note.');
      expect(urls).toEqual([
        'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
      ]);
    });

    it('falls back on malformed JSON / empty excerpt from primary', async () => {
      const fetchMock = vi.fn(async (url: string | URL | Request) => {
        if (String(url).includes('127.0.0.1:11434')) {
          return makeJsonResponse('Sorry, I cannot output JSON right now.');
        }
        return makeJsonResponse('```json\n{"excerpt": "Recovered JSON fallback."}\n```');
      });

      const svc = new AiService(unitConfig, unitVault, undefined, {
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      const res = await svc.generateExcerptForText(LONG_NOTE_BODY);
      expect(res.providerUsed).toBe('fallback');
      expect(res.excerpt).toBe('Recovered JSON fallback.');
    });

    it('sets 5-minute RAM cooldown on ECONNREFUSED/network timeout and skips primary until cooldown expires', async () => {
      let currentTime = 1_000_000;
      const urls: string[] = [];
      const fetchMock = vi.fn(async (url: string | URL | Request) => {
        const u = String(url);
        urls.push(u);
        if (u.includes('127.0.0.1:11434')) {
          const err: any = new Error('fetch failed: ECONNREFUSED');
          err.code = 'ECONNREFUSED';
          throw err;
        }
        return makeJsonResponse('{"excerpt": "Fallback during cooldown."}');
      });

      const svc = new AiService(unitConfig, unitVault, undefined, {
        fetchImpl: fetchMock as unknown as typeof fetch,
        primaryCooldownMs: 5 * 60 * 1000,
        now: () => currentTime,
      });

      // 1st call: attempts primary -> ECONNREFUSED -> enters cooldown -> uses fallback
      const first = await svc.generateExcerptForText(LONG_NOTE_BODY);
      expect(first.providerUsed).toBe('fallback');
      expect(svc.isPrimaryInCooldown()).toBe(true);
      expect(urls).toHaveLength(2);

      // 2nd call (2 minutes later): primary is in cooldown, skips directly to fallback
      currentTime += 2 * 60 * 1000;
      const second = await svc.generateExcerptForText(LONG_NOTE_BODY);
      expect(second.providerUsed).toBe('fallback');
      expect(urls).toHaveLength(3);
      expect(urls[2]).toContain('generativelanguage.googleapis.com');

      // 3rd call (after 5 minutes total): cooldown expired, primary is tried again
      currentTime += 4 * 60 * 1000;
      expect(svc.isPrimaryInCooldown()).toBe(false);
      await svc.generateExcerptForText(LONG_NOTE_BODY);
      expect(urls[3]).toContain('127.0.0.1:11434');
    });

    it('logs full outgoing JSON request (without API key) and full raw response body in debug mode and persists configurable timeoutMs', async () => {
      const prevLevel = serverLogger.getLevel();
      const debugSpy = vi.spyOn(serverLogger, 'debug');
      try {
        serverLogger.setLevel('debug');
        const cfg = makeBaseAiConfig();
        cfg.primary.timeoutMs = 90000;
        const masked = unitConfig.updateAiConfig(cfg);
        expect(masked.primary.timeoutMs).toBe(90000);

        const rawProviderJson = JSON.stringify({
          id: 'chatcmpl-ollama-debug',
          choices: [{ message: { content: '{"excerpt": "Debug logged summary."}' } }],
        });
        const fetchMock = vi.fn(
          async () =>
            new Response(rawProviderJson, {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
        );

        const svc = new AiService(unitConfig, unitVault, undefined, {
          fetchImpl: fetchMock as unknown as typeof fetch,
        });

        const res = await svc.generateExcerptForText(LONG_NOTE_BODY);
        expect(res.excerpt).toBe('Debug logged summary.');

        const aiDebugCalls = debugSpy.mock.calls.filter((c) => c[0] === 'ai');
        const reqCall = aiDebugCalls.find((c) => String(c[1]).includes('-> POST'));
        const resCall = aiDebugCalls.find((c) => String(c[1]).includes('<- HTTP 200'));
        expect(reqCall).toBeDefined();
        expect(String(reqCall![1])).toContain('timeout=90000ms');
        expect(String(reqCall![2])).toContain(LONG_NOTE_BODY);
        expect(String(reqCall![1]) + String(reqCall![2])).not.toContain('local-secret');

        expect(resCall).toBeDefined();
        expect(String(resCall![2])).toBe(rawProviderJson);
      } finally {
        debugSpy.mockRestore();
        serverLogger.setLevel(prevLevel);
      }
    });
  });

  describe('.zenc & locked-folder privacy guard', () => {
    it('strictly blocks cloud fallback (isLocal: false) when local primary fails on encrypted notes', async () => {
      const sub = fs.mkdtempSync(path.join(tmpRoot, 'privacy-'));
      const vDir = path.join(sub, 'vault');
      fs.mkdirSync(path.join(vDir, 'Private'), { recursive: true });
      fs.writeFileSync(path.join(vDir, 'Private', '.zuber-lock.json'), '{"locked":true}');
      fs.writeFileSync(path.join(vDir, 'Private', 'Secret.md'), LONG_NOTE_BODY);

      const cfgSvc = new ConfigService(path.join(sub, 'server-config.json'));
      cfgSvc.updateAiConfig(makeBaseAiConfig());
      const vSvc = new VaultService(vDir);

      const calledUrls: string[] = [];
      const fetchMock = vi.fn(async (url: string | URL | Request) => {
        calledUrls.push(String(url));
        return new Response('local error', { status: 500 });
      });

      const svc = new AiService(cfgSvc, vSvc, undefined, {
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      expect(svc.isEncryptedNotePath('Private/Secret.md')).toBe(true);
      expect(svc.isEncryptedNotePath('Diary/entry.md.zenc')).toBe(true);

      await expect(
        svc.generateExcerptForText(LONG_NOTE_BODY, { isEncrypted: true })
      ).rejects.toThrow(/not local/i);

      // Verify cloud fallback URL was NEVER called
      expect(calledUrls).toEqual(['http://127.0.0.1:11434/v1/chat/completions']);
    });

    it('rejects encrypted notes immediately when no local provider is enabled', async () => {
      const sub = fs.mkdtempSync(path.join(tmpRoot, 'privacy-cloud-only-'));
      const vDir = path.join(sub, 'vault');
      fs.mkdirSync(vDir, { recursive: true });
      const cfgSvc = new ConfigService(path.join(sub, 'server-config.json'));
      const cfg = makeBaseAiConfig();
      cfg.primary.enabled = false;
      cfgSvc.updateAiConfig(cfg);
      const vSvc = new VaultService(vDir);

      const fetchMock = vi.fn();
      const svc = new AiService(cfgSvc, vSvc, undefined, {
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      await expect(
        svc.generateExcerptForText(LONG_NOTE_BODY, { isEncrypted: true })
      ).rejects.toThrow(/local AI provider/i);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('HTTP API: Secret Masking (GET/POST /api/config) & On-Demand Endpoints', () => {
    it('masks primary.apiKey and fallback.apiKey in GET /api/config and preserves stored secrets on empty save', async () => {
      const saveRes = await fetch(`${baseUrl}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ai: makeBaseAiConfig({
            primary: {
              enabled: true,
              preset: 'ollama',
              baseUrl: 'http://127.0.0.1:11434/v1',
              apiKey: 'super-secret-primary-key',
              model: 'llama3.2',
              isLocal: true,
              maxInputChars: 12000,
            },
            fallback: {
              enabled: true,
              preset: 'openai',
              baseUrl: 'https://api.openai.com/v1',
              apiKey: 'sk-super-secret-fallback-key',
              model: 'gpt-4o-mini',
              isLocal: false,
            },
          }),
        }),
      });
      expect(saveRes.status).toBe(200);
      const savedJson: any = await saveRes.json();
      expect(savedJson.ai.primary.hasApiKey).toBe(true);
      expect(savedJson.ai.primary.apiKey).toBeUndefined();
      expect(savedJson.ai.fallback.hasApiKey).toBe(true);
      expect(savedJson.ai.fallback.apiKey).toBeUndefined();

      // GET /api/config must NEVER expose apiKey
      const getRes = await fetch(`${baseUrl}/api/config`);
      expect(getRes.status).toBe(200);
      const rawText = await getRes.text();
      expect(rawText).not.toContain('super-secret-primary-key');
      expect(rawText).not.toContain('sk-super-secret-fallback-key');
      const getJson = JSON.parse(rawText);
      expect(getJson.ai.primary.hasApiKey).toBe(true);
      expect(getJson.ai.primary.apiKey).toBeUndefined();
      expect(getJson.ai.fallback.hasApiKey).toBe(true);
      expect(getJson.ai.fallback.apiKey).toBeUndefined();

      // Re-saving with empty apiKey preserves existing stored keys
      const preserveRes = await fetch(`${baseUrl}/api/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ai: {
            enabled: true,
            primary: {
              enabled: true,
              preset: 'ollama',
              baseUrl: 'http://127.0.0.1:11434/v1',
              apiKey: '',
              model: 'llama3.2:latest',
              isLocal: true,
            },
            fallback: {
              enabled: true,
              preset: 'openai',
              baseUrl: 'https://api.openai.com/v1',
              model: 'gpt-4o-mini',
              isLocal: false,
            },
          },
        }),
      });
      expect(preserveRes.status).toBe(200);
      const stored = configService.getAiConfig();
      expect(stored.primary.apiKey).toBe('super-secret-primary-key');
      expect(stored.fallback.apiKey).toBe('sk-super-secret-fallback-key');
      expect(stored.primary.model).toBe('llama3.2:latest');
    });

    it('supports POST /api/ai/test and POST /api/ai/generate-excerpt', async () => {
      // Create a note in the HTTP test vault
      fs.writeFileSync(path.join(tmpVault, 'DemoNote.md'), `# Demo\n\n${LONG_NOTE_BODY}\n`);

      const testRes = await fetch(`${baseUrl}/api/ai/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'primary' }),
      });
      expect(testRes.status).toBe(200);
      const testJson: any = await testRes.json();
      expect(testJson.ok).toBe(true);
      expect(typeof testJson.latencyMs).toBe('number');

      const genRes = await fetch(`${baseUrl}/api/ai/generate-excerpt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: 'DemoNote.md' }),
      });
      expect(genRes.status).toBe(200);
      const genJson: any = await genRes.json();
      expect(genJson.ok).toBe(true);
      expect(genJson.excerpt).toBe('Mocked HTTP excerpt summary.');
      expect(genJson.providerUsed).toBe('primary');

      // Verify frontmatter was persisted to disk
      const savedContent = fs.readFileSync(path.join(tmpVault, 'DemoNote.md'), 'utf8');
      expect(savedContent).toContain('excerpt: Mocked HTTP excerpt summary.');
    });
  });

  describe('Virtual Idle-Queue Eligibility & Execution', () => {
    it('filters out existing excerpt, short notes, templates, recently modified notes, non-.md files, and failedPaths', async () => {
      const sub = fs.mkdtempSync(path.join(tmpRoot, 'idle-filter-'));
      const vDir = path.join(sub, 'vault');
      fs.mkdirSync(vDir, { recursive: true });

      const oldTime = new Date(Date.now() - 30 * 60 * 1000); // 30 minutes ago
      const recentTime = new Date(Date.now() - 2 * 60 * 1000); // 2 minutes ago

      const writeWithMtime = (name: string, content: string, mtime: Date) => {
        const full = path.join(vDir, name);
        fs.writeFileSync(full, content, 'utf8');
        fs.utimesSync(full, mtime, mtime);
      };

      writeWithMtime('Eligible.md', LONG_NOTE_BODY, oldTime);
      writeWithMtime(
        'HasExcerpt.md',
        `---\nexcerpt: Already summarized.\n---\n\n${LONG_NOTE_BODY}`,
        oldTime
      );
      writeWithMtime('TooShort.md', 'Short note under 120 chars.', oldTime);
      writeWithMtime(
        'Template.md',
        `---\nisTemplate: true\n---\n\n${LONG_NOTE_BODY}`,
        oldTime
      );
      writeWithMtime('RecentEdit.md', LONG_NOTE_BODY, recentTime);
      writeWithMtime('Board.base', 'views:\n  - type: table\n    name: Table\n', oldTime);
      writeWithMtime('Diagram.canvas', '{"nodes":[],"edges":[]}', oldTime);

      const cfgSvc = new ConfigService(path.join(sub, 'server-config.json'));
      cfgSvc.updateAiConfig(makeBaseAiConfig());
      const vSvc = new VaultService(vDir);
      const svc = new AiService(cfgSvc, vSvc, undefined, {
        recentModificationGuardMs: 15 * 60 * 1000,
        minBodyChars: 120,
      });

      const eligible = svc.getEligibleIdleNotes();
      expect(eligible.map((n) => n.path)).toEqual(['Eligible.md']);

      // Simulate failure on Eligible.md -> added to failedPaths, then re-enabled via clearFailedPath
      const failingSvc = new AiService(cfgSvc, vSvc, undefined, {
        fetchImpl: (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch,
        recentModificationGuardMs: 15 * 60 * 1000,
        minBodyChars: 120,
      });
      const failRun = await failingSvc.runIdleQueue();
      expect(failRun.failed).toBe(1);
      expect(failingSvc.getEligibleIdleNotes()).toEqual([]);
      failingSvc.clearFailedPath('Eligible.md');
      expect(failingSvc.getEligibleIdleNotes().map((n) => n.path)).toEqual(['Eligible.md']);
    });

    it('processes eligible notes sequentially, triggers bundled Git commit, and aborts immediately on client reconnect', async () => {
      const sub = fs.mkdtempSync(path.join(tmpRoot, 'idle-run-'));
      const vDir = path.join(sub, 'vault');
      fs.mkdirSync(vDir, { recursive: true });

      const oldTime = new Date(Date.now() - 30 * 60 * 1000);
      for (const name of ['NoteA.md', 'NoteB.md']) {
        const full = path.join(vDir, name);
        fs.writeFileSync(full, `# ${name}\n\n${LONG_NOTE_BODY}`, 'utf8');
        fs.utimesSync(full, oldTime, oldTime);
      }

      const cfgSvc = new ConfigService(path.join(sub, 'server-config.json'));
      cfgSvc.updateAiConfig(makeBaseAiConfig());
      cfgSvc.updateGitConfig({ enabled: true });
      const vSvc = new VaultService(vDir);

      const commitMock = vi.fn(async () => ({ hash: 'abc123', message: 'ok' }));
      const fakeGit = { commit: commitMock } as any;

      let connectedClients = 0;
      let callCount = 0;
      const fetchMock = vi.fn(async () => {
        callCount += 1;
        return makeJsonResponse(JSON.stringify({ excerpt: `Generated excerpt #${callCount}` }));
      });

      const svc = new AiService(cfgSvc, vSvc, fakeGit, {
        fetchImpl: fetchMock as unknown as typeof fetch,
        localThrottleMs: 1,
        cloudThrottleMs: 1,
        getConnectedClientCount: () => connectedClients,
      });

      const result = await svc.runIdleQueue();
      expect(result).toEqual({ processed: 2, failed: 0, aborted: false });
      expect(commitMock).toHaveBeenCalledTimes(1);
      expect(commitMock).toHaveBeenCalledWith('chore(ai): generate excerpts');

      expect(vSvc.getNote('NoteA.md').frontmatter.excerpt).toBe('Generated excerpt #1');
      expect(vSvc.getNote('NoteB.md').frontmatter.excerpt).toBe('Generated excerpt #2');

      // Now test immediate abort when client connects
      const fullC = path.join(vDir, 'NoteC.md');
      fs.writeFileSync(fullC, `# NoteC\n\n${LONG_NOTE_BODY}`, 'utf8');
      fs.utimesSync(fullC, oldTime, oldTime);
      vSvc.indexFile('NoteC.md');

      connectedClients = 1;
      const abortResult = await svc.runIdleQueue();
      expect(abortResult.aborted).toBe(true);
      expect(abortResult.processed).toBe(0);
    });
  });
});
