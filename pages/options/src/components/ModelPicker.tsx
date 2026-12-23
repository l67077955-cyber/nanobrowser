import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { t } from '@extension/i18n';

export interface ModelOption {
  /** what is stored when the option is picked, e.g. `provider>model` */
  value: string;
  /** what the option shows */
  label: string;
  /** the provider a model belongs to; options of one provider are listed together */
  group?: string;
}

interface ModelPickerProps {
  id: string;
  value: string;
  options: ModelOption[];
  /** shown when nothing is chosen, and offered as the first entry to clear the choice */
  placeholder: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}

/**
 * A model field that opens a list with a search box: type to filter by provider or model, ↑/↓ to move,
 * Enter to pick, Esc to close the list only. The list is the models a provider offers, which is why it is
 * searched instead of scrolled.
 */
export const ModelPicker = ({ id, value, options, placeholder, disabled, onChange }: ModelPickerProps) => {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const entries = useMemo(() => [{ value: '', label: placeholder }, ...options], [options, placeholder]);
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return entries;
    return entries.filter(entry => `${entry.group ?? ''} ${entry.label} ${entry.value}`.toLowerCase().includes(needle));
  }, [entries, query]);
  const selected = useMemo(() => entries.find(entry => entry.value === value), [entries, value]);

  // the highlighted row starts on the chosen model, or on the first row when the search hides it
  useEffect(() => {
    const index = filtered.findIndex(entry => entry.value === value);
    setActive(query.trim() ? 0 : index >= 0 ? index : 0);
  }, [filtered, query, value]);

  useEffect(() => {
    if (!open) return;
    searchRef.current?.focus();
    itemRefs.current[active]?.scrollIntoView({ block: 'nearest' });
  }, [open, active]);

  // a click anywhere else closes the list, as the provider dropdown of this page does
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open]);

  const openList = () => {
    setQuery('');
    setOpen(true);
  };

  const choose = (next: string) => {
    setOpen(false);
    if (next !== value) onChange(next);
  };

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!filtered.length) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive(current => (current + step + filtered.length) % filtered.length);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const entry = filtered[active];
      if (entry) choose(entry.value);
      return;
    }
    if (event.key === 'Escape') {
      // only the list closes; the settings around it stay as they are
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    }
  };

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      openList();
    }
  };

  const matches = filtered.filter(entry => entry.value !== '').length;

  return (
    <div className="relative flex-1" ref={rootRef}>
      <button
        id={id}
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={t('options_models_picker_open')}
        onClick={() => (open ? setOpen(false) : openList())}
        onKeyDown={onTriggerKeyDown}
        className={`flex w-full items-center justify-between gap-2 rounded-md border border-nb-line bg-nb-tile-2 px-3 py-2 text-left text-sm text-nb-ink outline-none focus:border-nb-llm disabled:cursor-not-allowed disabled:text-nb-muted`}>
        <span className={`min-w-0 truncate ${selected?.value ? '' : 'text-nb-muted'}`}>
          {selected?.label ?? placeholder}
        </span>
        <span aria-hidden="true" className={`shrink-0 text-nb-muted transition-transform ${open ? 'rotate-180' : ''}`}>
          ▾
        </span>
      </button>

      {open && (
        <div
          className={`absolute inset-x-0 z-20 mt-1 overflow-hidden rounded-md border border-nb-line`}
          // the tile colour is translucent, which lets the row behind show through a list that sits on top of it
          style={{ boxShadow: 'var(--nb-pop)', backgroundColor: 'var(--nb-page-start)' }}>
          <div className={`border-b border-nb-hair p-2`}>
            <input
              ref={searchRef}
              type="text"
              value={query}
              spellCheck={false}
              autoComplete="off"
              aria-label={t('options_models_picker_search')}
              placeholder={t('options_models_picker_search')}
              onChange={event => setQuery(event.target.value)}
              onKeyDown={onSearchKeyDown}
              className={`w-full rounded-md border border-nb-line bg-nb-tile-2 px-2 py-1 text-sm text-nb-ink outline-none focus:border-nb-llm`}
            />
          </div>

          <div role="listbox" aria-label={t('options_models_picker_open')} className={`max-h-60 overflow-y-auto py-1`}>
            {filtered.length === 0 ? (
              <p className={`px-3 py-4 text-center text-xs text-nb-muted`}>{t('options_models_picker_empty')}</p>
            ) : (
              filtered.map((entry, index) => {
                const previous = filtered[index - 1];
                const head = entry.group && entry.group !== previous?.group ? entry.group : null;
                const isCurrent = entry.value === value;
                return (
                  <div key={entry.value || 'none'}>
                    {head && (
                      <div
                        className={`px-3 pb-1 pt-2 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-nb-muted`}>
                        {head}
                      </div>
                    )}
                    <button
                      ref={node => {
                        itemRefs.current[index] = node;
                      }}
                      type="button"
                      role="option"
                      aria-selected={isCurrent}
                      onMouseEnter={() => setActive(index)}
                      onClick={() => choose(entry.value)}
                      className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm ${
                        index === active ? 'bg-nb-track text-nb-ink' : 'text-nb-ink-2'
                      } ${isCurrent ? 'font-semibold' : ''}`}>
                      <span className={`min-w-0 flex-1 truncate`}>{entry.label}</span>
                      {isCurrent && <span aria-hidden="true">{'\u2713'}</span>}
                    </button>
                  </div>
                );
              })
            )}
          </div>

          <div
            className={`flex items-center justify-between gap-2 border-t border-nb-hair px-3 py-1 text-[11px] text-nb-muted`}>
            <span>{t('options_models_picker_count', [String(matches)])}</span>
            <span>{t('options_models_picker_keys')}</span>
          </div>
        </div>
      )}
    </div>
  );
};
