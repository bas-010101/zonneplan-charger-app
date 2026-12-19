import { useState } from 'react';
import { LaadSlot, LaadView } from '../services/api-client';

const TIME = new Intl.DateTimeFormat('nl-NL', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Amsterdam' });
const time = (iso: string) => TIME.format(new Date(iso));
const euro = (v: number) => `€ ${v.toFixed(2).replace('.', ',')}`;
const kwText = (v: number) => `${v.toFixed(2).replace('.', ',')} kW`;

interface Bar {
  start: string;
  value: number;
  /** Planned charging (prices) — drawn in the accent colour */
  highlight?: boolean;
}

const W = 440;
const H = 150;
const PAD = { top: 10, right: 8, bottom: 22, left: 40 };

/**
 * One-series bar chart in plain SVG: thin bars from a zero baseline, a recessive grid with three y ticks,
 * time ticks below, an optional dashed reference line, and a readout of the bar under the pointer.
 */
function BarChart({
  bars,
  format,
  barClass,
  highlightClass,
  reference,
  label
}: {
  bars: Bar[];
  format: (v: number) => string;
  barClass: string;
  highlightClass?: string;
  reference?: { value: number; label: string };
  label: string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const values = bars.map((b) => b.value);
  const max = Math.max(0, reference?.value ?? 0, ...values) || 1;
  const min = Math.min(0, ...values);
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const y = (v: number) => PAD.top + ((max - v) / (max - min)) * plotH;
  const step = plotW / bars.length;
  const gap = bars.length > 48 ? 1 : 2;
  const barW = Math.max(1, step - gap);
  const ticks = [min, (min + max) / 2, max].filter((v, i, all) => all.indexOf(v) === i);
  const timeTicks = bars.map((b, i) => ({ b, i })).filter(({ b }, i) => i === 0 || (new Date(b.start).getMinutes() === 0 && new Date(b.start).getHours() % (bars.length > 12 ? 6 : 1) === 0));
  const shown = hover !== null ? bars[hover] : null;

  return (
    <figure>
      <div className="h-5 text-xs text-slate-600 dark:text-slate-300" aria-live="polite">
        {shown ? `${time(shown.start)} · ${format(shown.value)}${shown.highlight ? ' · gepland laden' : ''}` : ' '}
      </div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-auto touch-none select-none"
        role="img"
        aria-label={label}
        onPointerLeave={() => setHover(null)}
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const x = ((e.clientX - rect.left) / rect.width) * W - PAD.left;
          const i = Math.floor(x / step);
          setHover(i >= 0 && i < bars.length ? i : null);
        }}
      >
        {ticks.map((v) => (
          <g key={v}>
            <line x1={PAD.left} x2={W - PAD.right} y1={y(v)} y2={y(v)} className="stroke-slate-200 dark:stroke-slate-800" strokeWidth={1} />
            <text x={PAD.left - 4} y={y(v) + 3} textAnchor="end" className="fill-slate-500 dark:fill-slate-400" fontSize={9}>
              {format(v)}
            </text>
          </g>
        ))}
        {bars.map((b, i) => {
          const top = y(Math.max(0, b.value));
          const height = Math.max(1, Math.abs(y(b.value) - y(0)));
          return (
            <rect
              key={b.start}
              x={PAD.left + i * step + gap / 2}
              y={top}
              width={barW}
              height={height}
              rx={Math.min(2, barW / 2)}
              className={`${b.highlight && highlightClass ? highlightClass : barClass} ${hover === i ? 'opacity-70' : ''}`}
            />
          );
        })}
        {reference && reference.value <= max && (
          <g>
            <line
              x1={PAD.left}
              x2={W - PAD.right}
              y1={y(reference.value)}
              y2={y(reference.value)}
              strokeDasharray="4 3"
              className="stroke-slate-500 dark:stroke-slate-400"
              strokeWidth={1}
            />
            <text x={W - PAD.right} y={y(reference.value) - 3} textAnchor="end" className="fill-slate-600 dark:fill-slate-300" fontSize={9}>
              {reference.label}
            </text>
          </g>
        )}
        {timeTicks.map(({ b, i }) => (
          <text key={b.start} x={PAD.left + i * step} y={H - 6} className="fill-slate-500 dark:fill-slate-400" fontSize={9}>
            {time(b.start)}
          </text>
        ))}
      </svg>
      <table className="sr-only">
        <caption>{label}</caption>
        <tbody>
          {bars.map((b) => (
            <tr key={b.start}>
              <td>{time(b.start)}</td>
              <td>{format(b.value)}</td>
              {b.highlight && <td>gepland laden</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

const card = 'bg-white dark:bg-slate-900 rounded-2xl p-5 border border-slate-200/90 dark:border-slate-800 shadow-sm';

function inSlots(start: string, slots: LaadSlot[]) {
  const t = Date.parse(start);
  return slots.some((s) => Date.parse(s.start) <= t && t < Date.parse(s.end));
}

/** Prices for the coming 24 hours (planned quarters highlighted) and the Solcast forecast */
export default function LadenCharts({ view }: { view: LaadView }) {
  const [solarHours, setSolarHours] = useState<2 | 24>(2);
  const now = Date.now();
  const solar = view.solarForecast.filter((p) => Date.parse(p.start) < now + solarHours * 3_600_000);
  const hasPlan = view.plannedSlots.length > 0;

  return (
    <>
      <section className={card}>
        <h2 className="text-sm font-bold">Stroomprijs komende 24 uur</h2>
        {view.prices.length === 0 ? (
          <p className="text-xs text-slate-500 mt-2">Geen prijzen. Koppel Zonneplan in Instellingen om ze te zien.</p>
        ) : (
          <>
            <BarChart
              bars={view.prices.map((p) => ({ start: p.start, value: p.eurPerKwh, highlight: inSlots(p.start, view.plannedSlots) }))}
              format={euro}
              barClass="fill-slate-400 dark:fill-slate-500"
              highlightClass="fill-emerald-600 dark:fill-emerald-500"
              label="Stroomprijs per kwartier, euro per kWh inclusief belasting"
            />
            <p className="text-[11px] text-slate-500 mt-1">
              Per kWh, inclusief belasting.
              {hasPlan && (
                <span className="inline-flex items-center gap-1 ml-2">
                  <span className="inline-block w-2.5 h-2.5 rounded-sm bg-emerald-600 dark:bg-emerald-500" aria-hidden="true" /> gepland laden
                </span>
              )}
            </p>
          </>
        )}
      </section>

      <section className={card}>
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-bold">Verwachte zon komende {solarHours} uur</h2>
          <div className="flex text-xs rounded-lg border border-slate-200 dark:border-slate-700 overflow-hidden" role="radiogroup" aria-label="Periode">
            {([2, 24] as const).map((h) => (
              <button
                key={h}
                role="radio"
                aria-checked={solarHours === h}
                onClick={() => setSolarHours(h)}
                className={`px-2.5 py-1 ${solarHours === h ? 'bg-amber-500 text-white' : 'text-slate-600 dark:text-slate-300'}`}
              >
                {h} uur
              </button>
            ))}
          </div>
        </div>
        {solar.length === 0 ? (
          <p className="text-xs text-slate-500 mt-2">Geen verwachting van Solcast.</p>
        ) : (
          <BarChart
            bars={solar.map((p) => ({ start: p.start, value: p.kw }))}
            format={kwText}
            barClass="fill-amber-500 dark:fill-amber-400"
            reference={{ value: 1.5, label: '1,5 kW' }}
            label={`Verwachte zonne-opbrengst per half uur, komende ${solarHours} uur, in kW`}
          />
        )}
      </section>
    </>
  );
}
