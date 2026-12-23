import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { isCharging, kw } from '../view/laden-view';
import { Moon, Settings, Sun, Zap } from 'lucide-react';
import { useHouseholdData } from '../data/HouseholdDataProvider';
import { headerCarStatus } from '../view/home-view';
import { useLaden } from '../data/LadenProvider';
import { useTheme } from '../theme';

const DOT_CLASS = {
  none: '',
  grey: 'bg-slate-400',
  green: 'bg-emerald-500',
  red: 'bg-red-500'
} as const;

/** Sticky app header from the prototype: name + car status (→ home), theme and settings buttons (spec 007 FR-002, US7) */
export default function Header() {
  const { plan, link } = useHouseholdData();
  const { pathname } = useLocation();
  // The server's version (commit + build time) when it has one, else this bundle's own build moment
  const [version, setVersion] = useState(__APP_VERSION__);
  useEffect(() => {
    fetch('/api/health')
      .then((res) => res.json())
      .then((json) => {
        const v = json?.data?.version;
        if (typeof v === 'string' && v !== 'dev') setVersion(json.data.buildTime ? `${v} · ${json.data.buildTime}` : v);
      })
      .catch(() => undefined);
  }, []);
  const { theme, toggle } = useTheme();
  const laden = useLaden().view;
  // With the laadsturing the Zonneplan charger is not used: show the Zaptec's state, or nothing while loading
  const status =
    laden === undefined
      ? { dot: 'none' as const, text: null, pulse: false }
      : laden
        ? laden.connected
          ? isCharging(laden)
            ? { dot: 'green' as const, text: `Laadt · ${kw(laden.readings?.chargePowerW)}`, pulse: true }
            : { dot: 'green' as const, text: 'Auto aangesloten', pulse: false }
          : { dot: 'grey' as const, text: 'Geen auto aangesloten', pulse: false }
        : headerCarStatus(plan, link);
  const onSettings = pathname === '/settings' || pathname === '/zonneplan';

  return (
    <header className="sticky top-0 z-30 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border-b border-slate-200/80 dark:border-slate-800 transition-colors safe-top">
      <div className="max-w-md mx-auto px-4 h-14 flex items-center justify-between">
        <Link to="/" className="flex items-center gap-2.5 text-left rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 group">
          <div className="w-8 h-8 rounded-xl bg-emerald-600 dark:bg-emerald-500 text-white flex items-center justify-center shrink-0 shadow-xs group-hover:bg-emerald-500 transition-colors">
            <Zap className="w-4 h-4 fill-white" aria-hidden="true" />
          </div>
          <div>
            <span className="font-bold text-base tracking-tight text-slate-900 dark:text-slate-100 leading-tight flex items-baseline gap-1.5">
              Laadplanner
              <span className="text-[0.625rem] font-medium tracking-normal text-slate-500 dark:text-slate-400 tabular-nums">{version}</span>
            </span>
            {status.text && (
              <span className="text-[0.6875rem] text-slate-500 dark:text-slate-400 font-medium flex items-center gap-1.5">
                <span className={`w-1.5 h-1.5 rounded-full ${DOT_CLASS[status.dot]} ${status.pulse ? 'motion-safe:animate-pulse' : ''}`} aria-hidden="true" />
                <span>{status.text}</span>
              </span>
            )}
          </div>
        </Link>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={toggle}
            aria-label={theme === 'dark' ? 'Licht thema' : 'Donker thema'}
            title={theme === 'dark' ? 'Licht thema' : 'Donker thema'}
            className="p-2 text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
          >
            {theme === 'dark' ? <Sun className="w-4 h-4" aria-hidden="true" /> : <Moon className="w-4 h-4" aria-hidden="true" />}
          </button>
          <Link
            to="/settings"
            aria-label="Instellingen"
            title="Instellingen"
            aria-current={onSettings ? 'page' : undefined}
            className={`p-2 rounded-xl transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
              onSettings
                ? 'bg-slate-200 dark:bg-slate-700 text-slate-900 dark:text-white'
                : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <Settings className="w-4 h-4" aria-hidden="true" />
          </Link>
        </div>
      </div>
    </header>
  );
}
