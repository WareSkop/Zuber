import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FOLDER_TEMPLATE_NONE,
  resolveFolderDefaultTemplate,
  resolveParentInheritedTemplate,
} from './utils/folderTemplateUtils';
import { ConfigService } from '../server/configService';

describe('folderTemplateUtils', () => {
  it('resolves direct folder templates and inherits into nested subfolders', () => {
    const map = {
      Geräte: 'Vorlagen/Gerät.md',
      'Geräte/Server': 'Vorlagen/Server.md',
    };

    expect(resolveFolderDefaultTemplate('Geräte', map)).toEqual({
      templatePath: 'Vorlagen/Gerät.md',
      inheritedFrom: null,
      isExplicitNone: false,
    });

    expect(resolveFolderDefaultTemplate('Geräte/Netzwerk/Switches', map)).toEqual({
      templatePath: 'Vorlagen/Gerät.md',
      inheritedFrom: 'Geräte',
      isExplicitNone: false,
    });

    expect(resolveFolderDefaultTemplate('Geräte/Server/Linux', map)).toEqual({
      templatePath: 'Vorlagen/Server.md',
      inheritedFrom: 'Geräte/Server',
      isExplicitNone: false,
    });
  });

  it('respects explicit FOLDER_TEMPLATE_NONE override to disable inheritance', () => {
    const map = {
      Geräte: 'Vorlagen/Gerät.md',
      'Geräte/Archiv': FOLDER_TEMPLATE_NONE,
    };

    expect(resolveFolderDefaultTemplate('Geräte/Archiv', map)).toEqual({
      templatePath: null,
      inheritedFrom: null,
      isExplicitNone: true,
    });

    expect(resolveFolderDefaultTemplate('Geräte/Archiv/2025', map)).toEqual({
      templatePath: null,
      inheritedFrom: null,
      isExplicitNone: false,
    });

    expect(resolveParentInheritedTemplate('Geräte/Archiv', map)).toEqual({
      templatePath: 'Vorlagen/Gerät.md',
      inheritedFrom: 'Geräte',
    });
  });
});

describe('ConfigService folderTemplates persistence', () => {
  it('stores, reads, updates, and clears folder templates on disk', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zuber-folder-tpl-'));
    const cfgPath = path.join(tmpDir, 'server-config.json');
    try {
      const svc = new ConfigService(cfgPath);
      expect(svc.getFolderTemplates()).toEqual({});

      svc.setFolderTemplate('/Geräte/', '/Vorlagen/Gerät.md');
      expect(svc.getFolderTemplates()).toEqual({ Geräte: 'Vorlagen/Gerät.md' });

      svc.setFolderTemplate('Geräte/Archiv', FOLDER_TEMPLATE_NONE);
      expect(svc.getFolderTemplates()).toEqual({
        Geräte: 'Vorlagen/Gerät.md',
        'Geräte/Archiv': FOLDER_TEMPLATE_NONE,
      });

      // Reload from disk to verify persistence
      const svcReloaded = new ConfigService(cfgPath);
      expect(svcReloaded.getFolderTemplates()).toEqual({
        Geräte: 'Vorlagen/Gerät.md',
        'Geräte/Archiv': FOLDER_TEMPLATE_NONE,
      });

      // Reset to inherit
      svcReloaded.setFolderTemplate('Geräte/Archiv', null);
      expect(svcReloaded.getFolderTemplates()).toEqual({
        Geräte: 'Vorlagen/Gerät.md',
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
