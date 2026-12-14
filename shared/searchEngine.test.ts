import { describe, it, expect } from 'vitest';
import {
  extractMatchSnippet,
  parseSearchQuery,
  scoreSearchMatch,
} from './searchEngine';
import {
  findInNoteMatches,
  searchNotesFullTextOffline,
  searchVaultFiles,
  wrapMatchIndex,
} from '../src/utils/mobileSearchUtils';

describe('Unified Search Engine (shared/searchEngine.ts)', () => {
  it('enforces whole-word default with Unicode boundaries', () => {
    const parsed = parseSearchQuery('zuber');
    expect(parsed.required).toHaveLength(1);

    // Matches standalone Zuber / zuber
    expect(
      scoreSearchMatch({ path: 'A.md', body: 'Hallo Zuber!' }, parsed)
    ).not.toBeNull();
    expect(
      scoreSearchMatch({ path: 'B.md', body: 'Das liegt im Zuber.' }, parsed)
    ).not.toBeNull();

    // Does NOT match Zubereitung or Holzzuber without wildcards
    expect(
      scoreSearchMatch({ path: 'C.md', body: 'Zubereitung von Tee' }, parsed)
    ).toBeNull();
    expect(
      scoreSearchMatch({ path: 'D.md', body: 'Alter Holzzuber' }, parsed)
    ).toBeNull();
  });

  it('supports prefix, suffix, and infix wildcards (*)', () => {
    const prefix = parseSearchQuery('zuber*');
    expect(scoreSearchMatch({ path: 'A.md', body: 'Zuber' }, prefix)).not.toBeNull();
    expect(scoreSearchMatch({ path: 'B.md', body: 'Zubereitung' }, prefix)).not.toBeNull();
    expect(scoreSearchMatch({ path: 'C.md', body: 'Holzzuber' }, prefix)).toBeNull();

    const suffix = parseSearchQuery('*zuber');
    expect(scoreSearchMatch({ path: 'D.md', body: 'Holzzuber' }, suffix)).not.toBeNull();
    expect(scoreSearchMatch({ path: 'E.md', body: 'Zubereitung' }, suffix)).toBeNull();

    const infix = parseSearchQuery('*zuber*');
    expect(scoreSearchMatch({ path: 'F.md', body: 'Holzzubereitung' }, infix)).not.toBeNull();
  });

  it('supports boolean operators (+required, -excluded, implicit AND) and quoted phrases without crashing on bare +/-', () => {
    const bare = parseSearchQuery('+ -');
    expect(bare.hasTerms).toBe(false);

    const both = parseSearchQuery('+zuber +Entwicklung');
    expect(scoreSearchMatch({ path: 'A.md', body: 'Zuber Entwicklung' }, both)).not.toBeNull();
    expect(scoreSearchMatch({ path: 'B.md', body: 'Nur Zuber hier' }, both)).toBeNull();

    const excluded = parseSearchQuery('+zuber -archiv');
    expect(scoreSearchMatch({ path: 'A.md', body: 'Aktive Zuber Notiz' }, excluded)).not.toBeNull();
    expect(scoreSearchMatch({ path: 'B.md', body: 'Zuber im Archiv' }, excluded)).toBeNull();

    const phrase = parseSearchQuery('"zuber entwicklung"');
    expect(scoreSearchMatch({ path: 'A.md', body: 'Die Zuber   Entwicklung läuft' }, phrase)).not.toBeNull();
    expect(scoreSearchMatch({ path: 'B.md', body: 'Entwicklung für Zuber' }, phrase)).toBeNull();
  });

  it('ranks results deterministically: exact title > whole-word title > tag/alias > body > wildcard > recency', () => {
    const now = Date.now();
    const q = parseSearchQuery('zuber');

    const exactTitle = scoreSearchMatch({ path: 'Zuber.md', body: 'Intro', mtime: now - 100 * 86400_000 }, q, now)!;
    const wordInTitle = scoreSearchMatch({ path: 'Mein Zuber Plan.md', body: 'Intro', mtime: now - 100 * 86400_000 }, q, now)!;
    const tagMatch = scoreSearchMatch({ path: 'Other.md', tags: ['zuber'], body: 'Intro', mtime: now - 100 * 86400_000 }, q, now)!;
    const bodyMatch = scoreSearchMatch({ path: 'Notes.md', body: 'Ein Zuber im Keller', mtime: now - 100 * 86400_000 }, q, now)!;

    expect(exactTitle).toBeGreaterThan(wordInTitle);
    expect(wordInTitle).toBeGreaterThan(tagMatch);
    expect(tagMatch).toBeGreaterThan(bodyMatch);

    // Wildcard body match scores lower than whole-word body match
    const wildScore = scoreSearchMatch({ path: 'Notes.md', body: 'Zubereitung', mtime: now - 100 * 86400_000 }, parseSearchQuery('zuber*'), now)!;
    expect(bodyMatch).toBeGreaterThan(wildScore);

    // Recency tie-breaker boosts recent notes
    const recentBody = scoreSearchMatch({ path: 'Recent.md', body: 'Ein Zuber', mtime: now - 3600_000 }, q, now)!;
    const oldBody = scoreSearchMatch({ path: 'Old.md', body: 'Ein Zuber', mtime: now - 120 * 86400_000 }, q, now)!;
    expect(recentBody).toBeGreaterThan(oldBody);
  });

  it('extracts best snippet and ranges and supports in-note wrap-around indexing', () => {
    const body = 'First line\nSecond line mentions Zuber and Entwicklung\nThird line';
    const parsed = parseSearchQuery('+zuber +Entwicklung');
    const snip = extractMatchSnippet(body, parsed, 120);
    expect(snip.line).toBe(2);
    expect(snip.ranges.length).toBe(2);

    const inNote = findInNoteMatches('Zuber one\nZubereitung\nZuber two', 'zuber');
    expect(inNote).toHaveLength(2);
    expect(wrapMatchIndex(0, -1, 2)).toBe(1);
    expect(wrapMatchIndex(1, 1, 2)).toBe(0);

    const files = searchVaultFiles([{ path: 'Other.md' }, { path: 'Zuber.md' }], 'zuber');
    expect(files.map((f) => f.path)).toEqual(['Zuber.md']);

    const offline = searchNotesFullTextOffline(
      [
        { path: 'Old.md', body: 'Zuber', mtime: 1000 },
        { path: 'New.md', body: 'Zuber', mtime: 9000000000000 },
      ],
      'zuber',
      20,
      'newest'
    );
    expect(offline[0].path).toBe('New.md');
  });

  it('supports explicit regexMode with multiline anchors (^/$), preserved spaces, and unescaped slashes', () => {
    const headingQuery = parseSearchQuery('^## ', { regexMode: true });
    expect(headingQuery.hasTerms).toBe(true);
    expect(headingQuery.isRegexMode).toBe(true);
    expect(headingQuery.regexError).toBeUndefined();

    const body = '# Intro\n## Roadmap\nText with ## inline\n## Release';
    expect(scoreSearchMatch({ path: 'Plan.md', body }, headingQuery)).not.toBeNull();
    const matches = findInNoteMatches(body, '^## ', { regexMode: true });
    expect(matches).toHaveLength(2);
    expect(matches.map((m) => m.line)).toEqual([2, 4]);

    const urlQuery = parseSearchQuery('https://example\\.org/\\w+', { regexMode: true });
    expect(scoreSearchMatch({ path: 'Links.md', body: 'Visit https://example.org/docs now' }, urlQuery)).not.toBeNull();
    expect(scoreSearchMatch({ path: 'Links.md', body: 'Visit http://example.org/docs now' }, urlQuery)).toBeNull();
  });

  it('supports inline Obsidian-style /pattern/ syntax combinable with +/- operators and flags without breaking paths', () => {
    // Path with slashes must NOT be treated as regex
    const pathQuery = parseSearchQuery('Tasks/Setup-Reverse-Proxy.md');
    expect(pathQuery.required).toHaveLength(1);
    expect(pathQuery.required[0].isRegex).toBeFalsy();

    // Inline regex with escaped slash and exclusion
    const combined = parseSearchQuery('+/^##\\s+TODO/ -/archiv/');
    expect(combined.hasTerms).toBe(true);
    expect(combined.required[0].isRegex).toBe(true);
    expect(combined.excluded[0].isRegex).toBe(true);

    expect(
      scoreSearchMatch({ path: 'Active.md', body: '# Note\n## TODO Fix bug' }, combined)
    ).not.toBeNull();
    expect(
      scoreSearchMatch({ path: 'Old.md', body: '## TODO Fix bug\nIm Archiv' }, combined)
    ).toBeNull();

    // Escaped slash inside /.../
    const urlInline = parseSearchQuery('/https?:\\/\\/zuber\\.dev/');
    expect(scoreSearchMatch({ path: 'Ref.md', body: 'See https://zuber.dev today' }, urlInline)).not.toBeNull();

    // Case-sensitive override flag `c`
    const cs = parseSearchQuery('/TODO/c');
    expect(scoreSearchMatch({ path: 'A.md', body: 'TODO item' }, cs)).not.toBeNull();
    expect(scoreSearchMatch({ path: 'B.md', body: 'todo item' }, cs)).toBeNull();
  });

  it('handles invalid regex, ReDoS patterns, and zero-length matches safely without crashing or returning all files', () => {
    const invalid = parseSearchQuery('[unclosed', { regexMode: true });
    expect(invalid.hasTerms).toBe(false);
    expect(invalid.regexError).toBeTruthy();

    const redos = parseSearchQuery('(a+)+$', { regexMode: true });
    expect(redos.hasTerms).toBe(false);
    expect(redos.regexError).toBeTruthy();

    // Invalid regex must return [] in searchVaultFiles (never all files)
    expect(
      searchVaultFiles([{ path: 'A.md' }, { path: 'B.md' }], '[unclosed', 50, { regexMode: true })
    ).toEqual([]);

    // Zero-length match pattern must not loop infinitely
    const zeroLen = findInNoteMatches('line1\nline2', '^', { regexMode: true });
    expect(Array.isArray(zeroLen)).toBe(true);
  });
});
