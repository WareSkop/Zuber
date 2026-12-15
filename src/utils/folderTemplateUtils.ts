export const FOLDER_TEMPLATE_NONE = '__none__';

export interface ResolvedFolderTemplate {
  /** Effective template path to instantiate, or null if no template applies */
  templatePath: string | null;
  /** Ancestor folder path if inherited, or null if set directly on target folder (or none) */
  inheritedFrom: string | null;
  /** True when the target folder itself explicitly disables template inheritance */
  isExplicitNone: boolean;
}

export function normalizeFolderTemplateKey(folderPath?: string): string {
  if (!folderPath || typeof folderPath !== 'string') return '';
  return folderPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
}

export function normalizeTemplatePathValue(templatePath?: string | null): string | null {
  if (templatePath === null || templatePath === undefined) return null;
  const trimmed = String(templatePath).trim();
  if (!trimmed) return null;
  if (trimmed === FOLDER_TEMPLATE_NONE) return FOLDER_TEMPLATE_NONE;
  return trimmed.replace(/\\/g, '/').replace(/^\/+/, '');
}

export function sanitizeFolderTemplatesMap(raw: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const cleanFolder = normalizeFolderTemplateKey(k);
    if (!cleanFolder) continue;
    const cleanTpl = typeof v === 'string' ? normalizeTemplatePathValue(v) : null;
    if (cleanTpl) {
      result[cleanFolder] = cleanTpl;
    }
  }
  return result;
}

/**
 * Resolves the effective default template for a folder, walking up ancestor folders
 * for inheritance unless an explicit template or FOLDER_TEMPLATE_NONE override is found.
 */
export function resolveFolderDefaultTemplate(
  folderPath: string | undefined,
  folderTemplates: Record<string, string> | undefined
): ResolvedFolderTemplate {
  const cleanTarget = normalizeFolderTemplateKey(folderPath);
  if (!cleanTarget || !folderTemplates) {
    return { templatePath: null, inheritedFrom: null, isExplicitNone: false };
  }

  const segments = cleanTarget.split('/').filter(Boolean);
  for (let len = segments.length; len >= 1; len--) {
    const candidate = segments.slice(0, len).join('/');
    const rawVal = folderTemplates[candidate];
    if (typeof rawVal !== 'string' || !rawVal.trim()) continue;
    const normalizedVal = normalizeTemplatePathValue(rawVal);
    if (!normalizedVal) continue;

    if (normalizedVal === FOLDER_TEMPLATE_NONE) {
      return {
        templatePath: null,
        inheritedFrom: null,
        isExplicitNone: candidate === cleanTarget,
      };
    }

    return {
      templatePath: normalizedVal,
      inheritedFrom: candidate === cleanTarget ? null : candidate,
      isExplicitNone: false,
    };
  }

  return { templatePath: null, inheritedFrom: null, isExplicitNone: false };
}

/**
 * Resolves only the inherited template from strict ancestor folders (excluding the folder itself).
 * Useful for displaying what a folder would inherit if its own setting is cleared.
 */
export function resolveParentInheritedTemplate(
  folderPath: string | undefined,
  folderTemplates: Record<string, string> | undefined
): { templatePath: string; inheritedFrom: string } | null {
  const cleanTarget = normalizeFolderTemplateKey(folderPath);
  if (!cleanTarget || !cleanTarget.includes('/')) return null;
  const parent = cleanTarget.slice(0, cleanTarget.lastIndexOf('/'));
  const resolved = resolveFolderDefaultTemplate(parent, folderTemplates);
  if (!resolved.templatePath) return null;
  return {
    templatePath: resolved.templatePath,
    inheritedFrom: resolved.inheritedFrom || parent,
  };
}
