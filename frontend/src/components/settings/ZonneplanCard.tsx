import { FormEvent, forwardRef, useEffect, useState } from 'react';
import { AlertTriangle, Car, CheckCircle2, KeyRound, Mail, RefreshCw, Unlink, Zap } from 'lucide-react';
import {
  ApiResponse,
  ZonneplanLinkView,
  completeZonneplanLogin,
  deleteZonneplanLink,
  putZonneplanLinkSettings,
  startZonneplanLogin
} from '../../services/api-client';
import { useHouseholdData } from '../../data/HouseholdDataProvider';
import { formatClockTime } from '../../format';
import { cardClass, inputClass, primaryButtonClass } from './styles';

type Step = { kind: 'email' } | { kind: 'code'; loginId: string; email: string };

const selectClass =
  'w-full px-3 py-2 bg-slate-50 dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-xl text-sm text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500';

/** Error box shared by the steps */
function ErrorBox({ text }: { text: string }) {
  return (
    <div role="alert" className="p-2.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 text-xs flex items-center gap-2">
      <AlertTriangle className="w-4 h-4 shrink-0 text-red-500" aria-hidden="true" />
      <span>{text}</span>
    </div>
  );
}

/**
 * "Zonneplan-koppeling" from the prototype: link the household's account once (email + emailed code), choose
 * the charge point and car, unlink with confirmation (spec 002 US1, spec 007 US5). `/zonneplan` focuses it.
 */
const ZonneplanCard = forwardRef<HTMLElement>(function ZonneplanCard(_props, ref) {
  const { link, setLink, reload } = useHouseholdData();
  const [step, setStep] = useState<Step>({ kind: 'email' });
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [confirmUnlink, setConfirmUnlink] = useState(false);

  useEffect(() => {
    if (link?.email) setEmail((current) => current || link.email!);
  }, [link?.email]);

  /** Run a link action; a new link also changes the plan, so both reload */
  async function act(action: () => Promise<ApiResponse<ZonneplanLinkView>>, fallback: string): Promise<boolean> {
    setBusy(true);
    setMessage('');
    try {
      const res = await action();
      if (res.success && res.data) {
        setLink(res.data);
        reload();
        return true;
      }
      setMessage(res.error?.message ?? fallback);
    } catch {
      setMessage('Zonneplan is niet bereikbaar. Ben je online?');
    } finally {
      setBusy(false);
    }
    return false;
  }

  async function sendCode(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage('');
    try {
      const res = await startZonneplanLogin(email.trim());
      if (res.success && res.data) {
        setStep({ kind: 'code', loginId: res.data.loginId, email: email.trim() });
        setCode('');
      } else {
        setMessage(res.error?.message ?? 'Zonneplan is niet bereikbaar. Probeer het later opnieuw.');
      }
    } catch {
      setMessage('Zonneplan is niet bereikbaar. Ben je online?');
    } finally {
      setBusy(false);
    }
  }

  async function verifyCode(e: FormEvent) {
    e.preventDefault();
    if (step.kind !== 'code') return;
    setBusy(true);
    setMessage('');
    try {
      const res = await completeZonneplanLogin(step.loginId, code.trim());
      if (res.success && res.data) {
        setLink(res.data);
        setStep({ kind: 'email' });
        reload();
      } else if (res.error?.code === 'INVALID_CODE') {
        setMessage('Deze code klopt niet of is verlopen.');
      } else if (res.error?.code === 'LOGIN_EXPIRED') {
        setMessage('Het inloggen duurde te lang. Vraag een nieuwe code aan.');
        setStep({ kind: 'email' });
      } else {
        setMessage(res.error?.message ?? 'Inloggen mislukt.');
      }
    } catch {
      setMessage('Inloggen mislukt. Ben je online?');
    } finally {
      setBusy(false);
    }
  }

  async function unlink() {
    if (await act(() => deleteZonneplanLink(), 'Ontkoppelen mislukt.')) {
      setConfirmUnlink(false);
      setStep({ kind: 'email' });
    }
  }

  const linked = link?.status === 'linked';

  return (
    <section ref={ref} id="zonneplan" tabIndex={-1} aria-labelledby="zonneplan-title" className={`${cardClass} space-y-4 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500`}>
      <div className="pb-2 border-b border-slate-100 dark:border-slate-800">
        <h2 id="zonneplan-title" className="text-base font-bold text-slate-900 dark:text-slate-100 flex items-center gap-2">
          <Zap className="w-4 h-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
          <span>Zonneplan-koppeling</span>
        </h2>
        <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 leading-snug">
          Verbinding met het Zonneplan-account voor het automatisch instellen van laadplannen.
        </p>
      </div>

      {!link && <div aria-busy="true" className="h-16 rounded-xl bg-slate-100 dark:bg-slate-800 motion-safe:animate-pulse" />}

      {link?.status === 'expired' && (
        <div role="alert" className="p-3 bg-red-50 dark:bg-red-950/40 rounded-xl border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 text-red-500 mt-0.5" aria-hidden="true" />
          <div>
            <p className="font-bold">Koppeling verlopen</p>
            <p className="text-[0.6875rem] mt-0.5 leading-snug">Log hieronder opnieuw in, anders wordt er geen laadplan ingesteld zodra de auto wordt aangesloten.</p>
          </div>
        </div>
      )}

      {message && <ErrorBox text={message} />}

      {linked && link && (
        <div className="space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400 text-xs font-semibold">
                <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
                <span>Gekoppeld</span>
              </div>
              <p className="text-sm font-bold text-slate-900 dark:text-slate-100 mt-0.5 break-all">{link.email}</p>
            </div>
            {link.lastCheckedAt && <span className="text-[0.6875rem] text-slate-400 shrink-0">Controle om {formatClockTime(link.lastCheckedAt)}</span>}
          </div>

          {/* Without a Zonneplan charger there is nothing to read out here (laadsturing via Home Assistant) */}
          {link.chargePoints.length > 0 && (
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 rounded-xl">
              <span className="text-[0.6875rem] text-slate-400 block">Laadpaal</span>
              <span className="font-semibold text-slate-800 dark:text-slate-200">{link.carConnected === null ? 'Nog niet uitgelezen' : 'Uitgelezen'}</span>
            </div>
            <div className="p-2.5 bg-slate-50 dark:bg-slate-800/60 rounded-xl">
              <span className="text-[0.6875rem] text-slate-400 block">Auto</span>
              <span className={`font-semibold ${link.carConnected ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-500'}`}>
                {link.carConnected ? 'Aangesloten' : 'Niet aangesloten'}
              </span>
            </div>
          </div>
          )}

          {link.chargePoints.length === 0 && <p className="text-xs text-slate-500 dark:text-slate-400">Gekoppeld voor de stroomprijzen. De laadpaal zelf wordt via Home Assistant aangestuurd.</p>}

          {link.chargePoints.length > 1 && (
            <div className="space-y-1">
              <label htmlFor="charge-point" className="text-xs font-bold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                <Zap className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
                <span>Gekozen laadpaal</span>
              </label>
              <select
                id="charge-point"
                value={link.selectedChargePointUuid ?? ''}
                disabled={busy}
                onChange={(e) => act(() => putZonneplanLinkSettings(e.target.value || null, link.selectedVehicleUuid), 'Opslaan mislukt.')}
                className={selectClass}
              >
                <option value="">Kies een laadpaal</option>
                {link.chargePoints.map((c) => (
                  <option key={c.chargePointUuid} value={c.chargePointUuid}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          {link.vehicles.length > 1 && (
            <div className="space-y-1">
              <label htmlFor="vehicle" className="text-xs font-bold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                <Car className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
                <span>Gekoppelde auto</span>
              </label>
              <select
                id="vehicle"
                value={link.selectedVehicleUuid ?? ''}
                disabled={busy}
                onChange={(e) => act(() => putZonneplanLinkSettings(link.selectedChargePointUuid, e.target.value || null), 'Opslaan mislukt.')}
                className={selectClass}
              >
                <option value="">Geen voorkeur</option>
                {link.vehicles.map((v) => (
                  <option key={v.vehicleUuid} value={v.vehicleUuid}>
                    {v.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
            {confirmUnlink ? (
              <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 rounded-xl space-y-2">
                <p className="text-xs font-bold text-red-800 dark:text-red-200">Zeker weten dat je wilt ontkoppelen?</p>
                <p className="text-[0.6875rem] text-red-700 dark:text-red-300 leading-snug">Er worden dan geen laadplannen meer ingesteld tot er opnieuw gekoppeld is.</p>
                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={unlink}
                    disabled={busy}
                    className="px-3 py-1.5 bg-red-600 text-white rounded-lg text-xs font-semibold hover:bg-red-500 disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-red-400"
                  >
                    Ja, ontkoppel
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmUnlink(false)}
                    className="px-3 py-1.5 text-slate-600 dark:text-slate-400 text-xs font-medium hover:underline rounded-lg focus-visible:ring-2 focus-visible:ring-emerald-500"
                  >
                    Annuleren
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmUnlink(true)}
                className="text-xs text-slate-500 hover:text-red-600 dark:hover:text-red-400 flex items-center gap-1.5 transition-colors rounded focus-visible:ring-2 focus-visible:ring-emerald-500"
              >
                <Unlink className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Zonneplan ontkoppelen</span>
              </button>
            )}
          </div>
        </div>
      )}

      {link && !linked && step.kind === 'email' && (
        <form onSubmit={sendCode} className="space-y-3">
          <p className="text-xs text-slate-500 dark:text-slate-400 leading-snug">
            Vul het e-mailadres in van het Zonneplan-account van dit huishouden. Zonneplan stuurt een verificatiecode.
          </p>
          <div>
            <label htmlFor="zonneplan-email" className="text-xs font-bold text-slate-700 dark:text-slate-300 mb-1 flex items-center gap-1.5">
              <Mail className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
              <span>E-mailadres Zonneplan</span>
            </label>
            <input
              id="zonneplan-email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="naam@voorbeeld.nl"
              autoComplete="email"
              className={inputClass}
            />
          </div>
          <button type="submit" disabled={busy} className={primaryButtonClass}>
            {busy && <RefreshCw className="w-3.5 h-3.5 motion-safe:animate-spin" aria-hidden="true" />}
            <span>Stuur verificatiecode</span>
          </button>
        </form>
      )}

      {!linked && step.kind === 'code' && (
        <form onSubmit={verifyCode} className="space-y-3">
          <div>
            <label htmlFor="zonneplan-code" className="text-xs font-bold text-slate-700 dark:text-slate-300 mb-1 flex items-center gap-1.5">
              <KeyRound className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
              <span>Verificatiecode</span>
            </label>
            <p className="text-[0.6875rem] text-slate-500 dark:text-slate-400 mb-1.5">
              Vul de code in die Zonneplan naar <span className="font-semibold text-slate-700 dark:text-slate-300 break-all">{step.email}</span> heeft gestuurd.
            </p>
            <input
              id="zonneplan-code"
              type="text"
              required
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              className={`${inputClass} text-center text-lg font-mono font-bold tracking-widest`}
            />
          </div>
          <button type="submit" disabled={busy} className={primaryButtonClass}>
            {busy && <RefreshCw className="w-3.5 h-3.5 motion-safe:animate-spin" aria-hidden="true" />}
            <span>Koppelen met Zonneplan</span>
          </button>
          <button
            type="button"
            onClick={() => setStep({ kind: 'email' })}
            disabled={busy}
            className="w-full text-center text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 py-1 rounded focus-visible:ring-2 focus-visible:ring-emerald-500"
          >
            Ander e-mailadres kiezen
          </button>
        </form>
      )}
    </section>
  );
});

export default ZonneplanCard;
