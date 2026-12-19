import { ReactNode, createContext, useCallback, useContext, useEffect, useState } from 'react';
import { LaadView, getLaden } from '../services/api-client';

/** How often the laadsturing status is fetched again while the screen is open */
const LADEN_REFRESH_MS = 30_000;

interface LadenData {
  /** undefined while loading, null when the instance has no laadsturing (original screens) */
  view: LaadView | null | undefined;
  set: (view: LaadView) => void;
}

const LadenContext = createContext<LadenData>({ view: null, set: () => undefined });

/**
 * The laadsturing view, shared by the header and the home screen: refreshed every 30 s while visible,
 * on return to the app and on every push message.
 */
export function LadenProvider({ children }: { children: ReactNode }) {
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

  return <LadenContext.Provider value={{ view, set: setView as (view: LaadView) => void }}>{children}</LadenContext.Provider>;
}

export function useLaden(): LadenData {
  return useContext(LadenContext);
}
