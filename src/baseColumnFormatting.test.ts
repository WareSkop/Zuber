import { describe, it, expect } from 'vitest';
import { resolveCellLink } from './base/baseCellFormat';
import { parseBaseYaml, stringifyBaseYaml } from './base/baseConfig';

describe('resolveCellLink', () => {
  it('auto-detects http, https, mailto, and markdown links in default mode', () => {
    expect(resolveCellLink('https://192.168.1.1/ui')).toEqual({
      href: 'https://192.168.1.1/ui',
      label: 'https://192.168.1.1/ui',
    });
    expect(resolveCellLink('http://nas.local:5000')).toEqual({
      href: 'http://nas.local:5000',
      label: 'http://nas.local:5000',
    });
    expect(resolveCellLink('mailto:admin@example.com')).toEqual({
      href: 'mailto:admin@example.com',
      label: 'mailto:admin@example.com',
    });
    expect(resolveCellLink('[Router WebUI](https://192.168.1.1)')).toEqual({
      href: 'https://192.168.1.1',
      label: 'Router WebUI',
    });
  });

  it('rejects unsafe protocols like javascript: and data:', () => {
    expect(resolveCellLink('javascript:alert(1)')).toBeNull();
    expect(resolveCellLink('javascript:alert(1)', 'link')).toBeNull();
    expect(resolveCellLink('data:text/html,<script>alert(1)</script>', 'url')).toBeNull();
    expect(resolveCellLink('[Click](javascript:alert(1))', 'link')).toBeNull();
  });

  it('resolves bare IPs and hostnames when column type is link/url', () => {
    expect(resolveCellLink('192.168.1.1')).toBeNull();
    expect(resolveCellLink('192.168.1.1', 'link')).toEqual({
      href: 'http://192.168.1.1',
      label: '192.168.1.1',
    });
    expect(resolveCellLink('192.168.1.10:8080/status', 'url')).toEqual({
      href: 'http://192.168.1.10:8080/status',
      label: '192.168.1.10:8080/status',
    });
    expect(resolveCellLink('switch.local', 'link')).toEqual({
      href: 'http://switch.local',
      label: 'switch.local',
    });
    expect(resolveCellLink('example.com/docs', 'link')).toEqual({
      href: 'https://example.com/docs',
      label: 'example.com/docs',
    });
  });

  it('suppresses auto-linking when column type is explicitly text', () => {
    expect(resolveCellLink('https://example.com', 'text')).toBeNull();
    expect(resolveCellLink('[Docs](https://example.com)', 'text')).toBeNull();
  });
});

describe('Base column formatting YAML round-trip', () => {
  it('parses and serializes align, bold, italic, monospace, bgColor, and type', () => {
    const raw = `
properties:
  url:
    displayName: Web-UI
    type: link
    align: center
    bgColor: blue
  ip:
    monospace: true
    bold: true
    align: right
    bgColor: subtle
views:
  - type: table
    name: Geräte
    order:
      - file.name
      - ip
      - url
`;
    const parsed = parseBaseYaml(raw);
    expect(parsed.properties?.url).toMatchObject({
      displayName: 'Web-UI',
      type: 'link',
      align: 'center',
      bgColor: 'blue',
    });
    expect(parsed.properties?.ip).toMatchObject({
      monospace: true,
      bold: true,
      align: 'right',
      bgColor: 'subtle',
    });

    const serialized = stringifyBaseYaml(parsed);
    const reparsed = parseBaseYaml(serialized);
    expect(reparsed.properties?.url).toMatchObject({
      displayName: 'Web-UI',
      type: 'link',
      align: 'center',
      bgColor: 'blue',
    });
    expect(reparsed.properties?.ip).toMatchObject({
      monospace: true,
      bold: true,
      align: 'right',
      bgColor: 'subtle',
    });
  });

  it('omits default formatting values (left align, default bgColor, false flags) on stringify', () => {
    const yaml = stringifyBaseYaml({
      properties: {
        ip: {
          align: 'left',
          bgColor: 'default',
          bold: false,
          italic: false,
          monospace: false,
        },
      },
      views: [{ type: 'table', name: 'Table' }],
    });
    expect(yaml).not.toContain('align:');
    expect(yaml).not.toContain('bgColor:');
    expect(yaml).not.toContain('bold:');
  });
});
