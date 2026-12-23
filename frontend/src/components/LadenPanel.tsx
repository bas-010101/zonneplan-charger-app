import { useEffect, useState } from 'react';
import { BatteryCharging, Car, Clock, Plug, Power, Sparkles, Sun, Zap } from 'lucide-react';
import { CarId, LaadModus, LaadView, putLaden } from '../services/api-client';
import { euro, historyTotals, isCharging, kw, kwh, readyDays, slotRanges, solarPeakText } from '../view/laden-view';

const MODES: { id: LaadModus; label: string; sub: string; icon: JSX.Element }[] = [
  { id: 'slim', label: 'Slim', sub: 'Zon, rest goedkoopst', icon: <Sparkles className="w-4 h-4" aria-hidden="true" /> },
  { id: 'zon', label: 'Rustig op zon', sub: 'Vanaf 1,5 kW over', icon: <Sun className="w-4 h-4" aria-hidden="true" /> },
  { id: 'goedkoop', label: 'Goedkoopst', sub: 'Klaar op tijd', icon: <Clock className="w-4 h-4" aria-hidden="true" /> },
  { id: 'direct', label: 'Direct', sub: 'Vol vermogen', icon: <Zap className="w-4 h-4" aria-hidden="true" /> },
  { id: 'uit', label: 'Uit', sub: 'Laden stoppen', icon: <Power className="w-4 h-4" aria-hidden="true" /> }
];

const card = 'bg-white dark:bg-slate-900 rounded-2xl p-5 border border-slate-200/90 dark:border-slate-800 shadow-sm';
const chip = (active: boolean, disabled = false) =>
  `flex-1 rounded-xl px-3 py-2.5 text-left border transition-colors focus-visible:ring-2 focus-visible:ring-emerald-500 ${
    disabled
      ? 'opacity-40 cursor-not-allowed border-slate-200 dark:border-slate-800'
      : active
        ? 'bg-emerald-600 border-emerald-600 text-white'
        : 'bg-slate-50 dark:bg-slate-800/60 border-slate-200 dark:border-slate-700 hover:border-emerald-400'
  }`;

/**
 * Home screen of the laadsturing via Home Assistant: status of the charger and the car, and the household's
 * choices (car, mode, Kia percentage, ready time). Every choice is sent at once and applied by the backend.
 */
export default function LadenPanel({ view, onChange }: { view: LaadView; onChange: (view: LaadView) => void }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [target, setTarget] = useState(view.kiaTargetPct);
  useEffect(() => setTarget(view.kiaTargetPct), [view.kiaTargetPct]);
  const [soc, setSoc] = useState<number | null>(view.socInputPct);
  useEffect(() => setSoc(view.socInputPct), [view.socInputPct]);
  const [amps, setAmps] = useState(view.directCurrentA);
  useEffect(() => setAmps(view.directCurrentA), [view.directCurrentA, view.car]);

  const car = view.cars.find((c) => c.id === view.car);
  const r = view.readings;
  const charging = isCharging(view);

  async function choose(choice: Parameters<typeof putLaden>[0]) {
    setBusy(true);
    setMessage(null);
    try {
      const res = await putLaden(choice);
      if (res.success && res.data) onChange(res.data);
      else setMessage(res.error?.message ?? 'Opslaan mislukt.');
    } catch {
      setMessage('Opslaan mislukt. Ben je online?');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <section
        className={charging ? `${card} !border-emerald-500 ring-2 ring-emerald-500/40 dark:!border-emerald-500` : card}
        aria-live="polite"
      >
        {charging && (
          <div className="-mx-5 -mt-5 mb-4 rounded-t-2xl bg-emerald-600 text-white px-5 py-3 flex items-center gap-3">
            <span className="relative flex w-3 h-3" aria-hidden="true">
              <span className="absolute inline-flex w-full h-full rounded-full bg-white opacity-75 motion-safe:animate-ping" />
              <span className="relative inline-flex w-3 h-3 rounded-full bg-white" />
            </span>
            <div className="flex-1">
              <div className="font-bold">Zaptec laadt</div>
              <div className="text-xs text-emerald-50">
                {kw(r?.chargePowerW)}
                {view.currentA ? ` · ${view.currentA} A` : ''} · {kwh(r?.sessionEnergyWh)} deze sessie
              </div>
            </div>
            <BatteryCharging className="w-6 h-6 motion-safe:animate-pulse" aria-hidden="true" />
          </div>
        )}
        <div className="flex items-center gap-3">
          <div
            className={`w-10 h-10 rounded-full flex items-center justify-center ${
              view.connected ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300' : 'bg-slate-100 dark:bg-slate-800 text-slate-500'
            }`}
          >
            {charging ? <BatteryCharging className="w-5 h-5" aria-hidden="true" /> : <Plug className="w-5 h-5" aria-hidden="true" />}
          </div>
          <div>
            <div className="text-xs text-slate-500 dark:text-slate-400">{view.connected ? `${car?.name ?? 'Auto'} aangesloten${view.carDetected ? ' (herkend)' : ''}` : 'Geen auto aangesloten'}</div>
            <div className="text-xl font-bold">{view.connected ? (charging ? `Laadt met ${kw(r?.chargePowerW)}` : view.done ? 'Klaar' : 'Wacht') : 'Laadpaal vrij'}</div>
          </div>
        </div>

        {view.connected && view.reason && <p className="text-sm text-slate-700 dark:text-slate-300 mt-3">{view.reason}</p>}
        {view.connected && view.mode === 'goedkoop' && view.plannedSlots.length > 0 && (
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-2">Gepland: {slotRanges(view.plannedSlots).join(', ')}</p>
        )}

        <dl className="grid grid-cols-3 gap-2 mt-4 text-center">
          <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-2">
            <dt className="text-[11px] text-slate-500">Deze sessie</dt>
            <dd className="font-semibold text-sm">{kwh(r?.sessionEnergyWh)}</dd>
          </div>
          <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-2">
            <dt className="text-[11px] text-slate-500">Over (zon)</dt>
            <dd className="font-semibold text-sm">{kw(r ? (r.gridExportW ?? 0) - (r.gridImportW ?? 0) : null)}</dd>
          </div>
          <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-2">
            <dt className="text-[11px] text-slate-500">Accu {car?.name ?? ''}</dt>
            <dd className="font-semibold text-sm">{view.socPct !== null ? `${view.socEstimated ? '≈ ' : ''}${Math.round(view.socPct)}%` : '–'}</dd>
          </div>
        </dl>
        {view.lastError && (
          <p role="alert" className="text-xs text-red-600 dark:text-red-400 mt-3">
            {view.lastError}
          </p>
        )}
      </section>

      <section className={card}>
        <h2 className="text-sm font-bold mb-3 flex items-center gap-2">
          <Car className="w-4 h-4" aria-hidden="true" /> Welke auto?
        </h2>
        <div className="flex gap-2" role="radiogroup" aria-label="Auto">
          {view.cars.map((c) => (
            <button
              key={c.id}
              role="radio"
              aria-checked={view.car === c.id}
              disabled={busy}
              onClick={() => view.car !== c.id && choose({ car: c.id as CarId })}
              className={chip(view.car === c.id)}
            >
              <div className="font-semibold text-sm">{c.name}</div>
              <div className={`text-[11px] ${view.car === c.id ? 'text-emerald-50' : 'text-slate-500'}`}>{c.alwaysFull ? 'Altijd tot 100%' : `Tot ${view.kiaTargetPct}%`}</div>
            </button>
          ))}
        </div>

        {car?.alwaysFull && (
          <div className="mt-4">
            <label htmlFor="car-soc" className="flex justify-between text-sm">
              <span>{car.name} staat nu op</span>
              <span className="font-bold">{soc === null ? (car.defaultSocPct !== null ? `${car.defaultSocPct}% (standaard)` : 'onbekend') : `${soc}%`}</span>
            </label>
            <input
              id="car-soc"
              type="range"
              min={0}
              max={100}
              step={5}
              value={soc ?? car.defaultSocPct ?? 0}
              disabled={busy}
              onChange={(e) => setSoc(Number(e.target.value))}
              onPointerUp={() => soc !== null && soc !== view.socInputPct && choose({ socPct: soc })}
              onKeyUp={() => soc !== null && soc !== view.socInputPct && choose({ socPct: soc })}
              className="w-full accent-emerald-600 mt-2"
            />
            <p className="text-[11px] text-slate-500 mt-1">
              {view.socInputPct === null
                ? `Niet ingevuld: de app rekent met ${car.defaultSocPct ?? 0}%. Lees het percentage af in de auto voor een betere planning.`
                : `Geldt voor deze laadsessie; de app telt de geladen kWh erbij${view.socPct !== null ? ` (nu ≈ ${Math.round(view.socPct)}%)` : ''}.`}
            </p>
          </div>
        )}

        {view.car === 'kia' && (
          <div className="mt-4">
            <label htmlFor="kia-target" className="flex justify-between text-sm">
              <span>Laden tot</span>
              <span className="font-bold">{target}%</span>
            </label>
            <input
              id="kia-target"
              type="range"
              min={10}
              max={100}
              step={5}
              value={target}
              disabled={busy}
              onChange={(e) => setTarget(Number(e.target.value))}
              onPointerUp={() => target !== view.kiaTargetPct && choose({ kiaTargetPct: target })}
              onKeyUp={() => target !== view.kiaTargetPct && choose({ kiaTargetPct: target })}
              className="w-full accent-emerald-600 mt-2"
            />
          </div>
        )}
      </section>

      <section className={card}>
        <h2 className="text-sm font-bold mb-3">Hoe laden?</h2>
        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Laadmodus">
          {MODES.map((m) => {
            const disabled = m.id === 'zon' && !view.solarAvailable && view.mode !== 'zon';
            return (
              <button
                key={m.id}
                role="radio"
                aria-checked={view.mode === m.id}
                disabled={busy || disabled}
                onClick={() => view.mode !== m.id && choose({ mode: m.id })}
                className={`${chip(view.mode === m.id, disabled)}${m.id === 'slim' ? ' col-span-2' : ''}`}
              >
                <div className="flex items-center gap-1.5 font-semibold text-sm">
                  {m.icon} {m.label}
                </div>
                <div className={`text-[11px] ${view.mode === m.id ? 'text-emerald-50' : 'text-slate-500'}`}>
                  {m.id === 'goedkoop'
                    ? `Vóór ${view.readyTime}`
                    : m.id === 'slim'
                      ? `Zon, de rest goedkoopst vóór ${view.readyTime}`
                    : m.id === 'zon'
                      ? disabled
                        ? 'Geen 1,5 kW zon verwacht'
                        : solarPeakText(r?.solarPeakW, r?.solarPeakAt) ?? m.sub
                      : m.sub}
                </div>
              </button>
            );
          })}
        </div>

        {view.mode === 'direct' && car && (
          <div className="mt-4">
            <label htmlFor="direct-amps" className="flex justify-between text-sm">
              <span>Laadstroom {car.name}</span>
              <span className="font-bold tabular-nums">
                {amps} A · {kw(amps * 230 * 3)}
                {amps >= view.maxCurrentA ? ' (vol)' : ''}
              </span>
            </label>
            <input
              id="direct-amps"
              type="range"
              min={car.minCurrentA}
              max={view.maxCurrentA}
              step={1}
              value={amps}
              disabled={busy}
              onChange={(e) => setAmps(Number(e.target.value))}
              onPointerUp={() => amps !== view.directCurrentA && choose({ directCurrentA: amps })}
              onKeyUp={() => amps !== view.directCurrentA && choose({ directCurrentA: amps })}
              className="w-full accent-emerald-600 mt-2"
            />
            <div className="flex justify-between text-[11px] text-slate-500 mt-1">
              <span>min {car.minCurrentA} A</span>
              <span>max {view.maxCurrentA} A</span>
            </div>
          </div>
        )}

        {view.mode === 'slim' && view.expectedSolarKwh !== null && (
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-3">
            Verwacht {String(view.expectedSolarKwh).replace('.', ',')} kWh zon vóór {view.readyTime}
            {view.neededKwh !== null ? `; nodig ${String(view.neededKwh).replace('.', ',')} kWh` : ''}.
          </p>
        )}

        {(view.mode === 'goedkoop' || view.mode === 'slim') && (
          <label className="flex items-center justify-between mt-4 text-sm">
            <span>Klaar op</span>
            <select
              value={view.readyDate ?? ''}
              disabled={busy}
              onChange={(e) => choose({ readyDate: e.target.value === '' ? null : e.target.value })}
              className="rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-2 py-1"
            >
              <option value="">eerstvolgende keer</option>
              {readyDays(new Date()).map((d) => (
                <option key={d.value} value={d.value}>
                  {d.label}
                </option>
              ))}
            </select>
          </label>
        )}
        {(view.mode === 'goedkoop' || view.mode === 'slim') && (
          <label className="flex items-center justify-between mt-3 text-sm">
            <span>Klaar om</span>
            <input
              type="time"
              step={900}
              defaultValue={view.readyTime}
              key={view.readyTime}
              disabled={busy}
              onBlur={(e) => e.target.value && e.target.value !== view.readyTime && choose({ readyTime: e.target.value })}
              className="rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-2 py-1"
            />
          </label>
        )}
        {message && (
          <p role="alert" className="text-xs text-red-600 dark:text-red-400 mt-3">
            {message}
          </p>
        )}
      </section>

      <CostCard view={view} />

      <section className={card}>
        <label className="flex items-center justify-between gap-3 text-sm">
          <span>
            <span className="font-bold block">Altijd laden onder</span>
            <span className="text-[11px] text-slate-500">Bij een lage of negatieve prijs laadt hij vol, in elke modus</span>
          </span>
          <span className="flex items-center gap-1 shrink-0">
            €
            <input
              type="number"
              inputMode="decimal"
              step={0.01}
              min={-1}
              max={1}
              placeholder="uit"
              defaultValue={view.cheapBelowEur ?? ''}
              key={String(view.cheapBelowEur)}
              disabled={busy}
              aria-label="Prijsgrens in euro per kWh, leeg is uit"
              onBlur={(e) => {
                const raw = e.target.value.replace(',', '.').trim();
                const next = raw === '' ? null : Number(raw);
                if (next !== null && !Number.isFinite(next)) return;
                if (next !== view.cheapBelowEur) choose({ cheapBelowEur: next });
              }}
              className="w-20 rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-2 py-1 text-right"
            />
            <span className="text-xs text-slate-500">/kWh</span>
          </span>
        </label>
      </section>
    </div>
  );
}

const SINCE = new Intl.DateTimeFormat('nl-NL', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Amsterdam' });
const DATE = new Intl.DateTimeFormat('nl-NL', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Europe/Amsterdam' });

/** This plug-in's cost and what it saved compared with charging straight away, plus the last plug-ins */
function CostCard({ view }: { view: LaadView }) {
  const s = view.sessionCost;
  const month = historyTotals(view.history, new Date(), 30);
  if (!s && view.history.length === 0 && !view.totals) return null;
  const t = view.totals;
  const name = (id: string) => view.cars.find((c) => c.id === id)?.name ?? id;
  return (
    <section className={card}>
      <h2 className="text-sm font-bold mb-3">Kosten</h2>
      {t && (
        <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 p-3 mb-3 text-center">
          <div className="text-[11px] text-emerald-800 dark:text-emerald-300">Totaal bespaard sinds {SINCE.format(new Date(t.since))}</div>
          <div className="text-2xl font-bold text-emerald-700 dark:text-emerald-300 tabular-nums">{euro(t.savedEur + (s?.savedEur ?? 0))}</div>
          <div className="text-[11px] text-slate-600 dark:text-slate-400">
            {t.sessions + (s ? 1 : 0)}× geladen · {String(Math.round((t.kwh + (s?.kwh ?? 0)) * 10) / 10).replace('.', ',')} kWh · waarvan{' '}
            {String(Math.round((t.solarKwh + (s?.solarKwh ?? 0)) * 10) / 10).replace('.', ',')} kWh zon
          </div>
        </div>
      )}
      {s && (
        <dl className="grid grid-cols-3 gap-2 text-center mb-3">
          <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-2">
            <dt className="text-[11px] text-slate-500">Deze keer</dt>
            <dd className="font-semibold text-sm">{euro(s.costEur)}</dd>
          </div>
          <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-2">
            <dt className="text-[11px] text-slate-500">Waarvan zon</dt>
            <dd className="font-semibold text-sm">
              {String(s.solarKwh).replace('.', ',')} / {String(s.kwh).replace('.', ',')} kWh
            </dd>
          </div>
          <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 p-2">
            <dt className="text-[11px] text-slate-500">Bespaard</dt>
            <dd className="font-semibold text-sm">{s.savedEur === null ? '–' : euro(s.savedEur)}</dd>
          </div>
        </dl>
      )}
      {month.count > 0 && (
        <p className="text-xs text-slate-600 dark:text-slate-300">
          Laatste 30 dagen: {month.count}× geladen, {String(month.kwh).replace('.', ',')} kWh ({String(month.solarKwh).replace('.', ',')} kWh zon),{' '}
          {euro(month.costEur)} betaald, {euro(month.savedEur)} bespaard.
        </p>
      )}
      {view.history.length > 0 && (
        <ul className="mt-2 divide-y divide-slate-100 dark:divide-slate-800 text-xs">
          {view.history.slice(0, 5).map((h) => (
            <li key={h.start} className="flex justify-between py-1.5 tabular-nums">
              <span>
                {DATE.format(new Date(h.start))} · {name(h.car)}
              </span>
              <span>
                {String(h.kwh).replace('.', ',')} kWh · {euro(h.costEur)}
                {h.directCostEur !== null && h.directCostEur - h.costEur >= 0.01 && (
                  <span className="text-emerald-700 dark:text-emerald-400"> · {euro(h.directCostEur - h.costEur)} bespaard</span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="text-[11px] text-slate-500 mt-2">Bespaard = vergeleken met direct op vol vermogen laden vanaf het aansluiten. Zon telt tegen de terugleverprijs (kwartierprijs zonder btw en energiebelasting).</p>
    </section>
  );
}

