export interface ResolvedCellLink {
  href: string;
  label: string;
}

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'ssh:', 'ftp:', 'ftps:', 'tel:']);

const MARKDOWN_LINK_RE = /^\[([^\]]+)\]\(([^)\s]+)\)$/;
const EXPLICIT_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):(.*)$/;
const BARE_IPV4_RE =
  /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?::\d{1,5})?(?:\/[^\s]*)?$/;
const BARE_HOST_RE =
  /^(?:localhost|(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,})(?::\d{1,5})?(?:\/[^\s]*)?$/;

function isSafeHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  const schemeMatch = trimmed.match(EXPLICIT_SCHEME_RE);
  if (!schemeMatch) return false;
  const proto = `${schemeMatch[1].toLowerCase()}:`;
  if (!ALLOWED_PROTOCOLS.has(proto)) return false;

  if (proto === 'http:' || proto === 'https:' || proto === 'ftp:' || proto === 'ftps:' || proto === 'ssh:') {
    if (!trimmed.slice(proto.length).startsWith('//')) return false;
    try {
      const parsed = new URL(trimmed);
      return Boolean(parsed.hostname);
    } catch {
      return false;
    }
  }

  // mailto: / tel:
  return schemeMatch[2].trim().length > 0;
}

/**
 * Resolves a Base property value into a safe clickable hyperlink if applicable.
 *
 * Modes (via propertyType):
 * - 'link' | 'url': Explicit link column — accepts safe URLs, Markdown links, and bare domains/IPs (e.g. 192.168.1.1).
 * - 'text': Explicit plain text — never auto-links.
 * - undefined / other: Auto-detects safe http(s)/mailto URLs and Markdown links [label](url).
 */
export function resolveCellLink(rawValue: unknown, propertyType?: string): ResolvedCellLink | null {
  if (typeof rawValue !== 'string') return null;
  const trimmed = rawValue.trim();
  if (!trimmed) return null;

  const normalizedType = typeof propertyType === 'string' ? propertyType.trim().toLowerCase() : '';
  if (normalizedType === 'text') {
    return null;
  }

  const isExplicitLink = normalizedType === 'link' || normalizedType === 'url';

  // 1. Markdown link: [Label](url)
  const mdMatch = trimmed.match(MARKDOWN_LINK_RE);
  if (mdMatch) {
    const label = mdMatch[1].trim();
    const rawTarget = mdMatch[2].trim();
    if (isSafeHref(rawTarget)) {
      return { href: rawTarget, label: label || rawTarget };
    }
    if (isExplicitLink && !EXPLICIT_SCHEME_RE.test(rawTarget)) {
      const candidate = normalizeBareUrl(rawTarget);
      if (candidate && isSafeHref(candidate)) {
        return { href: candidate, label: label || rawTarget };
      }
    }
    return null;
  }

  // 2. Explicit scheme (http://, https://, mailto:, ssh://, ...)
  if (EXPLICIT_SCHEME_RE.test(trimmed)) {
    // Special case: bare host:port like "localhost:8080" or "router.local:8443" matches EXPLICIT_SCHEME_RE!
    const hostPortPrefix = trimmed.match(/^([a-zA-Z0-9.-]+):(\d{1,5})(\/.*)?$/);
    if (hostPortPrefix && isExplicitLink) {
      const candidate = normalizeBareUrl(trimmed);
      if (candidate && isSafeHref(candidate)) {
        return { href: candidate, label: trimmed };
      }
    }

    if (isSafeHref(trimmed)) {
      return { href: trimmed, label: trimmed };
    }
    return null;
  }

  // 3. Explicit link column with bare domain or IP (e.g. "192.168.1.1", "nas.local", "example.com/ui")
  if (isExplicitLink) {
    const candidate = normalizeBareUrl(trimmed);
    if (candidate && isSafeHref(candidate)) {
      return { href: candidate, label: trimmed };
    }
  }

  return null;
}

function normalizeBareUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (BARE_IPV4_RE.test(trimmed)) {
    return `http://${trimmed}`;
  }
  if (BARE_HOST_RE.test(trimmed)) {
    const lower = trimmed.toLowerCase();
    const isLocal =
      lower === 'localhost' ||
      lower.startsWith('localhost:') ||
      lower.startsWith('localhost/') ||
      /\.local(?::\d+)?(?:\/|$)/.test(lower);
    return `${isLocal ? 'http' : 'https'}://${trimmed}`;
  }
  return null;
}
