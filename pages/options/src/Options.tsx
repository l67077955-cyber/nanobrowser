import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import '@src/Options.css';
import '@src/graphite.css';
import { withErrorBoundary, withSuspense } from '@extension/shared';
import { t } from '@extension/i18n';
import { FiSettings, FiCpu, FiShield, FiBookmark, FiLink } from 'react-icons/fi';
import { GeneralSettings } from './components/GeneralSettings';
import { ModelSettings } from './components/ModelSettings';
import { FirewallSettings } from './components/FirewallSettings';
import { MemorySettings } from './components/MemorySettings';
import { RemoteSettings } from './components/RemoteSettings';

type TabTypes = 'general' | 'models' | 'firewall' | 'memory' | 'remote';

const TABS: { id: TabTypes; icon: React.ComponentType<{ className?: string }>; label: string }[] = [
  { id: 'general', icon: FiSettings, label: t('options_tabs_general') },
  { id: 'models', icon: FiCpu, label: t('options_tabs_models') },
  { id: 'firewall', icon: FiShield, label: t('options_tabs_firewall') },
  { id: 'memory', icon: FiBookmark, label: t('options_tabs_memory') },
  { id: 'remote', icon: FiLink, label: t('options_tabs_remote') },
];

const SECTIONS: Record<TabTypes, React.ComponentType> = {
  general: GeneralSettings,
  models: ModelSettings,
  firewall: FirewallSettings,
  memory: MemorySettings,
  remote: RemoteSettings,
};

/** All settings on one sheet; the index on the left jumps to a section and marks the one in view */
const Options = () => {
  const [current, setCurrent] = useState<TabTypes>('general');
  const indexRef = useRef<HTMLDivElement>(null);
  const jumpTimer = useRef<number>();

  useLayoutEffect(() => {
    const index = indexRef.current;
    const link = index?.querySelector<HTMLElement>('a[aria-current]');
    if (!index || !link) return;
    const align = () => {
      index.style.setProperty('--mark-x', `${link.offsetLeft}px`);
      index.style.setProperty('--mark-y', `${link.offsetTop}px`);
      index.style.setProperty('--mark-width', `${link.offsetWidth}px`);
      index.style.setProperty('--mark-height', `${link.offsetHeight}px`);
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(index);
    observer.observe(link);
    return () => observer.disconnect();
  }, [current]);

  const jumpTo = (id: TabTypes) => {
    const section = document.getElementById(id);
    if (!section) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    setCurrent(id);
    window.clearTimeout(jumpTimer.current);
    jumpTimer.current = reduced ? undefined : window.setTimeout(() => (jumpTimer.current = undefined), 400);
    section.scrollIntoView({ behavior: reduced ? 'instant' : 'smooth' });
    history.replaceState(null, '', `#${id}`);
  };

  useEffect(() => {
    // a link to a section, e.g. options/index.html#models
    const wanted = window.location.hash.slice(1);
    if (TABS.some(tab => tab.id === wanted)) document.getElementById(wanted)?.scrollIntoView();

    const sections = TABS.map(tab => document.getElementById(tab.id)).filter((el): el is HTMLElement => !!el);
    // the section in view is the last one whose top has passed the upper third of the window
    const update = () => {
      const line = window.innerHeight / 3;
      let inView = sections[0]?.id;
      for (const section of sections) if (section.getBoundingClientRect().top <= line) inView = section.id;
      if (inView) setCurrent(inView as TabTypes);
    };
    const release = () => {
      window.clearTimeout(jumpTimer.current);
      jumpTimer.current = undefined;
      update();
    };
    const onScroll = () => {
      if (jumpTimer.current === undefined) return update();
      window.clearTimeout(jumpTimer.current);
      jumpTimer.current = window.setTimeout(release, 160);
    };
    update();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('wheel', release, { passive: true });
    window.addEventListener('touchmove', release, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      window.clearTimeout(jumpTimer.current);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('wheel', release);
      window.removeEventListener('touchmove', release);
      window.removeEventListener('resize', update);
    };
  }, []);

  return (
    <div className="nb-options flex min-h-screen text-left text-nb-ink">
      <nav className="nb-opt-nav shrink-0" aria-label={t('options_nav_header')}>
        <div className="sticky top-0" ref={indexRef}>
          <div className="nb-opt-brand">
            <img src="/icon-128.png" alt="" className="size-[18px]" />
            {t('options_nav_header')}
          </div>
          {TABS.map((item, index) => (
            <a
              key={item.id}
              href={`#${item.id}`}
              aria-current={current === item.id || undefined}
              onClick={e => {
                e.preventDefault();
                jumpTo(item.id);
              }}>
              <item.icon />
              <span>{item.label}</span>
              <small>{String(index + 1).padStart(2, '0')}</small>
            </a>
          ))}
        </div>
      </nav>

      <main className="min-w-0 flex-1">
        <div className="mx-auto">
          {TABS.map(({ id }) => {
            const Section = SECTIONS[id];
            return (
              <section key={id} id={id} className="nb-opt-section">
                <Section />
              </section>
            );
          })}
        </div>
      </main>
    </div>
  );
};

export default withErrorBoundary(withSuspense(Options, <div>Loading...</div>), <div>Error Occurred</div>);
