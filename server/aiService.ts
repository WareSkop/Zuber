import type {
  AiConfig,
  AiGenerateExcerptResponse,
  AiProviderConfig,
  AiTestResponse,
  FrontmatterProperty,
  NoteData,
} from '../shared/types';
import type { ConfigService } from './configService';
import type { VaultService } from './vaultService';
import type { GitService } from './gitService';
import { serverLogger } from './logger';

export const EXCERPT_SYSTEM_PROMPT =
  'You are a precise knowledge assistant. Write a concise excerpt summarizing the core facts of the provided note in the exact same language as the note. ' +
  'Rules: 1 to 2 sentences (approx. 140–220 characters), no introductory filler phrases like "This article is about...", ' +
  'and respond ONLY with a valid JSON object in the exact format: {"excerpt": "<summary>"}';

const DEFAULT_PRIMARY_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_TOTAL_REQUEST_TIMEOUT_MS = 30000;
const DEFAULT_IDLE_DEBOUNCE_MS = 60 * 1000; // 60 seconds
const DEFAULT_RECENT_MODIFICATION_GUARD_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_MIN_BODY_CHARS = 120;
const DEFAULT_LOCAL_THROTTLE_MS = 500;
const DEFAULT_CLOUD_THROTTLE_MS = 4000;

export interface AiServiceOptions {
  fetchImpl?: typeof fetch;
  primaryCooldownMs?: number;
  localConnectTimeoutMs?: number;
  totalRequestTimeoutMs?: number;
  idleDebounceMs?: number;
  recentModificationGuardMs?: number;
  minBodyChars?: number;
  localThrottleMs?: number;
  cloudThrottleMs?: number;
  getConnectedClientCount?: () => number;
  now?: () => number;
}

class ProviderError extends Error {
  public readonly statusCode?: number;
  public readonly isNetworkOrTimeout: boolean;

  constructor(message: string, opts?: { statusCode?: number; isNetworkOrTimeout?: boolean }) {
    super(message);
    this.name = 'ProviderError';
    this.statusCode = opts?.statusCode;
    this.isNetworkOrTimeout = Boolean(opts?.isNetworkOrTimeout);
  }
}

/**
 * Strips optional <think>...</think> blocks and accidental markdown code fences (```json ... ```),
 * then parses {"excerpt": "..."}.
 */
export function parseExcerptJsonResponse(rawContent: string): string {
  if (typeof rawContent !== 'string' || !rawContent.trim()) {
    throw new ProviderError('Empty model response');
  }
  let cleaned = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  // Strip optional fenced code block wrapper
  const fenceMatch = cleaned.match(/^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err: any) {
    throw new ProviderError(`Invalid JSON from AI provider: ${err?.message || String(err)}`);
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof (parsed as any).excerpt !== 'string' ||
    !(parsed as any).excerpt.trim()
  ) {
    throw new ProviderError('AI JSON response missing non-empty "excerpt" field');
  }

  return (parsed as any).excerpt.trim();
}

export class AiService {
  private readonly configService: ConfigService;
  private readonly vaultService: VaultService;
  private readonly gitService?: GitService;
  private readonly fetchImpl: typeof fetch;
  private readonly primaryCooldownMs: number;
  private readonly totalRequestTimeoutMs: number;
  private readonly idleDebounceMs: number;
  private readonly recentModificationGuardMs: number;
  private readonly minBodyChars: number;
  private readonly localThrottleMs: number;
  private readonly cloudThrottleMs: number;
  private getConnectedClientCount: () => number;
  private readonly now: () => number;

  private primaryCooldownUntil = 0;
  private readonly failedPaths = new Set<string>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private workerRunning = false;
  private abortRequested = false;

  constructor(
    configService: ConfigService,
    vaultService: VaultService,
    gitService?: GitService,
    options: AiServiceOptions = {}
  ) {
    this.configService = configService;
    this.vaultService = vaultService;
    this.gitService = gitService;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.primaryCooldownMs = options.primaryCooldownMs ?? DEFAULT_PRIMARY_COOLDOWN_MS;
    this.totalRequestTimeoutMs = options.totalRequestTimeoutMs ?? DEFAULT_TOTAL_REQUEST_TIMEOUT_MS;
    this.idleDebounceMs = options.idleDebounceMs ?? DEFAULT_IDLE_DEBOUNCE_MS;
    this.recentModificationGuardMs =
      options.recentModificationGuardMs ?? DEFAULT_RECENT_MODIFICATION_GUARD_MS;
    this.minBodyChars = options.minBodyChars ?? DEFAULT_MIN_BODY_CHARS;
    this.localThrottleMs = options.localThrottleMs ?? DEFAULT_LOCAL_THROTTLE_MS;
    this.cloudThrottleMs = options.cloudThrottleMs ?? DEFAULT_CLOUD_THROTTLE_MS;
    this.getConnectedClientCount = options.getConnectedClientCount ?? (() => 0);
    this.now = options.now ?? (() => Date.now());
  }

  public setClientCountProvider(fn: () => number): void {
    this.getConnectedClientCount = fn;
  }

  public isPrimaryInCooldown(): boolean {
    return this.now() < this.primaryCooldownUntil;
  }

  public resetPrimaryCooldown(): void {
    this.primaryCooldownUntil = 0;
  }

  public clearFailedPath(relPath: string): void {
    this.failedPaths.delete(relPath);
  }

  public getFailedPaths(): ReadonlySet<string> {
    return this.failedPaths;
  }

  /**
   * Checks whether a note path is encrypted (`.zenc` suffix or inside a folder with `.zuber-lock.json`).
   */
  public isEncryptedNotePath(relPath: string): boolean {
    const normalized = (relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized) return false;
    if (normalized.toLowerCase().endsWith('.zenc') || normalized.toLowerCase().includes('.zenc/')) {
      return true;
    }
    const allFiles = this.vaultService.listAllFiles();
    const lockFolders = new Set<string>();
    for (const f of allFiles) {
      const p = f.path.replace(/\\/g, '/');
      if (p === '.zuber-lock.json') {
        lockFolders.add('');
      } else if (p.endsWith('/.zuber-lock.json')) {
        lockFolders.add(p.slice(0, -'/.zuber-lock.json'.length));
      }
    }
    if (lockFolders.has('')) return true;
    for (const folder of lockFolders) {
      if (normalized === folder || normalized.startsWith(`${folder}/`)) {
        return true;
      }
    }
    return false;
  }

  private isProviderConfigured(provider?: AiProviderConfig): provider is AiProviderConfig {
    return Boolean(
      provider &&
        provider.enabled &&
        typeof provider.baseUrl === 'string' &&
        provider.baseUrl.trim().length > 0 &&
        typeof provider.model === 'string' &&
        provider.model.trim().length > 0
    );
  }

  private resolveTimeoutMs(provider: AiProviderConfig): number {
    if (
      typeof provider.timeoutMs === 'number' &&
      Number.isFinite(provider.timeoutMs) &&
      provider.timeoutMs > 0
    ) {
      return Math.min(600000, Math.max(1000, Math.round(provider.timeoutMs)));
    }
    return provider.isLocal ? Math.max(60000, this.totalRequestTimeoutMs) : this.totalRequestTimeoutMs;
  }

  private async callChatCompletions(
    provider: AiProviderConfig,
    userContent: string,
    systemPrompt: string = EXCERPT_SYSTEM_PROMPT
  ): Promise<string> {
    const endpoint = `${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    const hasAuth = Boolean(provider.apiKey && provider.apiKey.trim());
    if (hasAuth) {
      headers['Authorization'] = `Bearer ${provider.apiKey!.trim()}`;
    }

    const requestBodyObj: Record<string, unknown> = {
      model: provider.model,
      temperature: 0.2,
      max_tokens: 512,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
    };
    // Disable chain-of-thought reasoning on Ollama thinking models (e.g. qwen3/3.5, deepseek-r1)
    // so short excerpt generation returns in seconds instead of hanging in long <think> loops.
    if (provider.preset === 'ollama') {
      requestBodyObj.think = false;
      requestBodyObj.reasoning_effort = 'none';
    }
    const requestBodyJson = JSON.stringify(requestBodyObj);
    const effectiveTimeoutMs = this.resolveTimeoutMs(provider);
    const startedAt = this.now();

    serverLogger.debug(
      'ai',
      `-> POST ${endpoint} (preset=${provider.preset}, isLocal=${provider.isLocal}, timeout=${effectiveTimeoutMs}ms, auth=${hasAuth ? 'Bearer ***' : 'none'})`,
      requestBodyJson
    );

    const controller = new AbortController();
    const totalTimer = setTimeout(() => {
      controller.abort(new Error(`AI request timed out after ${effectiveTimeoutMs}ms`));
    }, effectiveTimeoutMs);

    try {
      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: requestBodyJson,
      });

      const elapsedMs = Math.max(0, this.now() - startedAt);
      let rawResponseText = '';
      try {
        rawResponseText = await response.text();
      } catch (readErr: any) {
        serverLogger.debug(
          'ai',
          `<- HTTP ${response.status} ${endpoint} (${elapsedMs}ms) [failed to read body: ${readErr?.message || String(readErr)}]`
        );
      }

      serverLogger.debug(
        'ai',
        `<- HTTP ${response.status} ${endpoint} (${elapsedMs}ms)`,
        rawResponseText || '(empty body)'
      );

      if (!response.ok) {
        throw new ProviderError(
          `HTTP ${response.status}${rawResponseText ? `: ${rawResponseText.slice(0, 200)}` : ''}`,
          { statusCode: response.status, isNetworkOrTimeout: false }
        );
      }

      let payload: any;
      try {
        payload = JSON.parse(rawResponseText);
      } catch (err: any) {
        throw new ProviderError(`Invalid HTTP JSON body: ${err?.message || String(err)}`);
      }

      const content = payload?.choices?.[0]?.message?.content;
      return parseExcerptJsonResponse(content);
    } catch (err: any) {
      const elapsedMs = Math.max(0, this.now() - startedAt);
      if (err instanceof ProviderError) {
        throw err;
      }
      const abortReason = controller.signal.aborted ? controller.signal.reason : undefined;
      const msg =
        abortReason instanceof Error
          ? abortReason.message
          : typeof abortReason === 'string' && abortReason
            ? abortReason
            : err?.message || String(err);
      const code = err?.code || err?.cause?.code || '';
      const isNetwork =
        controller.signal.aborted ||
        err?.name === 'AbortError' ||
        code === 'ECONNREFUSED' ||
        code === 'ETIMEDOUT' ||
        code === 'EHOSTUNREACH' ||
        code === 'ENOTFOUND' ||
        /timeout|timed out|abort|fetch failed|econnrefused|etimedout|network/i.test(msg);

      serverLogger.debug(
        'ai',
        `<- ERROR ${endpoint} (${elapsedMs}ms): ${msg}`,
        {
          name: err?.name,
          code: code || undefined,
          aborted: controller.signal.aborted,
          timeoutMs: effectiveTimeoutMs,
          cause: err?.cause ? String(err.cause) : undefined,
        }
      );

      throw new ProviderError(msg, { isNetworkOrTimeout: isNetwork });
    } finally {
      clearTimeout(totalTimer);
    }
  }

  /**
   * Tests connectivity against either primary or fallback provider (using optional unsaved form overrides,
   * while falling back to stored apiKey in server-config.json if omitted).
   */
  public async testProvider(
    target: 'primary' | 'fallback',
    overrideConfig?: Partial<AiProviderConfig>
  ): Promise<AiTestResponse> {
    const saved = this.configService.getAiConfig();
    const base = target === 'primary' ? saved.primary : saved.fallback;
    const effective: AiProviderConfig = {
      ...base,
      ...(overrideConfig || {}),
      enabled: true,
      apiKey:
        overrideConfig && typeof overrideConfig.apiKey === 'string' && overrideConfig.apiKey.trim()
          ? overrideConfig.apiKey.trim()
          : base.apiKey || '',
    };

    if (!effective.baseUrl || !effective.baseUrl.trim()) {
      return { ok: false, error: 'Base URL is required.' };
    }
    if (!effective.model || !effective.model.trim()) {
      return { ok: false, error: 'Model name is required.' };
    }

    const start = this.now();
    try {
      await this.callChatCompletions(
        effective,
        'Respond strictly with the JSON object {"excerpt": "ok"}.'
      );
      if (target === 'primary') {
        this.resetPrimaryCooldown();
      }
      return { ok: true, latencyMs: Math.max(0, this.now() - start) };
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  /**
   * Error-driven router: attempts primary first, falling back to fallback on error/cooldown/maxInputChars,
   * while strictly enforcing the .zenc local-only privacy invariant.
   */
  public async generateExcerptForText(
    noteText: string,
    opts: { isEncrypted?: boolean; config?: AiConfig } = {}
  ): Promise<{ excerpt: string; providerUsed: 'primary' | 'fallback'; isLocalProvider: boolean }> {
    const aiCfg = opts.config ?? this.configService.getAiConfig();
    const isEncrypted = Boolean(opts.isEncrypted);

    const primaryConfigured = this.isProviderConfigured(aiCfg.primary);
    const fallbackConfigured = this.isProviderConfigured(aiCfg.fallback);

    if (isEncrypted) {
      const hasLocalProvider =
        (primaryConfigured && aiCfg.primary.isLocal) ||
        (fallbackConfigured && aiCfg.fallback.isLocal);
      if (!hasLocalProvider) {
        throw new Error(
          'Encrypted (.zenc) notes can only be processed by a local AI provider (isLocal: true).'
        );
      }
    }

    let primaryError: string | null = null;
    const maxChars =
      typeof aiCfg.primary.maxInputChars === 'number' && aiCfg.primary.maxInputChars > 0
        ? aiCfg.primary.maxInputChars
        : Infinity;

    const canAttemptPrimary =
      primaryConfigured &&
      (!isEncrypted || aiCfg.primary.isLocal) &&
      !this.isPrimaryInCooldown() &&
      noteText.length <= maxChars;

    if (canAttemptPrimary) {
      try {
        const excerpt = await this.callChatCompletions(aiCfg.primary, noteText);
        return { excerpt, providerUsed: 'primary', isLocalProvider: aiCfg.primary.isLocal };
      } catch (err: any) {
        primaryError = err?.message || String(err);
        if (err instanceof ProviderError && err.isNetworkOrTimeout) {
          this.primaryCooldownUntil = this.now() + this.primaryCooldownMs;
          serverLogger.warn(
            'ai',
            `Primary AI provider unreachable (${primaryError}); entering 5-minute cooldown.`
          );
        } else {
          serverLogger.warn('ai', `Primary AI provider failed (${primaryError}); checking fallback.`);
        }
      }
    } else if (primaryConfigured && noteText.length > maxChars) {
      primaryError = `Note length (${noteText.length}) exceeds primary maxInputChars (${maxChars})`;
    } else if (primaryConfigured && this.isPrimaryInCooldown()) {
      primaryError = 'Primary AI provider is in cooldown';
    }

    // Fallback check
    if (!fallbackConfigured) {
      throw new Error(primaryError || 'No AI provider is enabled and configured.');
    }

    if (isEncrypted && !aiCfg.fallback.isLocal) {
      throw new Error(
        `Encrypted (.zenc) note aborted: primary local provider failed (${primaryError || 'unavailable'}) and fallback provider is not local.`
      );
    }

    const excerpt = await this.callChatCompletions(aiCfg.fallback, noteText);
    return { excerpt, providerUsed: 'fallback', isLocalProvider: aiCfg.fallback.isLocal };
  }

  /**
   * Generates an excerpt for a vault note and atomically saves it to its YAML frontmatter `excerpt`.
   */
  public async generateAndSaveExcerpt(relPath: string): Promise<AiGenerateExcerptResponse> {
    const aiCfg = this.configService.getAiConfig();
    if (!aiCfg.enabled) {
      return { ok: false, error: 'AI excerpt generation is disabled.' };
    }

    let note: NoteData;
    try {
      note = this.vaultService.getNote(relPath);
    } catch (err: any) {
      return { ok: false, error: err?.message || `Note not found: ${relPath}` };
    }

    const isEncrypted = this.isEncryptedNotePath(note.path);
    const bodyText = (note.body || '').trim();
    if (!bodyText) {
      return { ok: false, error: 'Note body is empty.' };
    }

    try {
      const { excerpt, providerUsed } = await this.generateExcerptForText(bodyText, {
        isEncrypted,
        config: aiCfg,
      });

      const updatedProps: FrontmatterProperty[] = [...(note.properties || [])];
      const existingIdx = updatedProps.findIndex((p) => p.key.toLowerCase() === 'excerpt');
      if (existingIdx >= 0) {
        updatedProps[existingIdx] = {
          ...updatedProps[existingIdx],
          type: 'text',
          value: excerpt,
        };
      } else {
        updatedProps.push({
          key: 'excerpt',
          type: 'text',
          value: excerpt,
        });
      }

      this.vaultService.saveNote(note.path, {
        body: note.body,
        properties: updatedProps,
        forceOverwrite: true,
      });
      this.vaultService.notifyChange(note.path, false);
      this.failedPaths.delete(note.path);

      return { ok: true, excerpt, providerUsed };
    } catch (err: any) {
      const message = err?.message || String(err);
      serverLogger.warn('ai', `Failed to generate excerpt for ${note.path}: ${message}`);
      return { ok: false, error: message };
    }
  }

  /**
   * Virtual Idle-Queue eligibility filter evaluated purely from VaultService's in-memory index.
   */
  public getEligibleIdleNotes(referenceTime?: number): NoteData[] {
    const aiCfg = this.configService.getAiConfig();
    if (!aiCfg.enabled) return [];

    const hasLocalProvider =
      (this.isProviderConfigured(aiCfg.primary) && aiCfg.primary.isLocal) ||
      (this.isProviderConfigured(aiCfg.fallback) && aiCfg.fallback.isLocal);
    const hasAnyProvider =
      this.isProviderConfigured(aiCfg.primary) || this.isProviderConfigured(aiCfg.fallback);
    if (!hasAnyProvider) return [];

    const nowMs = referenceTime ?? this.now();
    const notes = this.vaultService.getIndexedNotes();
    const eligible: NoteData[] = [];

    for (const note of notes) {
      const p = note.path;
      // Only .md notes (exclude .base, .canvas, attachments)
      if (!p.toLowerCase().endsWith('.md')) continue;
      // Skip already failed paths until modified
      if (this.failedPaths.has(p)) continue;
      // Skip if excerpt already present
      const existingExcerpt = String(note.frontmatter?.excerpt ?? '').trim();
      if (existingExcerpt.length > 0) continue;
      // Skip templates
      if (note.isTemplate || note.frontmatter?.isTemplate === true || note.frontmatter?.isTemplate === 'true') {
        continue;
      }
      // Skip short notes (< 120 trimmed body chars)
      if ((note.body || '').trim().length < this.minBodyChars) continue;
      // Skip recently modified notes (< 15 min) to avoid 409 conflicts with offline clients
      if (nowMs - (note.updatedAt || 0) < this.recentModificationGuardMs) continue;
      // Skip encrypted (.zenc) notes unless a local provider is enabled
      if (this.isEncryptedNotePath(p) && !hasLocalProvider) continue;

      eligible.push(note);
    }

    return eligible;
  }

  /**
   * Called whenever WebSocket client count changes (on connect / close) or AI config is enabled.
   */
  public onClientsChanged(connectedClientCount: number): void {
    if (connectedClientCount > 0) {
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
      if (this.workerRunning) {
        this.abortRequested = true;
      }
      return;
    }

    const aiCfg = this.configService.getAiConfig();
    if (!aiCfg.enabled) {
      this.stopIdleWorker();
      return;
    }

    if (this.workerRunning || this.idleTimer) return;

    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.getConnectedClientCount() === 0) {
        void this.runIdleQueue();
      }
    }, this.idleDebounceMs);
  }

  public stopIdleWorker(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.abortRequested = true;
  }

  private sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Processes eligible notes sequentially while wss.clients.size === 0.
   * Aborts immediately if any client reconnects, throttles per provider type,
   * and creates a single bundled Git commit when finished.
   */
  public async runIdleQueue(): Promise<{ processed: number; failed: number; aborted: boolean }> {
    if (this.workerRunning) {
      return { processed: 0, failed: 0, aborted: false };
    }
    const aiCfg = this.configService.getAiConfig();
    if (!aiCfg.enabled) {
      return { processed: 0, failed: 0, aborted: false };
    }

    this.workerRunning = true;
    this.abortRequested = false;
    let processed = 0;
    let failed = 0;
    let aborted = false;

    try {
      const queue = this.getEligibleIdleNotes();
      if (queue.length === 0) {
        return { processed: 0, failed: 0, aborted: false };
      }

      serverLogger.info('ai', `Starting idle excerpt queue for ${queue.length} eligible note(s).`);

      for (let i = 0; i < queue.length; i++) {
        if (this.abortRequested || this.getConnectedClientCount() > 0) {
          aborted = true;
          serverLogger.info('ai', 'Client connected; aborting idle excerpt queue.');
          break;
        }

        const note = queue[i];
        const latestCfg = this.configService.getAiConfig();
        if (!latestCfg.enabled) {
          aborted = true;
          break;
        }

        const isEncrypted = this.isEncryptedNotePath(note.path);
        try {
          const { excerpt, isLocalProvider } = await this.generateExcerptForText(
            (note.body || '').trim(),
            { isEncrypted, config: latestCfg }
          );

          // Re-check before writing if client connected mid-request
          if (this.abortRequested || this.getConnectedClientCount() > 0) {
            aborted = true;
            break;
          }

          const fresh = this.vaultService.getNoteOrNull(note.path);
          if (fresh) {
            const updatedProps: FrontmatterProperty[] = [...(fresh.properties || [])];
            const existingIdx = updatedProps.findIndex((p) => p.key.toLowerCase() === 'excerpt');
            if (existingIdx >= 0) {
              updatedProps[existingIdx] = {
                ...updatedProps[existingIdx],
                type: 'text',
                value: excerpt,
              };
            } else {
              updatedProps.push({ key: 'excerpt', type: 'text', value: excerpt });
            }
            this.vaultService.saveNote(fresh.path, {
              body: fresh.body,
              properties: updatedProps,
              forceOverwrite: true,
            });
            this.vaultService.notifyChange(fresh.path, false);
            processed += 1;
          }

          // Throttle before next item if there are more items
          if (i < queue.length - 1 && !this.abortRequested && this.getConnectedClientCount() === 0) {
            await this.sleep(isLocalProvider ? this.localThrottleMs : this.cloudThrottleMs);
          }
        } catch (err: any) {
          failed += 1;
          this.failedPaths.add(note.path);
          serverLogger.warn(
            'ai',
            `Idle excerpt generation failed for "${note.path}": ${err?.message || String(err)}`
          );
        }
      }

      if (processed > 0 && this.gitService) {
        const gitCfg = this.configService.getGitConfig();
        if (gitCfg.enabled) {
          try {
            await this.gitService.commit('chore(ai): generate excerpts');
          } catch (err: any) {
            serverLogger.warn('ai', `Failed to commit AI excerpts: ${err?.message || String(err)}`);
          }
        }
      }

      return { processed, failed, aborted };
    } finally {
      this.workerRunning = false;
    }
  }
}
