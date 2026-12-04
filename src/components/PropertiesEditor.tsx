import React, { useState } from 'react';
import {
  AlignLeft,
  Calendar,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Hash,
  Link2,
  List,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import type { FrontmatterProperty, PropertyType } from '../../shared/types';
import { normalizeGanttLinks, normalizePropertyValue } from '../../shared/markdownUtils';
import { useTranslation } from '../i18n';
import { api } from '../api';

interface PropertiesEditorProps {
  properties: FrontmatterProperty[];
  allTags: string[];
  notePath?: string;
  aiEnabled?: boolean;
  onGenerateExcerpt?: () => Promise<string | null | void>;
  onChange: (updated: FrontmatterProperty[]) => void;
  onTagClick?: (tag: string) => void;
}

const PROPERTY_SUGGESTIONS = [
  'tags',
  'aliases',
  'status',
  'sendtarget',
  'isTemplate',
  'erstellt',
  'autor',
  'kategorie',
  'priorität',
  'favorit',
  'fällig',
];

export const PropertiesEditor: React.FC<PropertiesEditorProps> = ({
  properties,
  allTags,
  notePath,
  aiEnabled = false,
  onGenerateExcerpt,
  onChange,
  onTagClick,
}) => {
  const { t } = useTranslation();
  const [collapsed, setCollapsed] = useState(true);
  const [generatingExcerpt, setGeneratingExcerpt] = useState(false);
  const [excerptError, setExcerptError] = useState<string | null>(null);

  React.useEffect(() => {
    setCollapsed(true);
    setExcerptError(null);
  }, [notePath]);
  const [listInputs, setListInputs] = useState<Record<number, string>>({});

  const canGenerateExcerpt = Boolean(aiEnabled && notePath && notePath.toLowerCase().endsWith('.md'));
  const hasExcerptProp = properties.some((p) => p.key.toLowerCase() === 'excerpt');

  const handleTriggerGenerateExcerpt = async () => {
    if (!canGenerateExcerpt || generatingExcerpt || !notePath) return;
    setGeneratingExcerpt(true);
    setExcerptError(null);
    try {
      let generated: string | null | undefined;
      if (onGenerateExcerpt) {
        const res = await onGenerateExcerpt();
        if (typeof res === 'string') generated = res;
      } else {
        const res = await api.generateAiExcerpt(notePath);
        if (!res.ok || !res.excerpt) {
          throw new Error(res.error || 'Excerpt generation failed');
        }
        generated = res.excerpt;
      }

      if (typeof generated === 'string' && generated.trim()) {
        const idx = properties.findIndex((p) => p.key.toLowerCase() === 'excerpt');
        if (idx >= 0) {
          const next = properties.map((p, i) =>
            i === idx ? { ...p, type: 'text' as PropertyType, value: generated! } : p
          );
          onChange(next);
        } else {
          onChange([...properties, { key: 'excerpt', type: 'text', value: generated }]);
        }
      }
    } catch (err: any) {
      setExcerptError(err?.message || String(err));
    } finally {
      setGeneratingExcerpt(false);
    }
  };

  const updateProperty = (index: number, patch: Partial<FrontmatterProperty>) => {
    const next = properties.map((prop, i) => {
      if (i !== index) return prop;
      // Protect structured gantt_links from accidental mutation via generic inputs
      if (prop.key.toLowerCase() === 'gantt_links') return prop;
      const updatedKey = patch.key !== undefined ? patch.key : prop.key;
      const updatedType = patch.type !== undefined ? patch.type : prop.type;
      const rawVal = patch.value !== undefined ? patch.value : prop.value;
      return {
        key: updatedKey,
        type: updatedType,
        value: normalizePropertyValue(updatedKey, rawVal, updatedType),
      };
    });
    onChange(next);
  };

  const removeProperty = (index: number) => {
    const next = properties.filter((_, i) => i !== index);
    onChange(next);
  };

  const addProperty = () => {
    setCollapsed(false);
    // Find an unused suggested property name or default
    const existingKeys = new Set(properties.map((p) => p.key.toLowerCase()));
    const suggestion =
      PROPERTY_SUGGESTIONS.find((s) => !existingKeys.has(s)) ||
      `eigenschaft_${properties.length + 1}`;

    const defaultType: PropertyType =
      suggestion === 'tags' || suggestion === 'aliases'
        ? 'list'
        : suggestion === 'erstellt' || suggestion === 'fällig'
          ? 'date'
          : suggestion === 'favorit' || suggestion === 'sendtarget' || suggestion === 'isTemplate'
            ? 'checkbox'
            : suggestion === 'priorität'
              ? 'number'
              : 'text';

    const defaultValue =
      defaultType === 'list'
        ? []
        : defaultType === 'date'
          ? new Date().toISOString().slice(0, 10)
          : defaultType === 'checkbox'
            ? false
            : defaultType === 'number'
              ? 1
              : '';

    onChange([
      ...properties,
      {
        key: suggestion,
        type: defaultType,
        value: defaultValue,
      },
    ]);
  };

  const handleAddChip = (index: number, rawChip: string) => {
    const cleaned = rawChip.trim().replace(/^#+/, '');
    if (!cleaned) return;
    const prop = properties[index];
    const currentList = Array.isArray(prop.value)
      ? prop.value.map(String)
      : prop.value
        ? [String(prop.value)]
        : [];
    if (!currentList.includes(cleaned)) {
      updateProperty(index, { value: [...currentList, cleaned] });
    }
    setListInputs((prev) => ({ ...prev, [index]: '' }));
  };

  const handleRemoveChip = (index: number, chipToRemove: string) => {
    const prop = properties[index];
    const currentList = Array.isArray(prop.value) ? prop.value.map(String) : [];
    updateProperty(index, {
      value: currentList.filter((c) => c !== chipToRemove),
    });
  };

  const renderTypeIcon = (key: string, type: PropertyType) => {
    const lower = key.toLowerCase();
    if (lower === 'tags' || lower === 'tag') return <Tag size={14} />;
    switch (type) {
      case 'list':
        return <List size={14} />;
      case 'date':
        return <Calendar size={14} />;
      case 'checkbox':
        return <CheckSquare size={14} />;
      case 'number':
        return <Hash size={14} />;
      default:
        return <AlignLeft size={14} />;
    }
  };

  const visibleEntries = properties
    .map((prop, index) => ({ prop, index }))
    .filter(({ prop }) => !prop.key.startsWith('_'));

  return (
    <div className="properties-panel">
      <div className="properties-header">
        <button
          type="button"
          className="properties-toggle-btn"
          onClick={() => setCollapsed((c) => !c)}
          title={collapsed ? t('properties.expand') : t('properties.collapse')}
        >
          {collapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
          <SlidersHorizontal size={14} />
          <span>{t('properties.title')}</span>
          <span className="properties-count-badge">{visibleEntries.length}</span>
        </button>

        <button
          type="button"
          className="properties-add-inline-btn"
          onClick={addProperty}
          title={t('properties.addProperty')}
        >
          <Plus size={14} />
          <span>{t('properties.addProperty')}</span>
        </button>
      </div>

      {!collapsed && (
        <div className="properties-list">
          {visibleEntries.length === 0 ? (
            <div className="properties-empty">
              <span>{t('properties.empty')}</span>
              <button type="button" className="btn-link" onClick={addProperty}>
                {t('properties.addFirst')}
              </button>
            </div>
          ) : (
            visibleEntries.map(({ prop, index }) => {
              const isGanttLinksProp = prop.key.toLowerCase() === 'gantt_links';
              const isStructuredObjectProp = !isGanttLinksProp && prop.type === 'object';

              if (isGanttLinksProp) {
                const links = normalizeGanttLinks(prop.value);
                const count = links.length;
                const badgeText =
                  count === 1
                    ? t('properties.ganttLinksSingle', '1 Gantt-Verbindung (im Gantt bearbeiten)')
                    : t('properties.ganttLinksBadge', { count });
                const summaryTitle = links
                  .map((l) => `${l.target} (${l.type} ${l.offset >= 0 ? `+${l.offset}` : l.offset}d)`)
                  .join(', ');
                return (
                  <div key={index} className="property-row property-row-readonly">
                    <div className="property-key-cell">
                      <span className="property-type-icon" style={{ padding: '0 6px' }}>
                        <Link2 size={14} />
                      </span>
                      <span className="property-key-readonly" style={{ fontSize: '13px', fontWeight: 500 }}>
                        {prop.key}
                      </span>
                    </div>
                    <div className="property-value-cell">
                      <span
                        className="property-readonly-badge"
                        title={summaryTitle || undefined}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                          padding: '3px 9px',
                          borderRadius: '6px',
                          fontSize: '12px',
                          background: 'var(--bg-tertiary)',
                          color: 'var(--text-secondary)',
                          border: '1px solid var(--border-color)',
                        }}
                      >
                        <Link2 size={12} />
                        <span>{badgeText}</span>
                      </span>
                    </div>
                  </div>
                );
              }

              if (isStructuredObjectProp) {
                return (
                  <div key={index} className="property-row property-row-readonly">
                    <div className="property-key-cell">
                      <span className="property-type-icon" style={{ padding: '0 6px' }}>
                        <List size={14} />
                      </span>
                      <span className="property-key-readonly" style={{ fontSize: '13px', fontWeight: 500 }}>
                        {prop.key}
                      </span>
                    </div>
                    <div className="property-value-cell">
                      <span
                        className="property-readonly-badge"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                          padding: '3px 9px',
                          borderRadius: '6px',
                          fontSize: '12px',
                          background: 'var(--bg-tertiary)',
                          color: 'var(--text-secondary)',
                          border: '1px solid var(--border-color)',
                        }}
                      >
                        <span>{t('properties.structuredReadonly', 'Strukturiertes YAML-Objekt (schreibgeschützt)')}</span>
                      </span>
                    </div>
                  </div>
                );
              }

              const isTagProp =
                prop.key.toLowerCase() === 'tags' || prop.key.toLowerCase() === 'tag';
              const listValues = Array.isArray(prop.value)
                ? prop.value.map(String)
                : prop.value
                  ? [String(prop.value)]
                  : [];

              return (
                <div key={index} className="property-row">
                  <div className="property-key-cell">
                    <div className="property-type-selector" title={t('properties.typeChangeTitle')}>
                      <span className="property-type-icon">
                        {renderTypeIcon(prop.key, prop.type)}
                      </span>
                      <select
                        aria-label={t('properties.typeAria')}
                        value={prop.type}
                        onChange={(e) =>
                          updateProperty(index, { type: e.target.value as PropertyType })
                        }
                      >
                        <option value="text">{t('properties.typeText')}</option>
                        <option value="list">{t('properties.typeList')}</option>
                        <option value="date">{t('properties.typeDate')}</option>
                        <option value="checkbox">{t('properties.typeCheckbox')}</option>
                        <option value="number">{t('properties.typeNumber')}</option>
                      </select>
                    </div>

                    <input
                      type="text"
                      className="property-key-input"
                      value={prop.key}
                      list="property-key-suggestions"
                      placeholder={t('properties.namePlaceholder')}
                      onChange={(e) => updateProperty(index, { key: e.target.value })}
                    />
                  </div>

                  <div className="property-value-cell">
                    {prop.type === 'list' && (
                      <div className="property-chips-container">
                        {listValues.map((item) => (
                          <span
                            key={item}
                            className={`property-chip ${isTagProp ? 'tag-chip' : ''}`}
                          >
                            <span
                              className="chip-label"
                              onClick={() => isTagProp && onTagClick?.(item)}
                            >
                              {isTagProp ? `#${item.replace(/^#+/, '')}` : item}
                            </span>
                            <button
                              type="button"
                              className="chip-remove"
                              aria-label={`${item} entfernen`}
                              onClick={() => handleRemoveChip(index, item)}
                            >
                              <X size={12} />
                            </button>
                          </span>
                        ))}
                        <input
                          type="text"
                          className="property-chip-input"
                          placeholder={isTagProp ? '+ Tag (Enter)...' : '+ Wert (Enter)...'}
                          list={isTagProp ? 'vault-tag-suggestions' : undefined}
                          value={listInputs[index] || ''}
                          onChange={(e) =>
                            setListInputs((prev) => ({ ...prev, [index]: e.target.value }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ',') {
                              e.preventDefault();
                              handleAddChip(index, listInputs[index] || '');
                            } else if (
                              e.key === 'Backspace' &&
                              !(listInputs[index] || '') &&
                              listValues.length > 0
                            ) {
                              handleRemoveChip(index, listValues[listValues.length - 1]);
                            }
                          }}
                          onBlur={() => {
                            if ((listInputs[index] || '').trim()) {
                              handleAddChip(index, listInputs[index] || '');
                            }
                          }}
                        />
                      </div>
                    )}

                    {prop.type === 'checkbox' && (
                      <label className="property-checkbox-label">
                        <input
                          type="checkbox"
                          className="checkbox-custom"
                          checked={Boolean(prop.value)}
                          onChange={(e) =>
                            updateProperty(index, { value: e.target.checked })
                          }
                        />
                        <span className="property-checkbox-status">
                          {prop.value ? 'Aktiviert' : 'Deaktiviert'}
                        </span>
                      </label>
                    )}

                    {prop.type === 'date' && (
                      <input
                        type="date"
                        className="property-date-input"
                        value={String(prop.value || '')}
                        onChange={(e) => updateProperty(index, { value: e.target.value })}
                      />
                    )}

                    {prop.type === 'number' && (
                      <input
                        type="number"
                        className="property-number-input"
                        value={Number(prop.value ?? 0)}
                        onChange={(e) =>
                          updateProperty(index, { value: Number(e.target.value) })
                        }
                      />
                    )}

                    {prop.type === 'text' && (
                      <input
                        type="text"
                        className="property-text-input"
                        placeholder={t('properties.emptyPlaceholder')}
                        value={String(prop.value ?? '')}
                        onChange={(e) => updateProperty(index, { value: e.target.value })}
                      />
                    )}
                  </div>

                  {canGenerateExcerpt && prop.key.toLowerCase() === 'excerpt' && (
                    <button
                      type="button"
                      className={`property-ai-refresh-btn ${generatingExcerpt ? 'is-loading' : ''}`}
                      disabled={generatingExcerpt}
                      title={t('ai.regenerateExcerpt', 'KI-Auszug neu generieren')}
                      aria-label={t('ai.regenerateExcerpt', 'KI-Auszug neu generieren')}
                      onClick={() => void handleTriggerGenerateExcerpt()}
                    >
                      <RefreshCw size={13} className={generatingExcerpt ? 'spin' : ''} />
                    </button>
                  )}

                  <button
                    type="button"
                    className="property-delete-btn"
                    title={t('properties.deleteTitle')}
                    onClick={() => removeProperty(index)}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              );
            })
          )}

          {canGenerateExcerpt && !hasExcerptProp && (
            <div className="properties-ai-footer">
              <button
                type="button"
                className="properties-ai-generate-btn"
                disabled={generatingExcerpt}
                onClick={() => void handleTriggerGenerateExcerpt()}
              >
                {generatingExcerpt ? (
                  <RefreshCw size={13} className="spin" />
                ) : (
                  <Sparkles size={13} />
                )}
                <span>
                  {generatingExcerpt
                    ? t('ai.generatingExcerpt', 'Generiere KI-Auszug…')
                    : t('ai.generateExcerpt', 'KI-Auszug generieren')}
                </span>
              </button>
            </div>
          )}

          {excerptError && <div className="properties-ai-error">{excerptError}</div>}

          <datalist id="property-key-suggestions">
            {PROPERTY_SUGGESTIONS.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
          <datalist id="vault-tag-suggestions">
            {allTags.map((t) => (
              <option key={t} value={t} />
            ))}
          </datalist>
        </div>
      )}
    </div>
  );
};
