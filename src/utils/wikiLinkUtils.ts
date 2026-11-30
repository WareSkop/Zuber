import { stripZencExt } from '../crypto/folderCrypto';

export interface VaultFileLike {
  path: string;
  name?: string;
  basename?: string;
  extension?: string;
}

function normalizePath(p: string): string {
  return stripZencExt(p).replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * Computes the shortest unambiguous Wiki-Link target for a vault file,
 * compatible with VaultService.resolveWikiTarget:
 * - Strips `.md` for Markdown files.
 * - Retains extensions (e.g. `.pdf`, `.canvas`, `.png`) for non-Markdown files.
 * - Uses the short filename/basename if unique across the vault, otherwise the full path.
 */
export function computeWikiLinkTarget(
  targetPath: string,
  allFiles: VaultFileLike[] = []
): string {
  const cleanPath = normalizePath(targetPath);
  const isMd = /\.md$/i.test(cleanPath);
  const fullTarget = isMd ? cleanPath.replace(/\.md$/i, '') : cleanPath;
  const lastSlash = fullTarget.lastIndexOf('/');
  const shortName = lastSlash >= 0 ? fullTarget.slice(lastSlash + 1) : fullTarget;
  const shortLower = shortName.toLowerCase();

  let duplicateCount = 0;
  for (const f of allFiles) {
    const fClean = normalizePath(f.path);
    const fIsMd = /\.md$/i.test(fClean);
    const fTarget = fIsMd ? fClean.replace(/\.md$/i, '') : fClean;
    const fSlash = fTarget.lastIndexOf('/');
    const fShort = (fSlash >= 0 ? fTarget.slice(fSlash + 1) : fTarget).toLowerCase();
    if (fShort === shortLower) {
      duplicateCount++;
      if (duplicateCount > 1) {
        return fullTarget;
      }
    }
  }

  return shortName;
}

/**
 * Formats a Wiki-Link for a selected text range and target vault file:
 * - Returns `[[Target]]` if trimmed selected text matches the target or its display name (case-insensitive).
 * - Returns `[[Target|Selected Text]]` if the selected text differs (preserving the alias).
 */
export function formatWikiLinkWithSelection(
  targetPath: string,
  selectedText: string,
  allFiles: VaultFileLike[] = []
): string {
  const target = computeWikiLinkTarget(targetPath, allFiles);
  const lastSlash = target.lastIndexOf('/');
  const targetDisplayName = lastSlash >= 0 ? target.slice(lastSlash + 1) : target;
  const trimmed = selectedText.trim();

  if (
    !trimmed ||
    trimmed.toLowerCase() === target.toLowerCase() ||
    trimmed.toLowerCase() === targetDisplayName.toLowerCase()
  ) {
    return `[[${target}]]`;
  }

  return `[[${target}|${trimmed}]]`;
}
