// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import {
  SearchableSelect,
  sortSearchableOptions,
  filterSearchableOptions,
} from './SearchableSelect';
import { BaseFilterPopover } from './BaseFilterPopover';
import { NewBaseModal } from './NewBaseModal';
import { I18nProvider } from '../../i18n';

describe('SearchableSelect, BaseFilterPopover & NewBaseModal real-time search and sorting', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    document.querySelectorAll('.searchable-select-dropdown').forEach((el) => el.remove());
  });

  it('sorts options alphabetically with Umlauts and numbers (localeCompare sensitivity: base)', () => {
    const unsorted = [
      { value: 'zebra', label: 'Zebra' },
      { value: 'aepfel', label: 'Äpfel' },
      { value: 'apfel', label: 'Apfel' },
      { value: 'oel', label: 'Öl' },
      { value: 'uebung', label: 'Übung' },
      { value: 'beta', label: 'beta' },
    ];
    const sorted = sortSearchableOptions(unsorted).map((o) => o.label);
    // With sensitivity: 'base', 'Apfel' and 'Äpfel' both sort before 'beta' and 'Zebra'
    expect(new Set(sorted.slice(0, 2))).toEqual(new Set(['Apfel', 'Äpfel']));
    expect(sorted[2]).toBe('beta');
    expect(sorted[sorted.length - 1]).toBe('Zebra');
  });

  it('filters options case-insensitively with substring match and optional leading # for tags', () => {
    const tagOpts = [
      { value: 'projekte/alpha', label: '#projekte/alpha' },
      { value: 'Übersicht', label: '#Übersicht' },
      { value: 'dringend', label: '#dringend' },
    ];

    expect(filterSearchableOptions(tagOpts, 'ALPHA', true).map((o) => o.value)).toEqual([
      'projekte/alpha',
    ]);
    expect(filterSearchableOptions(tagOpts, '#dring', true).map((o) => o.value)).toEqual([
      'dringend',
    ]);
    expect(filterSearchableOptions(tagOpts, 'übers', true).map((o) => o.value)).toEqual([
      'Übersicht',
    ]);
    expect(filterSearchableOptions(tagOpts, '   ', true)).toHaveLength(3);
  });

  it('supports keyboard navigation (ArrowDown, ArrowUp, Enter, Escape) and custom values', async () => {
    const onChange = vi.fn();
    const options = [
      { value: 'zeta', label: '#zeta' },
      { value: 'alpha', label: '#alpha' },
      { value: 'beta', label: '#beta' },
    ];

    await act(async () => {
      root.render(
        <SearchableSelect
          options={options}
          value=""
          onChange={onChange}
          stripLeadingHash={true}
          allowCustomValue={true}
          onCustomValueNormalize={(raw) => raw.trim().replace(/^#+/, '')}
          placeholder="Tag wählen..."
        />
      );
    });

    const input = container.querySelector('input[role="combobox"]') as HTMLInputElement;
    expect(input).toBeTruthy();

    // Focus opens dropdown immediately with sorted options
    await act(async () => {
      input.focus();
    });

    let renderedOpts = Array.from(
      document.body.querySelectorAll('.searchable-select-option')
    ).map((el) => el.textContent);
    expect(renderedOpts).toEqual(['#alpha', '#beta', '#zeta']);

    // ArrowDown twice -> highlights #beta (index 1), Enter selects it
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    expect(onChange).toHaveBeenCalledWith('beta');
    expect(document.body.querySelector('.searchable-select-dropdown')).toBeNull();

    // Reopen and type a custom tag not in the list
    const nativeInputSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value'
    )?.set;

    await act(async () => {
      input.focus();
      nativeInputSetter?.call(input, '#neu-tag');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    expect(onChange).toHaveBeenLastCalledWith('neu-tag');

    // Reopen via click and close via Escape
    await act(async () => {
      input.click();
    });
    expect(document.body.querySelector('.searchable-select-dropdown')).toBeTruthy();
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('.searchable-select-dropdown')).toBeNull();
  });

  it('integrates real-time sorted SearchableSelect in BaseFilterPopover for tags, folders, and properties', async () => {
    const onChangeRules = vi.fn();
    await act(async () => {
      root.render(
        <I18nProvider>
          <BaseFilterPopover
            isOpen={true}
            onClose={vi.fn()}
            rules={[
              { id: 'r1', field: 'file.hasTag', operator: '==', value: '' },
              { id: 'r2', field: 'file.inFolder', operator: '==', value: '' },
              { id: 'r3', field: 'status', operator: '==', value: '' },
            ]}
            onChangeRules={onChangeRules}
            availableProperties={[
              { key: 'status', label: 'Status' },
              { key: 'author', label: 'Author' },
            ]}
            vaultFolders={['Zentrum', 'Ämter', 'Arbeit']}
            vaultTags={['zukunft', 'arbeit', 'änderung']}
            vaultNotes={[{ path: 'A/Note.md', name: 'Note' }]}
            allFiles={[
              { path: 'A.md', properties: [{ key: 'status', value: 'Offen' }] },
              { path: 'B.md', properties: [{ key: 'status', value: 'Abgeschlossen' }] },
            ]}
          />
        </I18nProvider>
      );
    });

    const comboboxes = Array.from(
      container.querySelectorAll('input[role="combobox"]')
    ) as HTMLInputElement[];
    expect(comboboxes).toHaveLength(3);

    // 1. Tag combobox: sorted & filters in real time
    await act(async () => {
      comboboxes[0].focus();
    });
    let opts = Array.from(document.body.querySelectorAll('.searchable-select-option')).map(
      (el) => el.textContent
    );
    expect(opts).toEqual(['#änderung', '#arbeit', '#zukunft']);

    const nativeInputSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value'
    )?.set;
    await act(async () => {
      nativeInputSetter?.call(comboboxes[0], 'änd');
      comboboxes[0].dispatchEvent(new Event('input', { bubbles: true }));
    });
    opts = Array.from(
      document.body.querySelectorAll('.searchable-select-option:not(.searchable-select-custom-option)')
    ).map((el) => el.textContent);
    expect(opts).toEqual(['#änderung']);

    // Close via mousedown outside
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });

    // 2. Folder combobox: Root pinned at top, rest sorted
    await act(async () => {
      comboboxes[1].focus();
    });
    opts = Array.from(document.body.querySelectorAll('.searchable-select-option')).map(
      (el) => el.textContent
    );
    expect(opts.slice(1)).toEqual(['Ämter', 'Arbeit', 'Zentrum']);

    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });

    // 3. Property combobox: known values from allFiles sorted
    await act(async () => {
      comboboxes[2].focus();
    });
    opts = Array.from(document.body.querySelectorAll('.searchable-select-option')).map(
      (el) => el.textContent
    );
    expect(opts).toEqual(['Abgeschlossen', 'Offen']);
  });

  it('uses SearchableSelect for folder, tag, and note selection in NewBaseModal', async () => {
    const onCreate = vi.fn().mockResolvedValue(undefined);
    await act(async () => {
      root.render(
        <I18nProvider>
          <NewBaseModal
            isOpen={true}
            onClose={vi.fn()}
            onCreate={onCreate}
            vaultFolders={['Ziele', 'Alltag', 'Übungen']}
            vaultTags={['zwei', 'eins']}
            vaultNotes={[
              { path: 'B.md', name: 'Zeta' },
              { path: 'A.md', name: 'Alpha' },
            ]}
          />
        </I18nProvider>
      );
    });

    // Location & Folder scope both use SearchableSelect
    const initialCombos = container.querySelectorAll('input[role="combobox"]');
    expect(initialCombos.length).toBe(2);

    // Switch scope to Tag
    const radios = Array.from(
      container.querySelectorAll('input[type="radio"][name="new-base-scope"]')
    ) as HTMLInputElement[];
    await act(async () => {
      radios[1].click();
    });

    const tagCombo = container.querySelectorAll('input[role="combobox"]')[1] as HTMLInputElement;
    await act(async () => {
      tagCombo.focus();
    });
    const tagOptions = Array.from(document.body.querySelectorAll('.searchable-select-option')).map(
      (el) => el.textContent
    );
    expect(tagOptions).toEqual(['#eins', '#zwei']);

    // Switch scope to Linked Note
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      radios[2].click();
    });
    const noteCombo = container.querySelectorAll('input[role="combobox"]')[1] as HTMLInputElement;
    await act(async () => {
      noteCombo.focus();
    });
    const noteLabels = Array.from(
      document.body.querySelectorAll('.searchable-select-option-label')
    ).map((el) => el.textContent);
    expect(noteLabels).toEqual(['Alpha', 'Zeta']);
  });
});
