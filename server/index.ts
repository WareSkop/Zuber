import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import express from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import multer from 'multer';
import { ZipArchive } from 'archiver';
import { WebSocketServer, WebSocket } from 'ws';
import {
  COOKIE_NAME,
  createSessionToken,
  extractTokenFromRequest,
  requireAuth,
  verifySessionToken,
} from './auth';
import { configService } from './configService';
import { rateLimiter } from './rateLimiter';
import { ensureTlsCredentials, getLocalIpAddresses } from './tls';
import { VaultService } from './vaultService';
import { GitService } from './gitService';
import { EmailService } from './emailService';
import { AiService } from './aiService';
import { serverLogger } from './logger';
import { checkUrlEmbeddable } from './linkEmbedCheck';
import {
  extractWebUrl,
  fetchExternalPdfStream,
  MAX_PROXY_PDF_BYTES,
  WebReaderError,
} from './webReaderService';
import type { LogLevel } from '../shared/types';
import { getAttachmentKind } from '../shared/markdownUtils';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const PORT = Number(process.env.PORT || 3443);
const ENABLE_HTTPS = (process.env.ENABLE_HTTPS ?? 'true').toLowerCase() !== 'false';
const TRUST_PROXY = (process.env.TRUST_PROXY ?? 'true').toLowerCase() !== 'false';
const VAULT_PATH = path.resolve(ROOT_DIR, process.env.VAULT_DIR || process.env.VAULT_PATH || './vault');
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 100);

function hasTraversalSegments(inputPath: string): boolean {
  if (!inputPath) return false;
  const normalized = inputPath.replace(/\\/g, '/');
  const segments = normalized.split('/');
  return segments.some((segment) => segment === '..');
}

export function createApp(
  vaultService: VaultService,
  gitService?: GitService,
  emailService?: EmailService,
  aiService?: AiService
) {
  const actualGitService = gitService || new GitService(vaultService.getVaultDir(), configService);
  const actualEmailService = emailService || new EmailService(vaultService, configService);
  const actualAiService = aiService || new AiService(configService, vaultService, actualGitService);
  const app = express();

  if (TRUST_PROXY) {
    app.set('trust proxy', 1);
  }

  // --- HTTP Security Headers ---
  app.use((_req, res, next) => {
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=(self)');
    next();
  });

  // --- Configurable CORS ---
  const allowedOriginsEnv = process.env.ALLOWED_ORIGINS;
  const allowedOrigins = allowedOriginsEnv
    ? allowedOriginsEnv.split(',').map((o) => o.trim()).filter(Boolean)
    : null;

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || !allowedOrigins || allowedOrigins.length === 0) {
          return callback(null, true);
        }
        if (allowedOrigins.includes(origin)) {
          return callback(null, true);
        }
        return callback(new Error('Nicht erlaubter CORS-Origin'));
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
    })
  );

  app.use(express.json({ limit: '15mb' }));
  app.use(cookieParser());

  // --- General API Rate Limiting (600 requests/minute/IP) ---
  app.use('/api', rateLimiter.apiRateLimitMiddleware);

  // --- Server Time Header on all API Responses (Clock Drift Normalization) ---
  app.use('/api', (_req, res, next) => {
    res.setHeader('X-Server-Time', String(Date.now()));
    next();
  });

  // --- Public Static Files (PWA Manifest, Service Worker & Icons before Auth) ---
  const publicDir = path.join(ROOT_DIR, 'public');
  if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir));
  }
  const distDir = path.join(ROOT_DIR, 'dist');
  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
  }

  // --- Web Share Target Fallback (in case Service Worker is bypassed or inactive) ---
  app.all('/share-target', (_req, res) => {
    res.redirect(303, '/?incoming_share=1');
  });

  const isRequestSecure = (req: express.Request): boolean => {
    return ENABLE_HTTPS || req.secure || req.headers['x-forwarded-proto'] === 'https';
  };

  // --- Auth Endpoints ---
  app.get('/api/auth/status', (req, res) => {
    const authRequired = configService.isAuthRequired();
    const token = extractTokenFromRequest(req);
    const authenticated = !authRequired || verifySessionToken(token);
    res.json({
      authenticated,
      authRequired,
      https: isRequestSecure(req),
      vaultPath: vaultService.getVaultDir(),
      serverTime: Date.now(),
    });
  });

  app.post('/api/auth/login', (req, res) => {
    const ip = rateLimiter.getClientIp(req);
    const check = rateLimiter.checkLoginAllowed(ip);
    if (!check.allowed) {
      if (check.retryAfterSeconds) {
        res.setHeader('Retry-After', String(check.retryAfterSeconds));
      }
      res.status(429).json({ error: 'Zu viele Anmeldeversuche. Bitte in 15 Minuten erneut versuchen.' });
      return;
    }

    const { password } = req.body as { password?: string };

    if (!configService.verifyPassword(password || '')) {
      rateLimiter.recordLoginFailure(ip);
      res.status(401).json({ error: 'Ungültiges Passwort.' });
      return;
    }

    rateLimiter.recordLoginSuccess(ip);
    const token = createSessionToken();
    res.cookie(COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: isRequestSecure(req),
      maxAge: 1000 * 60 * 60 * 24 * 30,
    });

    res.json({
      authenticated: true,
      token,
    });
  });

  app.post('/api/auth/logout', requireAuth, (req, res) => {
    const { revokeAll } = req.body as { revokeAll?: boolean };
    if (revokeAll) {
      configService.revokeAllSessions();
    }
    res.clearCookie(COOKIE_NAME);
    res.json({ authenticated: false, revokedAll: Boolean(revokeAll) });
  });

  // --- Security Settings Endpoints ---
  app.get('/api/settings/security', requireAuth, (_req, res) => {
    res.json({
      authEnabled: configService.isAuthRequired(),
      forceAuth: configService.isForceAuthActive(),
    });
  });

  app.get('/api/config', requireAuth, (_req, res) => {
    res.json({
      authEnabled: configService.isAuthRequired(),
      forceAuth: configService.isForceAuthActive(),
      git: configService.getMaskedGitConfig(),
      email: configService.getMaskedEmailConfig(),
      ai: configService.getMaskedAiConfig(),
      logLevel: configService.getLogLevel(),
    });
  });

  app.post('/api/config', requireAuth, (req, res) => {
    try {
      const body = (req.body || {}) as { ai?: Record<string, unknown> };
      if (body.ai && typeof body.ai === 'object') {
        configService.updateAiConfig(body.ai as any);
        actualAiService.resetPrimaryCooldown();
      }
      res.json({
        authEnabled: configService.isAuthRequired(),
        forceAuth: configService.isForceAuthActive(),
        git: configService.getMaskedGitConfig(),
        email: configService.getMaskedEmailConfig(),
        ai: configService.getMaskedAiConfig(),
        logLevel: configService.getLogLevel(),
      });
    } catch (err: unknown) {
      res.status(400).json({ error: (err as Error).message || 'Failed to save config' });
    }
  });

  // --- AI Endpoints ---
  app.post('/api/ai/test', requireAuth, async (req, res) => {
    try {
      const { target, config } = (req.body || {}) as {
        target?: 'primary' | 'fallback';
        config?: Record<string, unknown>;
      };
      if (target !== 'primary' && target !== 'fallback') {
        res.status(400).json({ ok: false, error: 'Invalid target: expected "primary" or "fallback".' });
        return;
      }
      const result = await actualAiService.testProvider(target, config as any);
      res.json(result);
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: (err as Error).message || 'AI test failed' });
    }
  });

  app.post('/api/ai/generate-excerpt', requireAuth, async (req, res) => {
    try {
      const { path: notePath } = (req.body || {}) as { path?: string };
      if (!notePath || typeof notePath !== 'string' || hasTraversalSegments(notePath)) {
        res.status(400).json({ ok: false, error: 'Invalid note path.' });
        return;
      }
      const result = await actualAiService.generateAndSaveExcerpt(notePath);
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }
      res.json(result);
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: (err as Error).message || 'Excerpt generation failed' });
    }
  });

  // --- Email (SMTP & IMAP) Endpoints ---
  app.get('/api/email/status', requireAuth, (_req, res) => {
    res.json(configService.getMaskedEmailConfig());
  });

  app.post('/api/email/config', requireAuth, (req, res) => {
    try {
      const updated = configService.updateEmailConfig(req.body || {});
      actualEmailService.startPolling();
      res.json(updated);
    } catch (err: unknown) {
      res.status(400).json({ error: (err as Error).message || 'Failed to save email settings' });
    }
  });

  app.post('/api/email/test-smtp', requireAuth, async (req, res) => {
    try {
      const { to, smtp } = (req.body || {}) as { to?: string; smtp?: Record<string, unknown> };
      const result = await actualEmailService.testSmtp({ to, smtp: smtp as any });
      res.json(result);
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: (err as Error).message || 'SMTP test failed' });
    }
  });

  app.post('/api/email/test-imap', requireAuth, async (req, res) => {
    try {
      const { imap } = (req.body || {}) as { imap?: Record<string, unknown> };
      const result = await actualEmailService.testImap(imap as any);
      res.json(result);
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: (err as Error).message || 'IMAP test failed' });
    }
  });

  app.post('/api/email/poll-now', requireAuth, async (_req, res) => {
    try {
      const result = await actualEmailService.pollImapOnce();
      res.json({ ok: true, ...result, status: configService.getMaskedEmailConfig() });
    } catch (err: unknown) {
      res.status(500).json({
        ok: false,
        error: (err as Error).message || 'IMAP poll failed',
        status: configService.getMaskedEmailConfig(),
      });
    }
  });

  const emailPdfUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
  });

  app.post('/api/email/send-note', requireAuth, emailPdfUpload.single('pdf'), async (req, res) => {
    try {
      const body = req.body || {};
      const notePath = String(body.notePath || '').trim();
      const to = String(body.to || '').trim();
      const subject = body.subject ? String(body.subject) : undefined;
      const message = body.message ? String(body.message) : undefined;
      const format = body.format === 'pdf' ? 'pdf' : 'md';

      if (!notePath || hasTraversalSegments(notePath)) {
        res.status(400).json({ error: 'Invalid notePath' });
        return;
      }

      let pdfBase64 = typeof body.pdfBase64 === 'string' ? body.pdfBase64 : undefined;
      if (!pdfBase64 && req.file?.buffer) {
        pdfBase64 = req.file.buffer.toString('base64');
      }

      const result = await actualEmailService.sendNote({
        notePath,
        to,
        subject,
        message,
        format,
        pdfBase64,
      });
      res.json(result);
    } catch (err: unknown) {
      res.status(500).json({ ok: false, error: (err as Error).message || 'Failed to send email' });
    }
  });

  app.post('/api/settings/security', requireAuth, (req, res) => {
    try {
      const { currentPassword, authEnabled, newPassword } = req.body as {
        currentPassword?: string;
        authEnabled: boolean;
        newPassword?: string;
      };

      if (configService.isAuthRequired()) {
        if (!currentPassword || !configService.verifyPassword(currentPassword)) {
          res.status(401).json({ error: 'Aktuelles Passwort ist ungültig.' });
          return;
        }
      }

      configService.updateSecurity(authEnabled, newPassword);
      const token = createSessionToken();
      if (configService.isAuthRequired()) {
        res.cookie(COOKIE_NAME, token, {
          httpOnly: true,
          sameSite: 'lax',
          secure: isRequestSecure(req),
          maxAge: 1000 * 60 * 60 * 24 * 30,
        });
      }
      res.json({ ok: true, authEnabled: configService.isAuthRequired(), token });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // --- Sync Endpoints ---
  app.get('/api/vault/sync-manifest', requireAuth, (_req, res) => {
    try {
      const manifest = vaultService.getSyncManifest();
      res.json(manifest);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/vault/notes-batch', requireAuth, (req, res) => {
    try {
      const { paths } = req.body as { paths?: string[] };
      if (!Array.isArray(paths)) {
        res.status(400).json({ error: 'paths array erforderlich.' });
        return;
      }
      const notes = vaultService.getNotesBatch(paths);
      res.json({ notes });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // --- Vault Endpoints ---
  app.get('/api/vault/tree', requireAuth, (_req, res) => {
    try {
      const tree = vaultService.getFileTree();
      const files = vaultService.getAllFiles();
      const canvasMeta = vaultService.getCanvasTreeMetadata();
      const externalLinks = vaultService.getExternalLinks();
      res.json({ tree, files, canvasMeta, externalLinks });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/vault/external-links', requireAuth, (_req, res) => {
    try {
      res.json({ externalLinks: vaultService.getExternalLinks() });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/vault/overview', requireAuth, (_req, res) => {
    try {
      res.json(vaultService.getVaultOverview());
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/vault/note', requireAuth, (req, res) => {
    try {
      const notePath = String(req.query.path || '');
      if (!notePath) {
        res.status(400).json({ error: 'Pfad fehlt.' });
        return;
      }
      const note = vaultService.getNote(notePath);
      res.json(note);
    } catch (err) {
      res.status(404).json({ error: (err as Error).message });
    }
  });

  app.post('/api/vault/note', requireAuth, (req, res) => {
    try {
      const { path: notePath, content, properties, body, baseMtime, expectedHash, forceOverwrite, rawContent } = req.body as {
        path?: string;
        content?: string;
        properties?: any[];
        body?: string;
        baseMtime?: number;
        expectedHash?: string;
        forceOverwrite?: boolean;
        rawContent?: string;
      };
      if (!notePath) {
        res.status(400).json({ error: 'Pfad fehlt.' });
        return;
      }

      const note = vaultService.saveNote(notePath, {
        content,
        properties,
        body,
        rawContent,
        baseMtime,
        expectedHash,
        forceOverwrite,
      });
      serverLogger.info('vault', `Saved note "${notePath}" (mtime=${note.updatedAt}, hash=${note.contentHash?.slice(0, 8) || 'n/a'})`);
      res.json(note);
    } catch (err: any) {
      if (err?.statusCode === 409 && err?.serverNote) {
        serverLogger.warn(
          'vault',
          `Conflict detected on "${req.body?.path}": expectedHash=${req.body?.expectedHash?.slice(0, 8) || 'none'} vs serverHash=${err.serverHash?.slice(0, 8) || 'n/a'}`
        );
        res.status(409).json({
          error: 'Conflict',
          message: 'Die Notiz wurde zwischenzeitlich auf dem Server geändert.',
          serverNote: err.serverNote,
          serverUpdatedAt: err.serverUpdatedAt ?? err.serverNote.updatedAt,
          serverHash: err.serverHash ?? err.serverNote.contentHash,
        });
        return;
      }
      res.status(500).json({ error: (err as Error).message });
    }
  });

  const handleDeleteEntry = (req: any, res: any) => {
    try {
      const rawPath = String(req.query.path || '');
      if (!rawPath) {
        res.status(400).json({ error: 'Pfad fehlt.' });
        return;
      }
      let filePath = rawPath;
      try {
        filePath = decodeURIComponent(rawPath);
      } catch {
        // keep raw
      }
      vaultService.deleteEntry(filePath);
      res.json({ ok: true, path: filePath });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  };

  app.delete('/api/vault/entry', requireAuth, handleDeleteEntry);
  app.delete('/api/vault/file', requireAuth, handleDeleteEntry);

  app.post('/api/vault/copy', requireAuth, (req, res) => {
    try {
      const { sourcePath, targetPath } = req.body as { sourcePath?: string; targetPath?: string };
      if (!sourcePath) {
        res.status(400).json({ error: 'sourcePath ist erforderlich.' });
        return;
      }
      const result = vaultService.copyEntry(sourcePath, targetPath);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/vault/rename', requireAuth, (req, res) => {
    try {
      const { oldPath, newPath } = req.body as { oldPath?: string; newPath?: string };
      if (!oldPath || !newPath) {
        res.status(400).json({ error: 'oldPath und newPath sind erforderlich.' });
        return;
      }
      const result = vaultService.renameFile(oldPath, newPath);
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/vault/move-batch', requireAuth, (req, res) => {
    try {
      let moves: Array<{ oldPath: string; newPath: string }> = [];
      if (Array.isArray(req.body.moves)) {
        moves = req.body.moves;
      } else if (Array.isArray(req.body.sources) && typeof req.body.targetFolder === 'string') {
        const targetFolder = req.body.targetFolder.trim().replace(/^[/\\]+/, '').replace(/\\/g, '/');
        moves = req.body.sources.map((src: string) => {
          const fileName = src.split('/').pop() || '';
          const newPath = targetFolder ? `${targetFolder}/${fileName}` : fileName;
          return { oldPath: src, newPath };
        });
      } else {
        res.status(400).json({ error: 'moves Array oder sources + targetFolder erforderlich.' });
        return;
      }

      if (moves.length === 0) {
        res.json({ ok: true, results: [] });
        return;
      }

      const result = vaultService.moveBatch(moves);
      res.json({ ok: true, results: result.results });
    } catch (err) {
      console.error('[move-batch] Error:', err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/vault/folder', requireAuth, (req, res) => {
    try {
      const { path: folderPath } = req.body as { path?: string };
      if (!folderPath) {
        res.status(400).json({ error: 'Pfad fehlt.' });
        return;
      }
      vaultService.createFolder(folderPath);
      res.json({ ok: true, path: folderPath });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/vault/graph', requireAuth, (_req, res) => {
    try {
      const graph = vaultService.buildGraph();
      res.json(graph);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/vault/backlinks', requireAuth, (req, res) => {
    try {
      const targetPath = String(req.query.path || '');
      if (!targetPath) {
        res.status(400).json({ error: 'path Query-Parameter fehlt.' });
        return;
      }
      const backlinks = vaultService.getBacklinks(targetPath);
      res.json(backlinks);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.get('/api/vault/search', requireAuth, (req, res) => {
    try {
      const q = String(req.query.q || '');
      const tag = req.query.tag ? String(req.query.tag) : undefined;
      const sort = req.query.sort === 'newest' ? 'newest' : 'relevance';
      const regex = req.query.regex === '1' || req.query.regex === 'true';
      const results = vaultService.searchVault(q, tag, sort, { regexMode: regex });
      res.json({ results });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  const handleResolveWiki = (req: express.Request, res: express.Response) => {
    try {
      const target = String(req.query.target || '');
      const from = req.query.from ? String(req.query.from) : undefined;
      if (!target) {
        res.status(400).json({ error: 'target fehlt.' });
        return;
      }
      const resolved = vaultService.resolveWikiTarget(target, from);
      const kind = resolved ? getAttachmentKind(resolved) : undefined;
      res.json({
        target,
        resolvedPath: resolved,
        path: resolved,
        exists: !!resolved,
        kind,
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  };

  app.get('/api/vault/resolve', requireAuth, handleResolveWiki);
  app.get('/api/vault/resolve-wiki', requireAuth, handleResolveWiki);

  app.get('/api/vault/folder-templates', requireAuth, (_req, res) => {
    res.json({ folderTemplates: configService.getFolderTemplates() });
  });

  app.put('/api/vault/folder-templates', requireAuth, (req, res) => {
    try {
      const { folderPath, templatePath } = (req.body || {}) as {
        folderPath?: string;
        templatePath?: string | null;
      };
      if (!folderPath || typeof folderPath !== 'string' || !folderPath.trim()) {
        res.status(400).json({ error: 'folderPath is required' });
        return;
      }
      const folderTemplates = configService.setFolderTemplate(
        folderPath,
        templatePath === undefined ? null : templatePath
      );
      res.json({ ok: true, folderTemplates });
    } catch (err: unknown) {
      res.status(400).json({ error: (err as Error).message || 'Failed to update folder template' });
    }
  });

  // Read folder encryption metadata (.zuber-lock.json) directly as raw UTF-8 JSON
  app.get('/api/vault/folder-lock', requireAuth, (req, res) => {
    try {
      const rawFolder = String(req.query.folder || '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '');
      if (!rawFolder || hasTraversalSegments(rawFolder)) {
        res.status(400).json({ error: 'Ungültiger Ordnerpfad.' });
        return;
      }
      const absLockPath = vaultService.resolveSafePath(`${rawFolder}/.zuber-lock.json`);
      if (!fs.existsSync(absLockPath)) {
        res.status(404).json({ error: 'Ordner-Sperrmetadaten nicht gefunden.' });
        return;
      }
      const rawJson = fs.readFileSync(absLockPath, 'utf-8');
      const parsed = JSON.parse(rawJson);
      res.setHeader('Cache-Control', 'no-store');
      res.json(parsed);
    } catch (err: unknown) {
      res.status(400).json({ error: (err as Error).message || 'Fehler beim Lesen der Sperrdatei.' });
    }
  });

  // Write folder encryption metadata (.zuber-lock.json) directly as raw UTF-8 JSON
  app.post('/api/vault/folder-lock', requireAuth, (req, res) => {
    try {
      const rawFolder = String(req.body?.folder || '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '');
      const metadata = req.body?.metadata;
      if (!rawFolder || hasTraversalSegments(rawFolder)) {
        res.status(400).json({ error: 'Ungültiger Ordnerpfad.' });
        return;
      }
      if (
        !metadata ||
        typeof metadata !== 'object' ||
        metadata.version !== 1 ||
        metadata.kdf !== 'PBKDF2-SHA256' ||
        typeof metadata.salt !== 'string' ||
        typeof metadata.iv !== 'string' ||
        typeof metadata.verifier !== 'string'
      ) {
        res.status(400).json({ error: 'Ungültige Sperrmetadaten.' });
        return;
      }
      const absFolder = vaultService.resolveSafePath(rawFolder);
      fs.mkdirSync(absFolder, { recursive: true });
      const lockRelPath = `${rawFolder}/.zuber-lock.json`;
      const absLockPath = vaultService.resolveSafePath(lockRelPath);
      fs.writeFileSync(absLockPath, JSON.stringify(metadata, null, 2), 'utf-8');
      vaultService.indexFile(lockRelPath);
      res.json({ ok: true, path: lockRelPath });
    } catch (err: unknown) {
      res.status(400).json({ error: (err as Error).message || 'Fehler beim Schreiben der Sperrdatei.' });
    }
  });

  // Serve embedded images/attachments from vault
  app.get('/api/vault/attachment', requireAuth, (req, res) => {
    try {
      const target = String(req.query.target || req.query.path || '');
      const from = req.query.from ? String(req.query.from) : undefined;
      if (!target) {
        res.status(400).send('Target fehlt');
        return;
      }
      const resolvedRel = vaultService.resolveWikiTarget(target, from) || target;
      const absPath = vaultService.resolveSafePath(resolvedRel);
      const ext = path.extname(absPath).toLowerCase();

      const safeInlineTypes = new Set([
        '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico',
        '.pdf',
        '.mp3', '.ogg', '.wav', '.m4a',
        '.mp4', '.webm', '.ogv',
      ]);

      if (ext === '.svg') {
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
      } else if (ext === '.pdf') {
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${path.basename(absPath)}"`);
      } else if (!safeInlineTypes.has(ext)) {
        res.setHeader('Content-Security-Policy', 'sandbox');
        res.setHeader('Content-Disposition', `attachment; filename="${path.basename(absPath)}"`);
      }

      res.sendFile(
        absPath,
        {
          cacheControl: false,
          lastModified: true,
          etag: true,
          maxAge: 0,
        },
        (err) => {
          if (err && !res.headersSent) {
            res.status(404).send('Anhang nicht gefunden');
          }
        }
      );
    } catch {
      res.status(404).send('Anhang nicht gefunden');
    }
  });

  // Binary file uploads (e.g. pasted or dropped images)
  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => {
        const folder = String(_req.query.folder || 'attachments');
        const absFolder = vaultService.resolveSafePath(folder);
        fs.mkdirSync(absFolder, { recursive: true });
        cb(null, absFolder);
      },
      filename: (req, file, cb) => {
        if (req.query.exactName === '1' || req.query.exactName === 'true') {
          const safeExact = path.basename(file.originalname || 'file').replace(/[\\/\0]/g, '_');
          cb(null, safeExact);
          return;
        }
        let ext = path.extname(file.originalname || '');
        if (!ext && file.mimetype) {
          if (file.mimetype === 'image/png') ext = '.png';
          else if (file.mimetype === 'image/jpeg' || file.mimetype === 'image/jpg') ext = '.jpg';
          else if (file.mimetype === 'image/gif') ext = '.gif';
          else if (file.mimetype === 'image/webp') ext = '.webp';
          else if (file.mimetype === 'image/svg+xml') ext = '.svg';
          else if (file.mimetype === 'application/pdf') ext = '.pdf';
          else ext = '.png';
        }
        let base = path.basename(file.originalname || 'image', ext).replace(/[^\w.-]/g, '_');
        if (!base || base === 'blob') base = 'pasted-image';
        cb(null, `${base}-${Date.now()}${ext || '.png'}`);
      },
    }),
    limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
  });

  app.post(
    '/api/vault/upload',
    requireAuth,
    upload.single('file'),
    (req, res) => {
      if (!req.file) {
        res.status(400).json({ error: 'Keine Datei hochgeladen.' });
        return;
      }
      const relPath = path.relative(vaultService.getVaultDir(), req.file.path).replace(/\\/g, '/');
      vaultService.indexFile(relPath);
      vaultService.notifyChange(relPath, true);
      serverLogger.info('vault', `Uploaded attachment "${req.file.originalname}" (${req.file.size} bytes) -> "${relPath}"`);
      const wikiEmbed = `![[${relPath}]]`;
      res.json({
        ok: true,
        path: relPath,
        name: req.file.filename,
        originalName: req.file.originalname,
        size: req.file.size,
        wikiEmbed,
      });
    }
  );

  // Multi-file and directory upload preserving relative structures
  const uploadMulti = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => {
        cb(null, os.tmpdir());
      },
      filename: (_req, file, cb) => {
        const unique = `${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
        cb(null, `upload-${unique}-${path.basename(file.originalname).replace(/[^\w.-]/g, '_')}`);
      },
    }),
    limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
  });

  app.post(
    '/api/vault/upload-entries',
    requireAuth,
    uploadMulti.array('files'),
    async (req, res) => {
      const files = (req.files as Express.Multer.File[]) || [];
      try {
        if (!files || files.length === 0) {
          res.status(400).json({ error: 'Keine Dateien hochgeladen.' });
          return;
        }

        const targetFolder = String(req.body.targetFolder || '').trim().replace(/\\/g, '/');
        if (hasTraversalSegments(targetFolder) || path.isAbsolute(targetFolder) || targetFolder.startsWith('/')) {
          for (const f of files) await fs.promises.unlink(f.path).catch(() => {});
          res.status(400).json({ error: 'Ungültiger Zielordner (Path Traversal nicht erlaubt).' });
          return;
        }

        let relativePaths: string[] = [];
        if (typeof req.body.paths === 'string') {
          try {
            const parsed = JSON.parse(req.body.paths);
            if (Array.isArray(parsed)) relativePaths = parsed;
            else relativePaths = [req.body.paths];
          } catch {
            relativePaths = [req.body.paths];
          }
        } else if (Array.isArray(req.body.paths)) {
          relativePaths = req.body.paths;
        }

        const uploadedPaths: string[] = [];
        const vaultDir = vaultService.getVaultDir();

        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          const rawRel = (relativePaths[i] || file.originalname || '').replace(/\\/g, '/');

          if (hasTraversalSegments(rawRel) || path.isAbsolute(rawRel) || rawRel.startsWith('/')) {
            for (const f of files) await fs.promises.unlink(f.path).catch(() => {});
            res.status(400).json({ error: `Ungültiger Dateipfad: "${rawRel}" enthält ungültige Segmente.` });
            return;
          }

          const combinedRel = targetFolder ? `${targetFolder}/${rawRel}`.replace(/\/+/g, '/') : rawRel;
          const destAbsPath = vaultService.resolveSafePath(combinedRel);

          if (!destAbsPath.startsWith(vaultDir + path.sep)) {
            for (const f of files) await fs.promises.unlink(f.path).catch(() => {});
            res.status(400).json({ error: 'Dateipfad liegt außerhalb des Vaults.' });
            return;
          }

          const destDir = path.dirname(destAbsPath);
          await fs.promises.mkdir(destDir, { recursive: true });
          await fs.promises.copyFile(file.path, destAbsPath);
          await fs.promises.unlink(file.path).catch(() => {});

          vaultService.indexFile(combinedRel);
          uploadedPaths.push(combinedRel);
        }

        vaultService.invalidateCaches(true);
        for (const p of uploadedPaths) {
          vaultService.notifyChange(p, true);
        }

        res.json({
          success: true,
          count: uploadedPaths.length,
          paths: uploadedPaths,
        });
      } catch (err: unknown) {
        for (const f of files) await fs.promises.unlink(f.path).catch(() => {});
        console.error('[Upload Entries] Error:', err);
        res.status(500).json({ error: (err as Error).message || 'Fehler beim Hochladen der Dateien.' });
      }
    }
  );

  // Single file and folder ZIP download
  app.get('/api/vault/download', requireAuth, async (req, res) => {
    try {
      const rawPath = String(req.query.path || '').trim();
      if (hasTraversalSegments(rawPath) || path.isAbsolute(rawPath) || rawPath.startsWith('/')) {
        res.status(400).json({ error: 'Ungültiger Pfad (Path Traversal nicht erlaubt).' });
        return;
      }

      const absPath = vaultService.resolveSafePath(rawPath);
      if (!fs.existsSync(absPath)) {
        res.status(404).send('Datei oder Ordner nicht gefunden.');
        return;
      }

      const stat = await fs.promises.stat(absPath);
      if (stat.isFile()) {
        const filename = path.basename(absPath);
        res.download(absPath, filename);
        return;
      }

      if (stat.isDirectory()) {
        const folderName = path.basename(absPath) || 'vault';
        const zipFilename = `${folderName}.zip`;

        res.setHeader('Content-Type', 'application/zip');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${encodeURIComponent(zipFilename)}"; filename*=UTF-8''${encodeURIComponent(zipFilename)}`
        );

        const zip = new ZipArchive({ zlib: { level: 6 } });
        zip.on('error', (err: any) => {
          console.error('[Download ZIP] Archiver error:', err);
          if (!res.headersSent) {
            res.status(500).send('Fehler beim Erstellen der ZIP-Datei.');
          }
        });

        zip.pipe(res);
        zip.directory(absPath, false, (data) => {
          const entryName = (data.name || '').replace(/\\/g, '/');
          if (
            entryName.startsWith('.') ||
            entryName.includes('/.') ||
            entryName.startsWith('node_modules/') ||
            entryName.includes('/node_modules/')
          ) {
            return false;
          }
          return data;
        });

        await zip.finalize();
        return;
      }

      res.status(400).send('Ungültiger Pfadtyp.');
    } catch (err: unknown) {
      console.error('[Download] Error:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: (err as Error).message || 'Fehler beim Download.' });
      }
    }
  });

  // Multi-select batch ZIP download
  app.post('/api/vault/download-batch', requireAuth, async (req, res) => {
    try {
      const rawPaths = req.body?.paths;
      if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
        res.status(400).json({ error: 'Keine Pfade für den Batch-Download angegeben.' });
        return;
      }

      const normalized = Array.from(
        new Set(rawPaths.map((p) => String(p ?? '').trim().replace(/\\/g, '/')))
      ).filter(Boolean);

      if (normalized.length === 0) {
        res.status(400).json({ error: 'Keine gültigen Pfade angegeben.' });
        return;
      }

      const resolvedEntries: Array<{ relPath: string; absPath: string; isDir: boolean }> = [];
      for (const relPath of normalized) {
        if (hasTraversalSegments(relPath) || path.isAbsolute(relPath) || relPath.startsWith('/')) {
          res.status(400).json({ error: 'Ungültiger Pfad (Path Traversal nicht erlaubt).' });
          return;
        }
        const absPath = vaultService.resolveSafePath(relPath);
        if (!fs.existsSync(absPath)) {
          res.status(404).json({ error: `Pfad nicht gefunden: ${relPath}` });
          return;
        }
        const stat = await fs.promises.stat(absPath);
        resolvedEntries.push({ relPath, absPath, isDir: stat.isDirectory() });
      }

      // Deduplicate children if a parent directory is also selected
      const selectedDirs = resolvedEntries
        .filter((e) => e.isDir)
        .map((e) => `${e.relPath.replace(/\/+$/, '')}/`);
      const filteredEntries = resolvedEntries.filter((entry) => {
        return !selectedDirs.some(
          (dirPrefix) => entry.relPath !== dirPrefix.slice(0, -1) && entry.relPath.startsWith(dirPrefix)
        );
      });

      const zipFilename = 'zuber-selection.zip';
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${zipFilename}"; filename*=UTF-8''${zipFilename}`
      );

      const zip = new ZipArchive({ zlib: { level: 6 } });
      zip.on('error', (err: any) => {
        console.error('[Download Batch ZIP] Archiver error:', err);
        if (!res.headersSent) {
          res.status(500).json({ error: 'Fehler beim Erstellen der ZIP-Datei.' });
        }
      });

      zip.pipe(res);

      for (const entry of filteredEntries) {
        if (entry.isDir) {
          zip.directory(entry.absPath, entry.relPath, (data) => {
            const entryName = (data.name || '').replace(/\\/g, '/');
            if (
              entryName.startsWith('.') ||
              entryName.includes('/.') ||
              entryName.startsWith('node_modules/') ||
              entryName.includes('/node_modules/')
            ) {
              return false;
            }
            return data;
          });
        } else {
          const base = path.basename(entry.relPath);
          if (!base.startsWith('.') && !entry.relPath.includes('/.')) {
            zip.file(entry.absPath, { name: entry.relPath });
          }
        }
      }

      await zip.finalize();
    } catch (err: unknown) {
      console.error('[Download Batch] Error:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: (err as Error).message || 'Fehler beim Batch-Download.' });
      }
    }
  });

  // --- Git & Remote Backup Endpoints ---
  app.get('/api/vault/git/status', requireAuth, async (_req, res) => {
    try {
      const status = await actualGitService.getStatus();
      res.json(status);
    } catch (err: unknown) {
      res.status(500).json({ error: (err as Error).message || 'Fehler beim Abrufen des Git-Status' });
    }
  });

  app.get('/api/vault/git/config', requireAuth, (_req, res) => {
    res.json(configService.getMaskedGitConfig());
  });

  app.post('/api/vault/git/config', requireAuth, async (req, res) => {
    try {
      const updated = configService.updateGitConfig(req.body || {});
      await actualGitService.syncConfig();
      res.json(updated);
    } catch (err: unknown) {
      res.status(500).json({ error: (err as Error).message || 'Fehler beim Speichern der Git-Konfiguration' });
    }
  });

  app.post('/api/vault/git/commit', requireAuth, async (req, res) => {
    try {
      const result = await actualGitService.commit(req.body?.reason);
      res.json(result);
    } catch (err: unknown) {
      res.status(500).json({ error: (err as Error).message || 'Fehler beim Erstellen des Commits' });
    }
  });

  app.post('/api/vault/git/test-remote', requireAuth, async (req, res) => {
    try {
      const remote = req.body?.remote || req.body || {};
      const fullConfig = configService.getGitConfig();
      const remoteToTest = { ...remote };
      if (!remoteToTest.token && fullConfig.remote.token) {
        remoteToTest.token = fullConfig.remote.token;
      }
      const result = await actualGitService.testRemote(remoteToTest);
      res.json(result);
    } catch (err: unknown) {
      res.status(500).json({ success: false, message: (err as Error).message || 'Verbindungstest fehlgeschlagen' });
    }
  });

  app.post('/api/vault/git/push', requireAuth, async (_req, res) => {
    try {
      const result = await actualGitService.push();
      res.json(result);
    } catch (err: unknown) {
      res.status(500).json({ success: false, message: (err as Error).message || 'Git-Push fehlgeschlagen' });
    }
  });

  app.get('/api/vault/git/file-history', requireAuth, async (req, res) => {
    try {
      const rawPath = String(req.query.path || '');
      if (!rawPath) {
        res.status(400).json({ error: 'Pfad fehlt.' });
        return;
      }
      let filePath = rawPath;
      try {
        filePath = decodeURIComponent(rawPath);
      } catch {}

      const commits = await actualGitService.getFileHistory(filePath);
      const config = configService.getGitConfig();
      const gitDir = path.join(vaultService.getVaultDir(), '.git');
      const gitEnabled = config.enabled && fs.existsSync(gitDir);

      res.json({
        path: filePath,
        gitEnabled,
        commits,
      });
    } catch (err: unknown) {
      res.status(500).json({ error: (err as Error).message || 'Fehler beim Abrufen der Versionshistorie' });
    }
  });

  app.get('/api/vault/git/file-version', requireAuth, async (req, res) => {
    try {
      const rawPath = String(req.query.path || '');
      const commitHash = String(req.query.hash || '');
      if (!rawPath || !commitHash) {
        res.status(400).json({ error: 'Pfad und Commit-Hash sind erforderlich.' });
        return;
      }
      let filePath = rawPath;
      try {
        filePath = decodeURIComponent(rawPath);
      } catch {}

      const content = await actualGitService.getFileAtCommit(filePath, commitHash);

      // Read current content on disk for diffing
      let currentContent = '';
      try {
        const absPath = vaultService.resolveSafePath(filePath);
        if (fs.existsSync(absPath)) {
          currentContent = fs.readFileSync(absPath, 'utf-8');
        }
      } catch {}

      res.json({
        path: filePath,
        hash: commitHash,
        content,
        currentContent,
      });
    } catch (err: unknown) {
      res.status(500).json({ error: (err as Error).message || 'Fehler beim Abrufen der Dateiversion' });
    }
  });

  app.post('/api/vault/git/file-restore', requireAuth, async (req, res) => {
    try {
      const { path: rawPath, hash: commitHash } = req.body || {};
      if (!rawPath || !commitHash) {
        res.status(400).json({ error: 'Pfad und Commit-Hash sind erforderlich.' });
        return;
      }
      let filePath = String(rawPath);
      try {
        filePath = decodeURIComponent(filePath);
      } catch {}

      const restoredNote = await actualGitService.restoreFileToCommit(filePath, String(commitHash), vaultService);
      serverLogger.info('vault', `Restored "${filePath}" to Git commit ${String(commitHash).slice(0, 7)}`);
      res.json({ ok: true, note: restoredNote });
    } catch (err: unknown) {
      res.status(500).json({ error: (err as Error).message || 'Fehler beim Wiederherstellen der Version' });
    }
  });

  // --- External Link Embed Pre-Check ---
  app.get('/api/link-embed-check', requireAuth, async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    if (!rawUrl) {
      res.status(400).json({ embeddable: false, reason: 'invalid-url' });
      return;
    }
    const result = await checkUrlEmbeddable(rawUrl);
    res.json(result);
  });

  // --- Web Reader Extraction & External PDF Proxy ---
  app.get('/api/web/extract', requireAuth, async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    if (!rawUrl) {
      res.status(400).json({ error: 'Missing url parameter', code: 'invalid-url' });
      return;
    }
    try {
      const result = await extractWebUrl(rawUrl);
      res.json(result);
    } catch (err) {
      if (err instanceof WebReaderError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      serverLogger.warn('web-reader', `Extraction failed for "${rawUrl}"`, String(err));
      res.status(502).json({ error: (err as Error).message || 'Web extraction failed', code: 'extract-failed' });
    }
  });

  app.get('/api/web/proxy-pdf', requireAuth, async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    if (!rawUrl) {
      res.status(400).json({ error: 'Missing url parameter', code: 'invalid-url' });
      return;
    }
    try {
      const { response, contentLength } = await fetchExternalPdfStream(rawUrl);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'inline');
      res.setHeader('Cache-Control', 'private, max-age=600');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (contentLength !== null) {
        res.setHeader('Content-Length', String(contentLength));
      }

      if (!response.body) {
        const buf = Buffer.from(await response.arrayBuffer());
        if (buf.byteLength > MAX_PROXY_PDF_BYTES) {
          res.status(413).json({ error: 'PDF exceeds 50 MB size limit', code: 'payload-too-large' });
          return;
        }
        res.send(buf);
        return;
      }

      const reader = response.body.getReader();
      let received = 0;
      let aborted = false;

      req.on('close', () => {
        if (!res.writableEnded) {
          aborted = true;
          reader.cancel().catch(() => {});
        }
      });

      while (!aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        received += value.byteLength;
        if (received > MAX_PROXY_PDF_BYTES) {
          reader.cancel().catch(() => {});
          if (!res.headersSent) {
            res.status(413).json({ error: 'PDF exceeds 50 MB size limit', code: 'payload-too-large' });
          } else {
            res.destroy();
          }
          return;
        }
        const canContinue = res.write(Buffer.from(value));
        if (!canContinue) {
          await new Promise<void>((resolve) => {
            res.once('drain', resolve);
          });
        }
      }
      if (!aborted && !res.writableEnded) {
        res.end();
      }
    } catch (err) {
      if (err instanceof WebReaderError) {
        if (!res.headersSent) {
          res.status(err.statusCode).json({ error: err.message, code: err.code });
        } else {
          res.destroy();
        }
        return;
      }
      serverLogger.warn('web-proxy-pdf', `PDF proxy failed for "${rawUrl}"`, String(err));
      if (!res.headersSent) {
        res.status(502).json({ error: (err as Error).message || 'PDF proxy failed', code: 'proxy-failed' });
      } else {
        res.destroy();
      }
    }
  });

  // --- Logs & Diagnostics Endpoints ---
  app.get('/api/logs', requireAuth, (_req, res) => {
    res.json({
      level: serverLogger.getLevel(),
      entries: serverLogger.getEntries(),
    });
  });

  app.post('/api/logs/level', requireAuth, (req, res) => {
    const { level } = req.body as { level?: LogLevel };
    if (!level || !['debug', 'info', 'warn', 'error'].includes(level)) {
      res.status(400).json({ error: 'Ungültiges Log-Level.' });
      return;
    }
    serverLogger.setLevel(level);
    res.json({ ok: true, level });
  });

  app.delete('/api/logs', requireAuth, (_req, res) => {
    serverLogger.clear();
    res.json({ ok: true });
  });

  app.post('/api/logs/client-crash', requireAuth, (req, res) => {
    const body = (req.body || {}) as {
      message?: unknown;
      stack?: unknown;
      componentStack?: unknown;
      url?: unknown;
      viewport?: unknown;
    };
    const msg = typeof body.message === 'string' ? body.message.slice(0, 500) : 'Unknown client crash';
    const stack = typeof body.stack === 'string' ? body.stack.slice(0, 1500) : '';
    const componentStack = typeof body.componentStack === 'string' ? body.componentStack.slice(0, 1500) : '';
    const viewport = typeof body.viewport === 'string' ? body.viewport.slice(0, 64) : '';

    serverLogger.error('client-crash', msg, {
      viewport,
      componentStack: componentStack || undefined,
      stack: stack || undefined,
    });
    res.json({ ok: true });
  });

  // Fallback to SPA index.html for client-side routing in production
  if (fs.existsSync(distDir)) {
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api') || req.path.startsWith('/ws')) {
        next();
        return;
      }
      if (req.path.startsWith('/assets/')) {
        res.status(404).type('text/plain').send('Asset not found');
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  return app;
}

if (process.env.NODE_ENV !== 'test') {
  const vaultService = new VaultService(VAULT_PATH);
  const gitService = new GitService(vaultService.getVaultDir(), configService);
  const emailService = new EmailService(vaultService, configService);
  const aiService = new AiService(configService, vaultService, gitService);

  // Initialize repository if enabled in config
  gitService.initIfNeeded().catch((err) => {
    console.warn('[Zuber Git] Auto-init error:', err);
  });

  // Start IMAP Mail-to-Inbox watcher if enabled
  emailService.startPolling();

  const app = createApp(vaultService, gitService, emailService, aiService);

  let server: http.Server | https.Server;
  let protocolLabel = 'http';

  if (ENABLE_HTTPS) {
    const tls = ensureTlsCredentials(ROOT_DIR);
    server = https.createServer({ key: tls.key, cert: tls.cert }, app);
    protocolLabel = 'https';
    console.log(
      `🔒 TLS/HTTPS aktiv (${tls.isSelfSigned ? 'Auto-generiertes Self-Signed Zertifikat' : 'Eigenes Zertifikat'}): ${tls.certPath}`
    );
  } else {
    server = http.createServer(app);
    protocolLabel = 'http';
    console.log(`🌐 HTTP Modus aktiv (TLS wird extern / via Reverse Proxy terminiert)`);
  }

  const wss = new WebSocketServer({ server, path: '/ws' });
  let sessionCloseTimer: NodeJS.Timeout | null = null;
  const countOpenWsClients = (exclude?: WebSocket) =>
    Array.from(wss.clients).filter((c) => c !== exclude && c.readyState === WebSocket.OPEN).length;
  aiService.setClientCountProvider(() => countOpenWsClients());

  wss.on('connection', (ws: WebSocket, req) => {
    const url = new URL(req.url || '/ws', 'http://localhost');
    const queryToken = url.searchParams.get('token');
    const cookieHeader = req.headers.cookie || '';
    const cookieMatch = cookieHeader
      .split(';')
      .map((c) => c.trim())
      .find((c) => c.startsWith(`${COOKIE_NAME}=`) || c.startsWith('knowmesh_session=') || c.startsWith('basalt_session=') || c.startsWith('obsidian_vault_session='));
    const cookieToken = cookieMatch ? decodeURIComponent(cookieMatch.split('=')[1]) : null;

    if (!verifySessionToken(queryToken || cookieToken)) {
      ws.close(4001, 'Unauthorized');
      return;
    }

    if (sessionCloseTimer) {
      clearTimeout(sessionCloseTimer);
      sessionCloseTimer = null;
    }

    aiService.onClientsChanged(countOpenWsClients());

    ws.send(
      JSON.stringify({
        type: 'connected',
        timestamp: Date.now(),
      })
    );

    ws.on('close', () => {
      const remainingOpen = countOpenWsClients(ws);
      aiService.onClientsChanged(remainingOpen);

      // Check if all clients disconnected; if so, trigger debounced session-close auto-commit & push
      const hasOpenClients = remainingOpen > 0;
      if (!hasOpenClients) {
        if (sessionCloseTimer) clearTimeout(sessionCloseTimer);
        sessionCloseTimer = setTimeout(async () => {
          const stillOpen = Array.from(wss.clients).some((c) => c.readyState === WebSocket.OPEN);
          if (!stillOpen) {
            const gitCfg = configService.getGitConfig();
            if (gitCfg.enabled && gitCfg.autoCommitOnClose) {
              try {
                const commitRes = await gitService.commit('auto: session closed');
                if (commitRes.committed && gitCfg.remote?.enabled && gitCfg.remote?.url) {
                  await gitService.push();
                }
              } catch (err) {
                console.warn('[Zuber Git] Auto-commit on session end error:', err);
              }
            }
          }
        }, 5000);
      }
    });
  });

  // Broadcast batched file watcher events to all connected WebSocket clients
  vaultService.startWatcher((batch) => {
    const hashes: Record<string, string> = {};
    for (const p of batch.paths) {
      aiService.clearFailedPath(p);
      const cachedNote = vaultService.getNoteOrNull(p);
      if (cachedNote?.contentHash) {
        hashes[p] = cachedNote.contentHash;
      }
    }
    serverLogger.debug('websocket', `Broadcasting vault:changed batch: ${batch.paths.length} paths (structural=${batch.structural})`);
    const payload = JSON.stringify({
      type: 'vault:changed',
      paths: batch.paths,
      hashes,
      structural: batch.structural,
      timestamp: Date.now(),
    });
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Zuber Server läuft auf:`);
    console.log(`   - Lokal:    ${protocolLabel}://localhost:${PORT}`);
    const localIps = getLocalIpAddresses().filter((ip) => ip !== '127.0.0.1');
    for (const ip of localIps) {
      console.log(`   - Netzwerk: ${protocolLabel}://${ip}:${PORT}`);
    }
    console.log(`📁 Vault-Verzeichnis: ${vaultService.getVaultDir()}`);
    aiService.onClientsChanged(countOpenWsClients());
  });

}
