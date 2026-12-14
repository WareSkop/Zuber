# API Endpoints, WebSocket Protocol & Shared Types (`doc/API_AND_TYPES.md`)

Dieses Dokument beschreibt sämtliche REST-Endpunkte ([`server/index.ts`](../server/index.ts)), das WebSocket-Protokoll, die gemeinsamen TypeScript-Datenstrukturen ([`shared/types.ts`](../shared/types.ts)) sowie die Markdown-/Frontmatter-Hilfsfunktionen ([`shared/markdownUtils.ts`](../shared/markdownUtils.ts)).

---

## 1. Gemeinsame Datentypen ([`shared/types.ts`](../shared/types.ts))

### 1.1 Verzeichnisbaum (`FileNode`)

```ts
export type FileNodeType = 'file' | 'folder';
export type AttachmentKind = 'markdown' | 'canvas' | 'base' | 'image' | 'pdf' | 'audio' | 'video' | 'other';

export interface FileNode {
  name: string;               // Dateiname mit Endung (z.B. "Notiz.md" oder "image.png")
  path: string;               // Relativer Pfad zum Vault-Root mit "/" (z.B. "Projekte/Notiz.md")
  type: FileNodeType;         // 'file' | 'folder'
  extension?: string;         // Dateiendung ohne Punkt in Kleinbuchstaben (z.B. "md", "png", "canvas", "base")
  attachmentKind?: AttachmentKind;
  size?: number;              // Dateigröße in Bytes
  mtime?: number;             // Letzte Änderung (Unix Timestamp in ms)
  children?: FileNode[];      // Nur bei type === 'folder' (Ordner zuerst, dann alphabetisch)
  isSendTarget?: boolean;     // True wenn in Frontmatter `sendtarget: true` gesetzt ist
  isTemplate?: boolean;       // True wenn in Frontmatter `isTemplate: true` gesetzt ist
}
```

### 1.2 Visuelles Frontmatter (`FrontmatterProperty`)

Frontmatter wird zwischen Backend und Frontend sowohl als typisierte Liste (`properties`) als auch als rohes Schlüssel-Wert-Objekt (`frontmatter`) übertragen. Im UI wird **ausschließlich** `properties` über den [`PropertiesEditor`](../src/components/PropertiesEditor.tsx) gerendert (kein YAML-Quellcode im Editor).

```ts
export type PropertyType = 'text' | 'number' | 'checkbox' | 'date' | 'list' | 'object';

export type GanttLinkType = 'FS' | 'SS';

export interface GanttLink {
  target: string;      // z. B. "[[Aufgabe A]]" oder "Ordner/Aufgabe A.md"
  type: GanttLinkType; // FS = Ende→Start, SS = Start→Start
  offset: number;      // Kalendertage (ganzzahlig, erlaubt auch negative Werte z. B. -2)
}

export interface FrontmatterProperty {
  key: string;                // YAML-Schlüssel (z.B. "tags", "aliases", "status", "created", "gantt_links")
  type: PropertyType;         // Bestimmt das Eingabe-Widget in PropertiesEditor.tsx
  value: unknown;
}
```

**Strukturierte `gantt_links` & Schutz im `PropertiesEditor`:**
- `parseMarkdownWithFrontmatter` und `serializeMarkdownWithFrontmatter` in [`shared/markdownUtils.ts`](../shared/markdownUtils.ts) parsen und serialisieren Arrays aus strukturierten Objekten (insbesondere `gantt_links`) verlustfrei über `type: 'object'` und `normalizeGanttLinks()` (niemals `[object Object]`).
- `PropertiesEditor.tsx` rendert `gantt_links` kompakt als schreibgeschütztes Badge (z. B. `🔗 2 Gantt-Verbindungen (im Gantt bearbeiten)`) und schützt das Feld bei Änderungen anderer Eigenschaften.
- `refactorMarkdownContent` / `refactorGanttLinkTarget` aktualisieren beim Umbenennen oder Verschieben einer Notiz (`VaultService.renameOrMove` / `moveBatch`) automatisch auch Wiki-Links und direkte Pfade in `frontmatter.gantt_links[].target`.

**Automatische Typ-Erkennung beim Parsen ([`inferPropertyType`](../shared/markdownUtils.ts)):**
- Schlüssel `sendtarget` / `send-target` / `send_target` $\rightarrow$ `'checkbox'`
- Schlüssel `isTemplate` / `istemplate` $\rightarrow$ `'checkbox'`
- Schlüssel `tags` oder `tag` $\rightarrow$ `'tags'` (Wert wird immer zu `string[]` normalisiert)
- Schlüssel `aliases` oder `alias` $\rightarrow$ `'list'` (Wert wird immer zu `string[]` normalisiert)
- `Array.isArray(val)` $\rightarrow$ `'list'`
- `typeof val === 'boolean'` $\rightarrow$ `'checkbox'`
- `typeof val === 'number'` $\rightarrow$ `'number'`
- String im Format `YYYY-MM-DD` (oder mit Zeitstempel) $\rightarrow$ `'date'`
- Alles andere $\rightarrow$ `'text'`

**Ziel-Notiz-Erkennung ([`isNoteSendTarget`](../shared/markdownUtils.ts)):**
Prüft, ob in `frontmatter` oder `properties` das Flag `sendtarget` auf `true` gesetzt ist (akzeptiert Boolean `true` sowie String `'true'`).

**Vorlagen-Erkennung ([`isNoteTemplate`](../shared/markdownUtils.ts)):**
Prüft, ob in `frontmatter` oder `properties` das Flag `isTemplate` auf `true` gesetzt ist (akzeptiert Boolean `true` sowie String `'true'`). Beim Erstellen einer Notiz aus einer Vorlage wird `isTemplate` restlos gestrippt.

### 1.2b Obsidian Bases Datentypen ([`shared/types.ts`](../shared/types.ts))

```ts
export interface BasePropertyConfig {
  displayName?: string;
  type?: string;
  format?: string;
}

export interface BaseSortRule {
  property: string;
  direction?: 'ASC' | 'DESC' | 'asc' | 'desc';
}

export interface BaseGroupBy {
  property: string;
}

export type GanttZoomLevel = 'day' | 'week' | 'month';

export interface BaseGanttConfig {
  zoom?: GanttZoomLevel;
}

export interface BaseViewConfig {
  type: 'table' | 'cards' | 'board' | 'list' | 'gantt';
  name?: string;
  order?: string[];
  groupBy?: BaseGroupBy;
  sort?: BaseSortRule[];
  limit?: number;
  gantt?: BaseGanttConfig;
}

export interface BaseDefinition {
  filters?: BaseFilterCondition;
  formulas?: Record<string, string>;
  properties?: Record<string, BasePropertyConfig>;
  summaries?: Record<string, string>;
  views?: BaseViewConfig[];
}
```

### 1.3 Notiz-Nutzdaten (`NotePayload` & `NoteSaveRequest`)

```ts
export interface BacklinkItem {
  sourcePath: string;         // Pfad der verlinkenden Notiz
  sourceTitle: string;        // Anzeigename der verlinkenden Notiz
  lineExcerpt: string;        // Textzeile (max. 180 Zeichen), in der der Link vorkommt
}

export interface NoteHeading {
  level: number;              // 1 bis 6 (# bis ######)
  text: string;               // Überschriftentext
  line: number;               // 1-basierte Zeilennummer innerhalb von `body`
}

export interface NotePayload {
  path: string;               // Relativer Vault-Pfad (z.B. "Projekte/Idee.md")
  name: string;               // Dateiname ohne ".md" (z.B. "Idee")
  body: string;               // Markdown-Inhalt OHNE YAML-Frontmatter
  rawContent: string;         // Kompletter Dateiinhalt INKL. "---\n...\n---"
  properties: FrontmatterProperty[];
  frontmatter: Record<string, unknown>;
  outgoingLinks: string[];    // Extrahierte Ziele aus [[Wiki]] und [MD](links)
  backlinks: BacklinkItem[];  // Eingehende Referenzen von anderen Notizen
  tags: string[];             // Kombinierte Tags aus Frontmatter + Inline-#tags (ohne #)
  headings: NoteHeading[];    // Überschriften für Gliederung / Outline
  mtime: number;              // Zeitstempel der Datei
  contentHash?: string;       // Kanonischer SHA-256-Hex-Digest über \n-normalisierten Dateiinhalt
}

export interface NoteSaveRequest {
  path: string;
  body: string;               // Markdown-Text ohne Frontmatter
  properties: FrontmatterProperty[]; // Wird mit serializeNote() vor dem Schreiben zu YAML zusammengefügt
  baseMtime?: number;         // Legacy-Fallback: Server-mtime vor der lokalen Bearbeitung
  expectedHash?: string;      // Autoritativer SHA-256-contentHash der letzten bestätigten Server-Revision
  forceOverwrite?: boolean;   // Erzwingt das Überschreiben trotz Konflikt
  explicitClear?: boolean;    // Kennzeichnet gewolltes Leeren des Inhalts (schützt vor versehentlichem Überschreiben bei Ladeverzögerung)
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  id: string;
  timestamp: string;          // ISO Zeitstempel
  level: LogLevel;
  source: 'client' | 'server';
  category: string;           // z.B. 'sync', 'vault', 'websocket', 'api', 'editor', 'auth'
  message: string;
  details?: string;           // Optionale Stacktraces oder JSON-Objekte
}

export interface LogsResponse {
  level: LogLevel;
  entries: LogEntry[];
}

export interface ConflictErrorResponse {
  error: 'Conflict';
  serverNote: NotePayload;    // Aktueller Stand der Notiz auf dem Server
}

export interface SyncManifestEntry {
  path: string;               // Relativer Vault-Pfad
  type: 'markdown' | 'attachment';
  mtime: number;              // Änderungszeitstempel in ms
  size: number;               // Dateigröße in Bytes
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
```

### 1.4 Graph-Daten (`GraphData`)

```ts
export interface GraphNode {
  id: string;                 // Relativer Pfad (z.B. "Projekte/Idee.md") oder "unresolved:Ziel"
  label: string;              // Anzeigename ohne ".md" / ".canvas"
  path: string;               // Relativer Pfad (leer bei "unresolved:*")
  exists: boolean;            // true = existierende Datei, false = noch nicht erstellte Zielnotiz
  tags: string[];             // Tags der Notiz/Canvas (für Filter & Farbgebung)
  degree: number;             // Anzahl verbundener Kanten (skaliert den Knotenradius)
  folder: string;             // Übergeordneter Ordnername oder "(Root)"
  type?: 'note' | 'canvas' | 'attachment' | 'tag';
  kind?: 'note' | 'canvas' | 'attachment' | 'tag';
}

export interface GraphEdge {
  source: string;             // GraphNode.id der Quellnotiz
  target: string;             // GraphNode.id der Zielnotiz
}

export interface GraphData {
  nodes: GraphNode[];
  edges: GraphEdge[];
}
```

### 1.5 JSON Canvas Spezifikation & Zuber-Erweiterungen ([`shared/canvasTypes.ts`](../shared/canvasTypes.ts))

Zuber implementiert das offizielle **Obsidian JSON Canvas 1.0 Datenmodell** (`.canvas`), erweitert um optionale Attribute für Workflow- und Netzwerkdiagramme (Graceful Degradation):

```ts
export type CanvasNodeType = 'text' | 'file' | 'link' | 'group';

export type CanvasShape =
  | 'rectangle'      // Standard-Rechteck / Notizkarte
  | 'rounded'        // Abgerundetes Prozess-Stadium
  | 'circle'         // Start / Ende / Knotenpunkt
  | 'diamond'        // Entscheidung / Bedingung (Workflow)
  | 'parallelogram'  // Eingabe / Ausgabe (I/O)
  | 'hexagon'        // Vorbereitung / Filter
  | 'cylinder'       // Datenbank / Persistenter Speicher
  | 'cloud'          // Cloud / Internet / Externes Netzwerk
  | 'server'         // Server / Host / VM
  | 'router'         // Router / Switch / Gateway / Firewall
  | 'workstation';   // Client / Arbeitsplatz / Endgerät

export type CanvasSide = 'top' | 'right' | 'bottom' | 'left';
export type CanvasEdgeStyle = 'bezier' | 'straight' | 'step';

export interface JsonCanvasNode {
  id: string;
  type: CanvasNodeType;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;          // Obsidian Preset "1".."6" oder Hex "#..."
  text?: string;           // Für type === 'text' (Markdown & [[Wiki-Links]])
  file?: string;           // Für type === 'file' (Relativer Vault-Pfad)
  subpath?: string;        // Optional #Heading oder #^block
  url?: string;            // Für type === 'link'
  label?: string;          // Für type === 'group'
  shape?: CanvasShape;     // Zuber-Erweiterung (Default: 'rectangle')
  icon?: string;           // Optionales Icon / Symbol
  zIndex?: number;
}

export interface JsonCanvasEdge {
  id: string;
  fromNode: string;
  fromSide?: CanvasSide;
  fromEnd?: 'none' | 'arrow';
  toNode: string;
  toSide?: CanvasSide;
  toEnd?: 'none' | 'arrow';
  color?: string;
  label?: string;
  edgeStyle?: CanvasEdgeStyle; // 'bezier' (Default) | 'straight' | 'step'
}

export interface CanvasBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CanvasPresentationConfig {
  zoomDuration: number;     // 200–3000 ms (Default: 850)
  zoomArc: 'none' | 'subtle' | 'medium' | 'strong';
  revealDuration: number;   // 100–2000 ms (Default: 400)
  revealDelay: number;      // 0–1500 ms (Default: 100)
  staggerDelay: number;     // 0–500 ms (Default: 0)
}

export interface CanvasPresentationSlide {
  id: string;
  title: string;
  bounds: CanvasBounds;     // Weltkoordinaten (auflösungsunabhängig)
  hiddenNodeIds: string[];
  zoomDuration?: number;
  revealDuration?: number;
}

export interface CanvasPresentation {
  config: CanvasPresentationConfig;
  slides: CanvasPresentationSlide[];
}

export interface JsonCanvasDocument {
  nodes: JsonCanvasNode[];
  edges: JsonCanvasEdge[];
  viewport?: { x: number; y: number; zoom: number };
  presentation?: CanvasPresentation;
}
```

export interface GitRemoteConfig {
  enabled: boolean;
  url: string;
  username: string;
  token?: string;       // In Client-Responses maskiert oder ausgelassen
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

export interface GitFileCommit {
  hash: string;
  shortHash: string;
  date: string;
  author: string;
  authorEmail: string;
  message: string;
}

export interface GitFileHistoryResponse {
  enabled: boolean;
  isRepo: boolean;
  path: string;
  commits: GitFileCommit[];
}

export interface GitFileVersionResponse {
  path: string;
  hash: string;
  content: string;
}
```

### 1.6 Web-Reader & Artikel-Extraktion ([`shared/types.ts`](../shared/types.ts))

```ts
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
```

---

## 2. REST-API Endpunkte ([`server/index.ts`](../server/index.ts))

Alle `/api/*`-Endpunkte (außer `/api/auth/*`) sind durch [`authMiddleware`](../server/auth.ts) geschützt (Header `Authorization: Bearer <token>` oder Cookie `zuber_session` / `knowmesh_session` / `basalt_session`). Ist `authEnabled === false`, werden alle Anfragen automatisch autorisiert.

### 2.1 Authentifizierung & Sicherheit

| Methode | Pfad | Beschreibung | Request Body / Query | Response (`200 OK`) |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/auth/status` | Prüft, ob ein gültiges Token vorliegt oder ob der Passwortschutz deaktiviert ist. | — | `{ authenticated: boolean, authRequired: boolean, https: boolean, vaultPath: string }` |
| `POST` | `/api/auth/login` | Prüft das Passwort zeitkonstant gegen `server-config.json` und gibt Token zurück. | `{ password: string }` | `{ authenticated: true, token: string }` (oder `401`) |
| `POST` | `/api/auth/logout` | Löscht das Sitzungs-Cookie. | — | `{ authenticated: false }` |
| `GET` | `/api/settings/security` | Liefert den aktuellen Status des Passwortschutzes. | — | `{ authEnabled: boolean }` |
| `POST` | `/api/settings/security` | Ändert Passwort oder schaltet Auth ein/aus (prüft altes Passwort). | `{ currentPassword?: string, authEnabled: boolean, newPassword?: string }` | `{ ok: true, authEnabled: boolean, token?: string }` |

### 2.2 Vault-Baum, Sync & Notizen

| Methode | Pfad | Beschreibung | Request Body / Query | Response (`200 OK`) |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/vault/sync-manifest` | Liefert blitzschnell $O(N)$ alle Dateien im Vault mit Typ, mtime und Größe für PWA-Delta-Sync. | — | `SyncManifestEntry[]` |
| `POST` | `/api/vault/notes-batch` | Lädt mehrere Notizen gebündelt aus dem In-Memory-Index herunter. | Body: `{ paths: string[] }` | `{ notes: NoteData[] }` |
| `GET` | `/api/vault/tree` | Liefert den gecachten Verzeichnisbaum und alle Dateieinträge. | — | `{ tree: FileTreeNode[], files: Array<{path, name, basename, extension}>, vaultPath: string }` |
| `GET` | `/api/vault/note` | Liest eine Markdown-Notiz inkl. Backlinks. | Query: `?path=Ordner/Notiz.md` | `NoteData` (oder `404`) |
| `POST` | `/api/vault/note` | Speichert eine Notiz mit optionaler Konflikterkennung (`baseMtime`). Ist der übergebene Inhalt identisch zum Serverinhalt, wird kein 409 geworfen, sondern 200 OK mit der existierenden Notiz zurückgegeben. Bei echtem Konflikt -> HTTP `409 Conflict`. | Body: `NoteSaveRequest` | `NoteData` (oder `409` mit `{ error: 'Conflict', serverNote }`) |
| `POST` | `/api/vault/folder` | Erstellt einen neuen Ordner (inkl. Zwischenordnern). | Body: `{ path: string }` | `{ ok: true, path: string }` |
| `POST` | `/api/vault/rename` | Benennt eine Datei/Ordner um und passt alle Verweise (Notizen, Canvas, Attachments) vault-weit an. | Body: `{ oldPath: string, newPath: string }` | `{ ok: true, newPath: string }` |
| `POST` | `/api/vault/move-batch` | Verschiebt eine oder mehrere Dateien/Ordner gebündelt, passt sämtliche Verweise vault-weit an und sendet ein konsolidiertes `vault:changed`-WebSocket-Event. | Body: `{ moves: Array<{ oldPath, newPath }> }` oder `{ sources: string[], targetFolder: string }` | `{ ok: true, results: Array<{ oldPath, newPath }> }` |
| `POST` | `/api/vault/copy` | Dupliziert eine Datei oder einen Ordner mit automatischer Namensgebung (` (Copy)`, ` (Copy 2)`) oder in einen Zielordner. | Body: `{ sourcePath: string, targetPath?: string }` | `{ ok: true, newPath: string }` |
| `DELETE` | `/api/vault/entry` | Löscht eine Datei oder einen Ordner rekursiv aus Dateisystem und Index (Alias: `/api/vault/file`). | Query: `?path=Ordner/Datei.md` | `{ ok: true, path: string }` |

### 2.3 Graph, Backlinks, Suche & Link-Auflösung

| Methode | Pfad | Beschreibung | Query-Parameter | Response (`200 OK`) |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/vault/graph` | Liefert die gecachten Knoten und Kanten für die Graph-Ansicht ($O(1)$ bei Cache-Hit). | — | `GraphData` |
| `GET` | `/api/vault/backlinks` | Berechnet alle eingehenden Links auf die angegebene Notiz. | `?path=Ordner/Notiz.md` | `{ backlinks: BacklinkItem[] }` |
| `GET` | `/api/vault/search` | Volltext-, Dateinamen-, Alias- und `#tag`-Suche über den In-Memory-Index (inkl. Inline-`/pattern/`-Regex & explizitem Regex-Modus). | `?q=Suchbegriff&tag=...&sort=relevance\|newest&regex=1` | `{ results: SearchResultItem[] }` (max. 60 Treffer) |
| `GET` | `/api/vault/resolve` | Löst ein Wiki-Link- oder Markdown-Link-Ziel in einen existierenden Vault-Pfad oder einen Vorschlagspfad für neue Notizen auf. | `?target=Linkziel&from=Quell/Notiz.md` | `{ exists: boolean, path: string, kind: AttachmentKind }` |

### 2.4 Anhänge (Bilder, PDFs, Audio, Video, sonstige Dateien)

| Methode | Pfad | Beschreibung | Parameter / Body | Response |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/vault/attachment` | Streamt eine Datei aus dem Vault. Unterstützt direkte Pfade, URL-kodierte Pfade (`%20`), ordnerrelative Pfade (wenn `from` angegeben ist) und Wiki-Embed-Kurznamen (`![[bild.png]]`). | Query: `?path=...&from=Quell/Notiz.md` | Binärer Datei-Stream (`res.sendFile`) mit `Cache-Control: private, max-age=3600` und `ETag` |
| `POST` | `/api/vault/upload` | Lädt eine neue Binärdatei per `multipart/form-data` (Feldname `file`) in den angegebenen Zielordner hoch (bei Namenskonflikt wird `name-<timestamp>.ext` erzeugt). Erkennt Dateitypen auch bei Clipboard-Blobs ohne Dateiendung automatisch und liefert den fertigen Wiki-Embed-Tag (`![[attachments/...]]`) zurück. | Query: `?folder=attachments`<br>Form-Data: `file` | `UploadResponse` (`{ ok: boolean, path: string, name: string, originalName: string, size: number, wikiEmbed: string }`) |
| `POST` | `/api/vault/upload-entries` | Lädt mehrere Dateien oder komplette Ordnerstrukturen rekursiv hoch. Erstellt Zwischenordner automatisch, schützt strikt vor Path Traversal (`..`, führende Slashes) und aktualisiert den Vault-Index. | Form-Data: `targetFolder`, `files` (Array), `paths` (optionales JSON-Array relativer Pfade) | `{ success: boolean, count: number, paths: string[] }` |
| `GET` | `/api/vault/download` | Lädt eine einzelne Datei direkt herunter (Content-Disposition Attachment) oder streamt einen kompletten Ordner / Vault als komprimiertes `.zip`-Archiv (`archiver`, ignoriert `.git`, `.obsidian` und Dotfiles). | Query: `?path=OrdnerOderDatei` | Datei- oder ZIP-Stream (`application/zip`) |
| `POST` | `/api/vault/download-batch` | Verpackt mehrere per Multi-Select ausgewählte Dateien und Ordner rekursiv in ein gemeinsames `.zip`-Archiv (`archiver`, schützt vor `..`-Traversal, ignoriert Dotfiles/Dotfolders und dedupliziert überlappende Kindpfade). | Body: `{ paths: string[] }` | ZIP-Stream (`application/zip`, `zuber-selection.zip`) |

### 2.5 Git-Versionierung & Remote-Backup

| Methode | Pfad | Beschreibung | Parameter / Body | Response (`200 OK`) |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/vault/git/status` | Liefert den aktuellen Git-Status des Vaults (Repo vorhanden, sauber, modified/untracked, letzter Commit, Push-Status). | — | `GitStatusInfo` |
| `GET` | `/api/vault/git/config` | Liefert die gespeicherte Git-Konfiguration (Token maskiert/ausgelassen). | — | `GitConfig` |
| `POST` | `/api/vault/git/config` | Speichert die Git-Einstellungen (Name, E-Mail, Auto-Commit, Remote HTTPS URL, Token, Branch). Leere Token-Eingabe belässt bestehenden Token. | Body: `Partial<GitConfig>` | Maskierte `GitConfig` |
| `POST` | `/api/vault/git/commit` | Erstellt manuell oder automatisiert einen Git-Commit aller Änderungen. | Body: `{ reason?: string }` | `{ committed: boolean, commitHash?: string, message?: string }` |
| `POST` | `/api/vault/git/test-remote` | Prüft die Remote-Verbindung via `git ls-remote` ohne Speichern. Credentials werden bei Fehlern maskiert. | Body: `{ remote?: Partial<GitRemoteConfig> }` | `{ success: boolean, message: string }` |
| `POST` | `/api/vault/git/push` | Führt einen Pre-Push Auto-Commit durch und pusht auf den konfigurierten Remote-Branch. | — | `{ success: boolean, message: string }` |
| `GET` | `/api/vault/git/file-history` | Liefert die chronologische Commit-Historie einer Datei via `git log --follow` über alle Umbenennungen hinweg. | Query: `?path=notiz.md&limit=50` | `GitFileHistoryResponse` |
| `GET` | `/api/vault/git/file-version` | Liefert den historischen Dateiinhalt zu einem Commit-Hash (`git show <hash>:<path>`, inklusive Fallback für historische Dateipfade). | Query: `?path=notiz.md&hash=abc1234` | `GitFileVersionResponse` |
| `POST` | `/api/vault/git/file-restore` | Stellt eine historische Version wieder her, aktualisiert den VaultService atomar und erstellt einen automatischen Git-Restore-Commit. | Body: `{ path: string, hash: string }` | `{ ok: true, note: NoteData }` |

### 2.6 Logs & Diagnose-Endpunkte

| Methode | Pfad | Beschreibung | Parameter / Body | Response (`200 OK`) |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/logs` | Liefert das aktuelle Server-Log-Level und die letzten bis zu 1000 Server-Log-Einträge aus dem Ring-Buffer. | — | `LogsResponse` (`{ level: LogLevel, entries: LogEntry[] }`) |
| `POST` | `/api/logs/level` | Ändert das Server-Log-Level dynamisch (`debug`, `info`, `warn`, `error`). | Body: `{ level: LogLevel }` | `{ ok: true, level: LogLevel }` (oder `400`) |
| `DELETE` | `/api/logs` | Leert den Server-Ring-Buffer und leert die Datei `zuber.log`. | — | `{ ok: true }` |

### 2.7 E-Mail-Integration (`SMTP` & `IMAP`) & Server-Config

| Methode | Pfad | Beschreibung | Parameter / Body | Response (`200 OK`) |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/config` | Liefert die maskierte Server-Konfiguration (`authEnabled`, `forceAuth`, maskierte `git`- und `email`-Konfiguration ohne Secrets, `logLevel`). | — | JSON-Config-Objekt |
| `GET` | `/api/email/status` | Liefert `EmailConfig` (`smtp` & `imap`) mit `password: ""` und `hasPassword: boolean`. | — | `EmailConfig` |
| `POST` | `/api/email/config` | Speichert `smtp`- / `imap`-Einstellungen in `server-config.json` (leere Passwörter behalten gespeicherten Wert) und startet IMAP-Polling neu. | Body: `{ smtp?: Partial<SmtpConfig>, imap?: Partial<ImapConfig> }` | Maskierte `EmailConfig` |
| `POST` | `/api/email/test-smtp` | Verifiziert die SMTP-Verbindung und versendet eine Test-E-Mail (optional mit ungespeicherten Formularwerten). | Body: `{ to?: string, smtp?: Partial<SmtpConfig> }` | `{ ok: true, message: string }` |
| `POST` | `/api/email/test-imap` | Testet die IMAP-Anmeldung, prüft die Existenz von `mailboxFolder` und listet verfügbare Ordner bei Fehlen auf. | Body: `{ imap?: Partial<ImapConfig> }` | `{ ok: boolean, messageCount?: number, availableFolders?: string[] }` |
| `POST` | `/api/email/poll-now` | Führt sofort einen manuellen IMAP-Abruf für `mailboxFolder` aus. | — | `{ ok: true, imported: number, status: EmailConfig }` |
| `POST` | `/api/email/send-note` | Sendet eine Notiz per SMTP als `.md` (inkl. lokaler Embeds) oder clientseitig generiertes `.pdf`. | JSON oder `multipart/form-data`: `{ notePath, to, subject?, message?, format: 'md' \| 'pdf', pdfBase64? }` | `{ ok: true }` |

### 2.8 Web-Reader & Externer PDF-Proxy ([`server/webReaderService.ts`](../server/webReaderService.ts))

Beide Endpunkte sind über `requireAuth` geschützt und nutzen `assertSafeExternalUrl()` (SSRF-Schutz: erlaubt nur `http:`/`https:`, blockiert `localhost`, Loopback, RFC-1918/Link-Local/ULA-IPs inkl. IPv6 `fe80::/10` sowie DNS-Rebinding und unsichere Redirect-Hops).

| Methode | Pfad | Beschreibung | Query-Parameter | Response |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/web/extract` | Lädt eine externe Webseite mit `12s`-Timeout, löst relative `img`/`a`-Pfade vorab gegen die finale URL auf, erkennt PDFs oder extrahiert den Hauptartikel via `@mozilla/readability` + `turndown` + `turndown-plugin-gfm` in GFM-Markdown. | `?url=<encodedUrl>` | `WebExtractResponse` (`200 OK`) oder `400`/`403`/`413`/`415`/`502`/`504` |
| `GET` | `/api/web/proxy-pdf` | Streamt externe PDFs ohne CORS-Blockade an den clientseitigen `pdf.js`-Viewer (`Content-Type: application/pdf`, `max-age=600`, striktes `50 MB`-Größenlimit). | `?url=<encodedUrl>` | Binärer PDF-Stream (`200 OK`) oder `400`/`403`/`413`/`415`/`502` |

---

## 3. WebSocket-Protokoll (`/ws`)

Der WebSocket-Server (`ws` Paket) teilt sich denselben HTTPS-Port wie Express und validiert beim `upgrade`-Handshake das Cookie `zuber_session` (bzw. Query-Token `?token=...` oder Fallback `knowmesh_session`) über [`verifyRequestAuth`](../server/auth.ts).

### Nachrichten vom Server an den Client

1. **Verbindungsbestätigung (direkt nach Connect):**
   ```json
   {
     "type": "connected",
     "timestamp": 1760645000000
   }
   ```
2. **Gebündelte Dateisystem-Änderung (`vault:changed`):**
   Wenn Chokidar Änderungen erkennt, bündelt [`VaultService`](../server/vaultService.ts) diese über ein 200ms-Zeitfenster zu einer einzigen Nachricht:
   ```json
   {
     "type": "vault:changed",
     "events": ["change", "add"],
     "paths": ["Projekte/Notiz.md", "attachments/skizze.png"],
     "timestamp": 1760645001200
   }
   ```
   **Reaktion im Frontend ([`src/App.tsx`](../src/App.tsx)):**
   - Der Verzeichnisbaum (`loadVaultOverview(true)`) wird neu geladen.
   - Falls der Graph geöffnet ist, wird `refreshGraph()` aufgerufen.
   - Falls `activeNote.path` in `msg.paths` enthalten ist **und** seit dem letzten eigenen Speichern (`lastLocalSaveRef`) mehr als `1500ms` vergangen sind **und** keine ungespeicherten lokalen Änderungen (`dirty`) vorliegen, wird die geöffnete Notiz automatisch neu geladen.

---

## 4. Markdown- & Frontmatter-Hilfsfunktionen ([`shared/markdownUtils.ts`](../shared/markdownUtils.ts))

Dieses Modul wird sowohl vom Node.js-Backend als auch vom React-Frontend importiert und darf daher **keine Node-spezifischen Module** (`fs`, `path`) verwenden.

| Funktion | Signatur | Beschreibung |
| :--- | :--- | :--- |
| `parseNoteContent` | `(rawContent: string) => ParsedNoteContent` | Trennt optionales YAML-Frontmatter (`---\n...\n---`) vom Markdown-Body, konvertiert die YAML-Einträge in `FrontmatterProperty[]` und extrahiert Links, Tags und Überschriften. |
| `serializeNote` | `(body: string, properties: FrontmatterProperty[]) => string` | Erzeugt aus der visuellen `FrontmatterProperty[]`-Liste wieder sauberes YAML (`js-yaml`) und fügt es mit dem `body` zusammen. Wenn `properties` leer ist, wird kein `---`-Block geschrieben. |
| `extractAllLinks` | `(markdownBody: string) => string[]` | Extrahiert alle internen Verweise aus `[[Wiki-Links]]`, `![[Embeds]]`, `[Markdown-Links](pfad)` und `![Markdown-Bildern](pfad)`. Ignoriert Codeblöcke sowie externe URLs (`http://`, `https://`, `mailto:`, `data:`). Wendet `decodeURIComponent` auf URL-kodierte Pfade (`%20`) an. |
| `parseWikiTarget` | `(rawInner: string) => { target, subpath, alias }` | Zerlegt das Innere eines Wiki-Links wie `Ordner/Notiz#Abschnitt\|Anzeigename` in `{ target: "Ordner/Notiz", subpath: "Abschnitt", alias: "Anzeigename" }`. |
| `extractInlineTags` | `(markdownBody: string) => string[]` | Extrahiert alle `#tags` (inkl. verschachtelter Tags wie `#projekt/aktiv`) außerhalb von Fenced-Codeblöcken und Inline-Code. |
| `extractHeadings` | `(markdownBody: string) => NoteHeading[]` | Extrahiert alle ATX-Überschriften (`#` bis `######`) außerhalb von Codeblöcken samt 1-basierter Zeilennummer. |
| `getAttachmentKind` | `(filePath: string) => AttachmentKind` | Ordnet eine Datei anhand ihrer Endung in `'markdown'`, `'canvas'`, `'image'`, `'pdf'`, `'audio'`, `'video'` oder `'other'` ein. |
| `extractCanvasLinksAndTags` | `(rawJson: string) => { links: string[], embeds: string[], tags: string[] }` | Parst den JSON-Inhalt einer `.canvas`-Datei und extrahiert rekursiv alle Wiki-Links, Notiz-Einbettungen (`file`), Kanten-Labels und Inline-Tags aus allen enthaltenen Knoten. |
| `refactorMarkdownContent` | `(content: string, mappings: RenameMapping[]) => string` | Aktualisiert alle Wiki-Links, Embeds (inkl. Größenangaben), Standard-Markdown-Links/Bilder und HTML `<img src="..." />`-Tags bei Umbenennungen oder Verschiebungen von Notizen, Attachments oder Verzeichnissen unter Schutz von Fenced-Codeblöcken. |
| `refactorCanvasContent` | `(rawJson: string, mappings: RenameMapping[]) => string` | Aktualisiert alle Dateireferenzen (`node.file`), Text- und Shape-Knoten sowie Kantenbeschriftungen (`edges[].label`) innerhalb einer `.canvas`-Datei atomar. |

---

## 5. KI-Konfiguration & On-Demand Excerpt-API (`shared/types.ts`, `server/aiService.ts`)

### Typen (`shared/types.ts`)
- `AiProviderPreset = 'ollama' | 'gemini' | 'openrouter' | 'openai' | 'custom'`
- `AiProviderConfig`: `{ enabled, preset, baseUrl, apiKey?, hasApiKey?, model, isLocal, maxInputChars?, timeoutMs? }` (`apiKey` wird niemals an den Client ausgeliefert; `timeoutMs` Standard `60000 ms` lokal / `30000 ms` Cloud)
- `AiConfig`: `{ enabled: boolean; primary: AiProviderConfig; fallback: AiProviderConfig }`
- `AiTestResponse`: `{ ok: boolean; latencyMs?: number; error?: string }`
- `AiGenerateExcerptResponse`: `{ ok: boolean; excerpt?: string; providerUsed?: 'primary' | 'fallback'; error?: string }`

### Endpunkte (alle geschützt via `requireAuth`)
| Methode & Pfad | Payload / Antwort | Beschreibung |
| :--- | :--- | :--- |
| `GET /api/config` | `{ ..., ai: AiConfig }` | Liefert Server-Konfiguration inkl. maskierter `ai`-Provider (`hasApiKey` statt `apiKey`). |
| `POST /api/config` | `{ ai: AiConfig }` → `{ ok: true, ai: AiConfig }` | Speichert die KI-Konfiguration in `server-config.json`; leere/weggelassene `apiKey`-Felder erhalten bestehende Secrets. |
| `POST /api/ai/test` | `{ target: 'primary' \| 'fallback', config?: Partial<AiProviderConfig> }` → `AiTestResponse` | Führt einen Live-Verbindungstest gegen den angegebenen Provider aus (optional mit ungespeicherten Formularwerten). |
| `POST /api/ai/generate-excerpt` | `{ path: string }` → `AiGenerateExcerptResponse` | Generiert (oder aktualisiert) das Frontmatter-Feld `excerpt` einer Notiz on-demand unter Einhaltung des Primary/Fallback-Routers und der `.zenc`-Privatsphäre-Regel. |
