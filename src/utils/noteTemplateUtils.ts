import type { FrontmatterProperty } from '../../shared/types';

export interface TemplateInstantiationResult {
  body: string;
  properties: FrontmatterProperty[];
}

/**
 * Instantiates a template note for a newly created board card:
 * - Replaces {{date}}, {{time}}, and {{title}} placeholders in body and string/list properties
 * - Strips any `isTemplate` frontmatter property
 * - Merges board properties (e.g. column status & swimlane) with priority over template defaults
 */
export function instantiateBoardNoteTemplate(
  templateNote: { body?: string; properties?: FrontmatterProperty[] },
  cleanTitle: string,
  boardProperties: FrontmatterProperty[],
  now: Date = new Date()
): TemplateInstantiationResult {
  const dateStr = now.toISOString().slice(0, 10);
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const timeStr = `${hours}:${minutes}`;

  const replaceVars = (str: string) =>
    str
      .replace(/\{\{date\}\}/gi, dateStr)
      .replace(/\{\{time\}\}/gi, timeStr)
      .replace(/\{\{title\}\}/gi, cleanTitle);

  const body = replaceVars(templateNote.body || '');

  const mergedProps: FrontmatterProperty[] = (templateNote.properties || [])
    .filter((p) => p && typeof p.key === 'string' && p.key.toLowerCase() !== 'istemplate')
    .map((p) => {
      if (typeof p.value === 'string') {
        return { ...p, value: replaceVars(p.value) };
      }
      if (Array.isArray(p.value)) {
        return {
          ...p,
          value: p.value.map((item) => (typeof item === 'string' ? replaceVars(item) : item)),
        };
      }
      return { ...p };
    });

  for (const bp of boardProperties) {
    const idx = mergedProps.findIndex(
      (ep) => ep.key.toLowerCase() === bp.key.toLowerCase()
    );
    if (idx >= 0) {
      mergedProps[idx] = { ...bp };
    } else {
      mergedProps.push({ ...bp });
    }
  }

  return { body, properties: mergedProps };
}
