import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, Calendar, Clock } from 'lucide-react';
import { LaadView, createAdjustment, deleteAdjustment, getLaden } from '../services/api-client';
import LadenPanel from '../components/LadenPanel';
import LadenCharts from '../components/LadenCharts';
import { useHouseholdData } from '../data/HouseholdDataProvider';
import { usePlanAction } from '../data/use-plan-action';
import { homeView } from '../view/home-view';
import NextMomentCard from '../components/NextMomentCard';
import PreviousSessionCard from '../components/PreviousSessionCard';
import MomentSheet from '../components/MomentSheet';
import PushOffBanner from '../components/PushOffBanner';

/** Amber or red card for a missing link or charge point, with the way to fix it (spec 003 FR-016) */
function FixCard({ tone, title, text, action }: { tone: 'amber' | 'red'; title: string; text: string; action: string }) {
  const amber = tone === 'amber';
  return (
    <section
      className={`${
        amber ? 'bg-amber-50 dark:bg-amber-950/30 border-amber-200 dark:border-amber-900/60' : 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-900/60'
      } border rounded-2xl p-5 text-center`}
    >
      <div
        className={`w-10 h-10 rounded-full ${
          amber ? 'bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300' : 'bg-red-100 dark:bg-red-900/50 text-red-700 dark:text-red-300'
        } flex items-center justify-center mx-auto mb-3`}
      >
        <AlertTriangle className="w-5 h-5" aria-hidden="true" />
      </div>
      <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">{title}</h2>
      <p className="text-xs text-slate-600 dark:text-slate-400 mt-1 max-w-xs mx-auto">{text}</p>
      <Link
        to="/zonneplan"
        className={`mt-4 inline-block px-5 py-2.5 rounded-xl text-xs font-semibold transition-opacity focus-visible:ring-2 focus-visible:ring-emerald-500 ${
          amber ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 hover:opacity-95' : 'bg-red-600 text-white hover:bg-red-500'
        }`}
      >
        {action}
      </Link>
    </section>
  );
}

/** Placeholder while plan and link load: grey blocks, never made-up values */
function LoadingCard() {
  return (
    <section aria-busy="true" aria-label="Laadplan laden" className="bg-white dark:bg-slate-900 rounded-2xl p-5 border border-slate-200/90 dark:border-slate-800 shadow-sm space-y-4">
      <div className="h-3 w-32 rounded bg-slate-200 dark:bg-slate-800 motion-safe:animate-pulse" />
      <div className="h-8 w-48 rounded bg-slate-200 dark:bg-slate-800 motion-safe:animate-pulse" />
      <div className="h-3 w-56 rounded bg-slate-200 dark:bg-slate-800 motion-safe:animate-pulse" />
      <div className="flex gap-2">
        <div className="h-10 flex-1 rounded-xl bg-slate-100 dark:bg-slate-800 motion-safe:animate-pulse" />
        <div className="h-10 flex-1 rounded-xl bg-slate-100 dark:bg-slate-800 motion-safe:animate-pulse" />
      </div>
    </section>
  );
}

/** One of the two navigation tiles below the card */
function Tile({ to, icon, title, sub }: { to: string; icon: JSX.Element; title: string; sub: string }) {
  return (
    <Link
      to={to}
      className="bg-white dark:bg-slate-900 hover:bg-slate-50 dark:hover:bg-slate-800/80 p-4 rounded-2xl border border-slate-200/80 dark:border-slate-800 text-left transition-colors group shadow-xs focus-visible:ring-2 focus-visible:ring-emerald-500"
    >
      <div className="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center mb-2 group-hover:bg-emerald-100 dark:group-hover:bg-emerald-950/60 group-hover:text-emerald-600 dark:group-hover:text-emerald-400 transition-colors">
        {icon}
      </div>
      <div className="font-bold text-sm text-slate-900 dark:text-slate-100">{title}</div>
      <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{sub}</div>
    </Link>
  );
}

/** Home screen from the prototype: what happens next, one-tap exceptions, and what the last session saved (spec 007 US1, specs 003, 006, 008) */
export default function HomePage() {
  const { plan, link, savings, loadError, setPlan, reload } = useHouseholdData();
  const { busy, message, run } = usePlanAction();
  const [sheetOpen, setSheetOpen] = useState(false);
  const view = homeView(plan, link);
  const laden = useLaden();

  // Laadsturing via Home Assistant: its own home screen instead of the Zonneplan charge plans
  if (laden.view === undefined) {
    return (
      <div className="max-w-md mx-auto px-4 py-5 space-y-4">
        <LoadingCard />
      </div>
    );
  }
  if (laden.view) {
    return (
      <div className="max-w-md mx-auto px-4 py-5 space-y-4">
        <h1 className="sr-only">Laden</h1>
        <PushOffBanner />
        <LadenPanel view={laden.view} onChange={laden.set} />
        <LadenCharts view={laden.view} />
      </div>
    );
  }

  return (
    <div className="max-w-md mx-auto px-4 py-5 space-y-4">
      <h1 className="sr-only">Laadplanner</h1>
      <PushOffBanner />

      {view.card === 'loading' && (loadError ? <p role="alert" className="text-sm text-red-600 dark:text-red-400">{loadError}</p> : <LoadingCard />)}
      {view.card === 'notLinked' && (
        <FixCard
          tone="amber"
          title="Zonneplan is nog niet gekoppeld"
          text="Koppel met het Zonneplan-account van het huishouden om automatisch slim laden te starten."
          action="Koppel met Zonneplan"
        />
      )}
      {view.card === 'expired' && (
        <FixCard
          tone="red"
          title="Zonneplan-koppeling verlopen"
          text="Log opnieuw in, anders wordt er geen laadplan ingesteld zodra de auto wordt aangesloten."
          action="Opnieuw inloggen"
        />
      )}
      {view.card === 'noChargePoint' && (
        <FixCard tone="amber" title="Nog geen laadpaal gekozen" text="Kies welke laadpaal gebruikt wordt." action="Laadpaal kiezen" />
      )}
      {plan && (view.card === 'target' || view.card === 'planningOff' || view.card === 'noTarget') && (
        <NextMomentCard
          view={view}
          plan={plan}
          busy={busy}
          onSkip={(ldt) => run(() => createAdjustment('skip', ldt, ldt))}
          onUndo={(id) => run(() => deleteAdjustment(id))}
          onPickMoment={() => setSheetOpen(true)}
          onPlan={setPlan}
          onReload={reload}
        />
      )}
      {message && (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400 px-1">
          {message}
        </p>
      )}
      {/* Directly below the next moment (spec 008 FR-012); the fix cards come first while the link is not set up */}
      {savings && (view.card === 'target' || view.card === 'planningOff' || view.card === 'noTarget') && <PreviousSessionCard savings={savings} />}

      <div className="grid grid-cols-2 gap-3">
        <Tile
          to="/schedule"
          icon={<Calendar className="w-4 h-4" aria-hidden="true" />}
          title="Weekschema"
          sub={plan && !plan.autoPlanningEnabled ? 'Uitgeschakeld' : 'Vaste tijden beheren'}
        />
        <Tile to="/plan" icon={<Clock className="w-4 h-4" aria-hidden="true" />} title="Alle momenten" sub="Komende 7 dagen bekijken" />
      </div>

      <MomentSheet open={sheetOpen} onClose={() => setSheetOpen(false)} onSaved={setPlan} />
    </div>
  );
}

/** How often the laadsturing status is fetched again while the screen is open */
const LADEN_REFRESH_MS = 30_000;

/**
 * The laadsturing view: undefined while loading, null when the instance has none (original screens),
 * refreshed every 30 s while visible, on return to the app and on every push message.
 */
function useLaden() {
  const [view, setView] = useState<LaadView | null | undefined>(undefined);
  const load = useCallback(async () => {
    try {
      const res = await getLaden();
      if (res.success && res.data) setView(res.data.enabled ? (res.data as LaadView) : null);
      else setView((current) => (current === undefined ? null : current));
    } catch {
      setView((current) => (current === undefined ? null : current));
    }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') load();
    }, LADEN_REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') load();
    };
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === 'push') load();
    };
    document.addEventListener('visibilitychange', onVisible);
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      navigator.serviceWorker?.removeEventListener('message', onMessage);
    };
  }, [load]);

  return { view, set: setView as (view: LaadView) => void };
}
