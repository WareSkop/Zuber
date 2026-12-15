export type PropertyType = 'text' | 'list' | 'number' | 'checkbox' | 'date' | 'object';
export type AttachmentKind = 'markdown' | 'canvas' | 'base' | 'image' | 'pdf' | 'audio' | 'video' | 'other';

export type GanttLinkType = 'FS' | 'SS';

export interface GanttLink {
  target: string;      // e.g. "[[Aufgabe A]]" or "Ordner/Aufgabe A.md"
  type: GanttLinkType; // FS = Finish→Start, SS = Start→Start
  offset: number;      // Calendar days (integer, allows negative values e.g. -2)
}

export interface FrontmatterProperty {
  key: string;
  value: unknown;
  type: PropertyType;
}

export interface FileTreeNode {
  name: string;
  path: string; // relative path inside vault, e.g. "Projekte/Architektur.md"
  type: 'file' | 'folder';
  extension?: string;
  attachmentKind?: AttachmentKind;
  children?: FileTreeNode[];
  updatedAt?: number;
  mtimeMs?: number;
  isSendTarget?: boolean;
  isTemplate?: boolean;
}

export interface NoteHeading {
  level: number;
  text: string;
  line: number;
}

export interface BacklinkItem {
  sourcePath: string;
  sourceTitle: string;
  line: number;
  snippet: string;
  isUnlinked?: boolean;
}

export interface ExternalLinkRef {
  url: string;
  title?: string;
}

export interface CanvasTreeMetadata {
  canvasPath: string;
  assetsFolder: string;
  referencedFiles: string[];
  externalLinks: ExternalLinkRef[];
}

export interface AggregatedExternalLinkSource {
  path: string;
  name: string;
  title?: string;
  kind: 'markdown' | 'canvas';
}

export interface AggregatedExternalLink {
  url: string;
  title?: string;
  domain: string;
  sources: AggregatedExternalLinkSource[];
}

export interface NoteData {
  path: string;
  name: string;
  rawContent: string;
  body: string;
  frontmatter: Record<string, unknown>;
  properties: FrontmatterProperty[];
  links: string[];
  embeds: string[];
  tags: string[];
  headings: NoteHeading[];
  updatedAt: number;
  contentHash?: string;
  isSendTarget?: boolean;
  isTemplate?: boolean;
  externalLinks?: ExternalLinkRef[];
  assetsFolder?: string;
}

export interface NoteSummary {
  path: string;
  name: string;
  folder: string;
  basename?: string;
  extension?: string;
  frontmatter: Record<string, any>;
  tags: string[];
  mtime: number;
  isSendTarget?: boolean;
  isTemplate?: boolean;
}

export interface NoteSaveRequest {
  path: string;
  body: string;
  properties: FrontmatterProperty[];
  baseMtime?: number;
  expectedHash?: string;
  forceOverwrite?: boolean;
  explicitClear?: boolean;
}

export interface ConflictErrorResponse {
  error: 'Conflict';
  serverNote: NoteData;
  serverUpdatedAt?: number;
  serverHash?: string;
}

export interface SyncManifestEntry {
  path: string;
  type: 'markdown' | 'attachment';
  mtime: number;
  size: number;
  contentHash?: string;
  frontmatter?: Record<string, any>;
  tags?: string[];
}

export interface UploadResponse {
  ok: boolean;
  path: string;
  name: string;
  originalName: string;
  size: number;
  wikiEmbed: string;
}

export interface SecuritySettingsResponse {
  authEnabled: boolean;
}

export interface UpdateSecurityRequest {
  currentPassword?: string;
  authEnabled: boolean;
  newPassword?: string;
}

export interface VaultProfile {
  id: string;
  name: string;
  serverUrl: string;
  token?: string;
}

export interface GraphNode {
  id: string;
  label: string;
  path?: string;
  type: 'note' | 'tag' | 'unresolved' | 'canvas';
  kind?: AttachmentKind;
  folder?: string;
  degree: number;
  tags?: string[];
}

export interface GraphEdge {
  source: string;
  target: string;
  type: 'wikilink' | 'tag';
}

export interface GraphData {
  nodes: GraphNode[];
  edges: GraphEdge[];
  tags: { tag: string; count: number }[];
}

export interface WsEventMessage {
  type: 'vault:changed' | 'file:updated' | 'file:Created' | 'file:deleted';
  path?: string;
  timestamp: number;
}

export interface GitRemoteConfig {
  enabled: boolean;
  url: string;
  username: string;
  token?: string;       // In client response only masked or omitted
  hasToken?: boolean;
  branch: string;       // Default: 'main'
  lastPushTime?: number | null;
  lastPushError?: string | null;
}

export interface GitConfig {
  enabled: boolean;
  userName: string;
  userEmail: string;
  autoCommitOnClose: boolean;
  remote: GitRemoteConfig;
}

export interface GitStatusInfo {
  isRepo: boolean;
  enabled: boolean;
  clean: boolean;
  modifiedCount: number;
  untrackedCount: number;
  lastCommit?: {
    hash: string;
    message: string;
    date: string;
    author: string;
  } | null;
  remoteConfigured: boolean;
  lastPushTime?: number | null;
  lastPushError?: string | null;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  id: string;
  timestamp: string; // ISO timestamp
  level: LogLevel;
  source: 'client' | 'server';
  category: string;  // e.g., 'sync', 'api', 'vault', 'websocket', 'editor', 'auth'
  message: string;
  details?: string;  // Optional JSON/stack details
}

export interface LogsResponse {
  level: LogLevel;
  entries: LogEntry[];
}

export interface GitFileCommit {
  hash: string;
  shortHash: string;
  date: string;       // ISO date string
  author: string;
  message: string;
}

export interface GitFileHistoryResponse {
  path: string;
  gitEnabled: boolean;
  commits: GitFileCommit[];
}

export interface GitFileVersionResponse {
  path: string;
  hash: string;
  content: string;        // Full raw file content at that commit
  currentContent: string; // Current raw file content on disk for diffing
}

// ==========================================
// Obsidian Bases (.base / ```base) Data Types
// ==========================================

export type BaseColumnAlign = 'left' | 'center' | 'right';
export type BaseColumnBgColor =
  | 'default'
  | 'subtle'
  | 'blue'
  | 'green'
  | 'yellow'
  | 'orange'
  | 'red'
  | 'purple';

export interface BasePropertyConfig {
  displayName?: string;
  type?: string;
  width?: number;
  align?: BaseColumnAlign;
  bold?: boolean;
  italic?: boolean;
  monospace?: boolean;
  bgColor?: BaseColumnBgColor;
}

export interface BaseSortRule {
  property: string;
  direction?: 'ASC' | 'DESC' | 'asc' | 'desc';
}

export interface BaseBoardColumnConfig {
  name: string;
  limit?: number;
  color?: string;
}

export interface BaseGroupBy {
  property: string;
  direction?: 'ASC' | 'DESC' | 'asc' | 'desc';
  columns?: (string | BaseBoardColumnConfig)[];
}

export interface BaseBoardSwimlaneItem {
  name: string;
  collapsed?: boolean;
}

export interface BaseBoardSwimlaneConfig {
  property: string;
  lanes?: (string | BaseBoardSwimlaneItem)[];
  unassignedCollapsed?: boolean;
}

export type BaseFilterCondition =
  | string
  | { and?: BaseFilterCondition[] }
  | { or?: BaseFilterCondition[] }
  | { not?: BaseFilterCondition | BaseFilterCondition[] }
  | Record<string, unknown>;

export type BoardCardWidth = 'compact' | 'standard' | 'wide' | 'dynamic';

export type BoardCardColor = 'default' | 'red' | 'green' | 'yellow' | 'blue' | 'orange';

export type GanttZoomLevel = 'day' | 'week' | 'month';

export interface BaseGanttConfig {
  zoom?: GanttZoomLevel;
  rowOrder?: string[];
}

export interface BaseViewConfig {
  type: 'table' | 'cards' | 'board' | 'list' | 'gantt' | string;
  name?: string;
  limit?: number;
  columnLimit?: number;
  cardWidth?: BoardCardWidth;
  newNoteFolder?: string;
  newNoteTemplate?: string;
  order?: string[];
  columnSize?: Record<string, number>;
  filters?: BaseFilterCondition;
  groupBy?: BaseGroupBy;
  swimlanes?: BaseBoardSwimlaneConfig;
  sort?: BaseSortRule[];
  summaries?: Record<string, string>;
  gantt?: BaseGanttConfig;
}

export interface BaseDefinition {
  filters?: BaseFilterCondition;
  formulas?: Record<string, string>;
  properties?: Record<string, BasePropertyConfig>;
  summaries?: Record<string, string>;
  views?: BaseViewConfig[];
}

export interface SmtpConfig {
  enabled: boolean;
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password?: string;
  hasPassword?: boolean;
  fromAddress: string;
  fromName?: string;
  defaultRecipient?: string;
}

export interface ImapConfig {
  enabled: boolean;
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password?: string;
  hasPassword?: boolean;
  mailboxFolder: string;
  processedFolder?: string;
  pollIntervalSeconds: number;
  maxAttachmentMb: number;
  lastPollTime?: number | null;
  lastPollError?: string | null;
}

export interface EmailConfig {
  smtp: SmtpConfig;
  imap: ImapConfig;
}

export type AiProviderPreset = 'ollama' | 'gemini' | 'openrouter' | 'openai' | 'custom';

export interface AiProviderConfig {
  enabled: boolean;
  preset: AiProviderPreset;
  baseUrl: string;
  apiKey?: string;          // Stored in server-config.json ONLY — NEVER sent to client!
  hasApiKey?: boolean;      // Computed boolean exposed to client
  model: string;
  isLocal: boolean;
  maxInputChars?: number;   // Optional char limit on primary (e.g. 12000)
  timeoutMs?: number;       // Request timeout in milliseconds (default: 60000 local / 30000 cloud)
}

export interface AiConfig {
  enabled: boolean;
  primary: AiProviderConfig;
  fallback: AiProviderConfig;
}

export interface AiTestResponse {
  ok: boolean;
  latencyMs?: number;
  error?: string;
}

export interface AiGenerateExcerptResponse {
  ok: boolean;
  excerpt?: string;
  providerUsed?: 'primary' | 'fallback';
  error?: string;
}

export type {
  CanvasBounds,
  CanvasZoomArc,
  CanvasPresentationConfig,
  CanvasPresentationSlide,
  CanvasPresentation,
} from './canvasTypes';

// ==========================================
// Web Reader & Article Extraction Types
// ==========================================

export interface WebExtractArticleResponse {
  type: 'article';
  url: string;
  title: string;
  byline: string | null;
  siteName: string | null;
  markdown: string;
}

export interface WebExtractPdfResponse {
  type: 'pdf';
  url: string;
  title: string;
}

export type WebExtractResponse = WebExtractArticleResponse | WebExtractPdfResponse;





