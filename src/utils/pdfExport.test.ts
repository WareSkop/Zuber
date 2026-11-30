import { describe, it, expect, beforeEach } from 'vitest';
import { jsPDF } from 'jspdf';
import {
  DEFAULT_PDF_EXPORT_SETTINGS,
  applyPdfHeadersAndFooters,
  buildCssPageContentValue,
  buildPrintPageStyleCss,
  getPdfContentMargins,
  getPdfExportSettings,
  interpolatePdfTemplate,
  savePdfExportSettings,
} from './pdfExport';
import {
  computeWikiLinkTarget,
  formatWikiLinkWithSelection,
} from './wikiLinkUtils';

describe('PDF Export Settings & Placeholder Interpolation', () => {
  let mockStorage: Record<string, string> = {};

  beforeEach(() => {
    mockStorage = {};
    (globalThis as any).localStorage = {
      getItem: (key: string) => mockStorage[key] ?? null,
      setItem: (key: string, value: string) => {
        mockStorage[key] = value;
      },
      removeItem: (key: string) => {
        delete mockStorage[key];
      },
      clear: () => {
        mockStorage = {};
      },
    };
  });

  it('returns default settings with hideBrowserChrome enabled', () => {
    const settings = getPdfExportSettings();
    expect(settings).toEqual(DEFAULT_PDF_EXPORT_SETTINGS);
    expect(settings.hideBrowserChrome).toBe(true);
  });

  it('persists and retrieves updated header/footer settings', () => {
    savePdfExportSettings({
      headerLeft: '{{title}}',
      headerRight: '{{date}}',
      footerRight: 'Page {{page}} of {{pages}}',
    });

    const loaded = getPdfExportSettings();
    expect(loaded.headerLeft).toBe('{{title}}');
    expect(loaded.headerRight).toBe('{{date}}');
    expect(loaded.footerRight).toBe('Page {{page}} of {{pages}}');
    expect(loaded.hideBrowserChrome).toBe(true);
  });

  it('interpolates {{title}}, {{date}}, {{folder}}, {{page}}, and {{pages}}', () => {
    const out = interpolatePdfTemplate(
      '{{title}} | {{folder}} | {{date}} | {{page}}/{{pages}}',
      {
        title: 'Architecture Notes',
        folder: 'Projects/Zuber',
        date: '2026-11-30',
        page: 2,
        pages: 5,
      }
    );
    expect(out).toBe('Architecture Notes | Projects/Zuber | 2026-11-30 | 2/5');
  });

  it('builds CSS @page content values with native page/pages counters', () => {
    const cssVal = buildCssPageContentValue('Page {{page}} of {{pages}} — {{title}}', {
      title: 'Quarterly "Q4" Report',
      date: '2026-11-30',
      folder: 'Reports',
    });
    expect(cssVal).toBe('"Page " counter(page) " of " counter(pages) " — Quarterly \\"Q4\\" Report"');
  });

  it('generates @media print CSS suppressing browser chrome and rendering configured slots', () => {
    const css = buildPrintPageStyleCss(
      {
        ...DEFAULT_PDF_EXPORT_SETTINGS,
        hideBrowserChrome: true,
        headerLeft: '{{title}}',
        footerRight: '{{page}} / {{pages}}',
      },
      { title: 'Spec', date: '2026-11-30', folder: 'Docs' }
    );

    expect(css).toContain('@page');
    expect(css).toContain('@top-left { content: "Spec";');
    expect(css).toContain('@top-center { content: none; }');
    expect(css).toContain('@bottom-right { content: counter(page) " / " counter(pages);');
    expect(css).toContain('a[href]::after { content: none !important; }');
  });

  it('reserves extra top/bottom margins for Mail-PDF when headers or footers are set', () => {
    expect(getPdfContentMargins(DEFAULT_PDF_EXPORT_SETTINGS)).toEqual({
      top: 18,
      bottom: 18,
      left: 18,
      right: 18,
    });

    expect(
      getPdfContentMargins({
        ...DEFAULT_PDF_EXPORT_SETTINGS,
        headerCenter: '{{title}}',
        footerRight: '{{page}}/{{pages}}',
      })
    ).toEqual({
      top: 24,
      bottom: 24,
      left: 18,
      right: 18,
    });
  });

  it('draws headers and footers on every page of a jsPDF document without throwing', () => {
    const doc = new jsPDF({ unit: 'mm', format: 'a4' });
    doc.text('Page 1 body', 18, 30);
    doc.addPage();
    doc.text('Page 2 body', 18, 30);

    expect(() =>
      applyPdfHeadersAndFooters(
        doc,
        {
          ...DEFAULT_PDF_EXPORT_SETTINGS,
          headerLeft: '{{title}}',
          headerRight: '{{date}}',
          footerLeft: '{{folder}}',
          footerRight: 'Page {{page}} / {{pages}}',
        },
        { title: 'Demo Note', date: '2026-11-30', folder: 'Projects' }
      )
    ).not.toThrow();

    expect(doc.getNumberOfPages()).toBe(2);
  });
});

describe('Wiki-Link Target Resolution & Alias Formatting', () => {
  const vaultFiles = [
    { path: 'Projects/Architecture.md' },
    { path: 'Projects/Workflow.canvas' },
    { path: 'attachments/Manual.pdf' },
    { path: 'Work/Meeting.md' },
    { path: 'Personal/Meeting.md' },
  ];

  it('strips .md for unique Markdown notes and retains extensions for non-Markdown files', () => {
    expect(computeWikiLinkTarget('Projects/Architecture.md', vaultFiles)).toBe('Architecture');
    expect(computeWikiLinkTarget('Projects/Workflow.canvas', vaultFiles)).toBe('Workflow.canvas');
    expect(computeWikiLinkTarget('attachments/Manual.pdf', vaultFiles)).toBe('Manual.pdf');
  });

  it('uses full path when multiple files share the same basename', () => {
    expect(computeWikiLinkTarget('Work/Meeting.md', vaultFiles)).toBe('Work/Meeting');
    expect(computeWikiLinkTarget('Personal/Meeting.md', vaultFiles)).toBe('Personal/Meeting');
  });

  it('formats [[Target]] when selected text matches target name case-insensitively', () => {
    expect(
      formatWikiLinkWithSelection('Projects/Architecture.md', 'architecture', vaultFiles)
    ).toBe('[[Architecture]]');
    expect(
      formatWikiLinkWithSelection('Work/Meeting.md', '  Meeting  ', vaultFiles)
    ).toBe('[[Work/Meeting]]');
  });

  it('formats [[Target|Alias]] when selected text differs from target name', () => {
    expect(
      formatWikiLinkWithSelection('Projects/Architecture.md', 'system design', vaultFiles)
    ).toBe('[[Architecture|system design]]');
    expect(
      formatWikiLinkWithSelection('attachments/Manual.pdf', 'User Guide', vaultFiles)
    ).toBe('[[Manual.pdf|User Guide]]');
    expect(
      formatWikiLinkWithSelection('Projects/Workflow.canvas', 'Process Diagram', vaultFiles)
    ).toBe('[[Workflow.canvas|Process Diagram]]');
  });
});
