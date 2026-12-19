import { Hono, Context } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { getConnInfo } from '@hono/node-server/conninfo';
import { HttpRequest, HttpResponseInit, InvocationContext, consoleContext } from '../http/types';
import { Settings } from '../config/settings';
import { errorResponse, ErrorCode } from '../api/response';
import { getChargePlan, postAdjustment, deleteAdjustment, postReapply, putChargeAmount } from '../api/charge-plan';
import { deleteDevice } from '../api/delete-device';
import { registerDevice } from '../api/register-device';
import { testNotification } from '../api/test-notification';
import { getWeeklySchedule, putWeeklySchedule } from '../api/weekly-schedule';
import { getZonneplanLink, putZonneplanLinkSettings, deleteZonneplanLink } from '../api/zonneplan-link';
import { zonneplanLoginStart, zonneplanLoginComplete } from '../api/zonneplan-login';
import { getHealth } from '../api/health';
import { getSavings, postSavingsReset } from '../api/savings';
import { getPushPublicKey } from '../api/push-public-key';
import { getLaden, postLadenActie, putLaden } from '../api/laden';
import { Lockout, clientIpFrom } from '../middleware/lockout';

export type AppEnv = { Variables: { clientIp: string } };
type Handler = (req: HttpRequest, context: InvocationContext) => Promise<HttpResponseInit>;

/** Socket address of the caller; '' when unknown (e.g. app.request() in tests) */
function socketIp(c: Context<AppEnv>): string {
  try {
    return getConnInfo(c).remote.address ?? '';
  } catch {
    return '';
  }
}

/** Turn a Hono request into the handler's HttpRequest, and its HttpResponseInit back into a response */
function adapt(handler: Handler) {
  return async (c: Context<AppEnv>) => {
    const req: HttpRequest = {
      method: c.req.method,
      url: c.req.url,
      headers: c.req.raw.headers,
      query: new URL(c.req.url).searchParams,
      params: c.req.param() as Record<string, string>,
      clientIp: c.get('clientIp'),
      text: () => c.req.text()
    };
    const res = await handler(req, consoleContext());
    const status = (res.status ?? 200) as any;
    for (const [name, value] of Object.entries(res.headers ?? {})) c.header(name, value);
    return res.jsonBody === undefined ? c.body(null, status) : c.json(res.jsonBody as any, status);
  };
}

/** Cache rules for the PWA: hashed assets are immutable; the shell (incl. SPA fallback) and service worker always revalidate */
async function cacheHeaders(c: Context<AppEnv>, next: () => Promise<void>): Promise<void> {
  await next();
  if (c.res.status !== 200) return;
  if (c.req.path.startsWith('/assets/')) {
    c.res.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  } else if (
    ['/sw.js', '/manifest.webmanifest', '/registerSW.js'].includes(c.req.path) ||
    c.res.headers.get('Content-Type')?.startsWith('text/html')
  ) {
    c.res.headers.set('Cache-Control', 'no-cache');
  }
}

/**
 * The whole HTTP surface of an instance (spec 004, research §2/§6): the API under /api with the same
 * routes the Azure Functions had, and the built PWA with an SPA fallback for every other GET.
 */
export function createApp(settings: Settings, lockout = new Lockout()): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const api = new Hono<AppEnv>();

  // Basic hardening on every response; HSTS is left to the proxy or tunnel, which knows the domain
  app.use('*', async (c, next) => {
    c.set('clientIp', clientIpFrom(c.req.raw.headers, socketIp(c), settings.trustProxy));
    await next();
    c.res.headers.set('X-Content-Type-Options', 'nosniff');
    c.res.headers.set('Referrer-Policy', 'no-referrer');
  });

  // Failed-key lockout (FR-013): refuse keyed requests from a blocked IP, count every 401 for a bad key
  api.use('*', async (c, next) => {
    if (c.req.path === '/api/health') return next();
    const ip = c.get('clientIp');
    if (c.req.header('x-api-key') !== undefined && lockout.isBlocked(ip)) {
      c.header('Retry-After', String(lockout.retryAfterSeconds(ip)));
      return c.json(errorResponse(ErrorCode.TOO_MANY_ATTEMPTS, 'Te veel onjuiste pogingen. Probeer het over 15 minuten opnieuw.'), 429);
    }
    await next();
    if (c.res.status === 401) {
      const body = (await c.res.clone().json().catch(() => null)) as { error?: { code?: string } } | null;
      if (body?.error?.code === ErrorCode.INVALID_API_KEY) lockout.recordFailure(ip);
    }
  });

  api.get('/charge-plan', adapt(getChargePlan));
  api.post('/charge-plan/adjustments', adapt(postAdjustment));
  api.delete('/charge-plan/adjustments/:adjustmentId', adapt(deleteAdjustment));
  api.post('/charge-plan/reapply', adapt(postReapply));
  api.put('/charge-plan/amount', adapt(putChargeAmount));
  api.delete('/device/:deviceId', adapt(deleteDevice));
  api.post('/register-device', adapt(registerDevice));
  api.post('/test-notification', adapt(testNotification));
  api.get('/household/weekly-schedule', adapt(getWeeklySchedule));
  api.put('/household/weekly-schedule', adapt(putWeeklySchedule));
  api.get('/zonneplan/link', adapt(getZonneplanLink));
  api.delete('/zonneplan/link', adapt(deleteZonneplanLink));
  api.put('/zonneplan/link/settings', adapt(putZonneplanLinkSettings));
  api.post('/zonneplan/login/start', adapt(zonneplanLoginStart));
  api.post('/zonneplan/login/complete', adapt(zonneplanLoginComplete));
  api.get('/savings', adapt(getSavings));
  api.post('/savings/reset', adapt(postSavingsReset));
  api.get('/laden', adapt(getLaden));
  api.put('/laden', adapt(putLaden));
  api.post('/laden/actie', adapt(postLadenActie));
  api.get('/health', adapt(getHealth));
  api.get('/push/public-key', adapt(getPushPublicKey));
  // Unknown API paths get a JSON 404, never the PWA shell
  api.all('*', (c) => c.json(errorResponse(ErrorCode.NOT_FOUND, 'Not found'), 404));

  app.route('/api', api);
  app.use('*', cacheHeaders);
  app.use('*', serveStatic({ root: settings.publicDir }));
  app.get('*', serveStatic({ root: settings.publicDir, path: 'index.html' }));

  return app;
}
