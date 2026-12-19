/// <reference lib="webworker" />
import { precacheAndRoute } from 'workbox-precaching';

declare let self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<{ url: string; revision: string | null }>;
};

// vite-plugin-pwa (injectManifest strategy) replaces this with the precache list at build time.
precacheAndRoute(self.__WB_MANIFEST);

/** Push message body sent by the backend (spec 004 contracts/backend-api.md "Push message") */
interface PushMessage {
  notification?: { title?: string; body?: string };
  data?: { event?: string; deepLink?: string; actions?: { action: string; title: string }[]; actionToken?: string };
}

// Web Push (spec 004 US3). Always show a notification: iOS revokes push permission for pushes that
// show nothing, and Chrome would show a generic one. Open app windows are told too, so they can refresh.
self.addEventListener('push', (event) => {
  let message: PushMessage = {};
  try {
    message = event.data?.json() ?? {};
  } catch {
    // Unreadable payload: still show something rather than nothing
  }

  const title = message.notification?.title ?? 'Charger update';
  const body = message.notification?.body ?? '';
  const deepLink = message.data?.deepLink ?? '/';
  const actions = message.data?.actionToken ? (message.data.actions ?? []) : [];

  event.waitUntil(
    (async () => {
      await self.registration.showNotification(title, {
        body,
        icon: '/icons/icon-192.png',
        badge: '/icons/icon-192.png',
        data: { deepLink, actionToken: message.data?.actionToken },
        // Choice buttons (Android/Chrome shows them, iPhone does not); lib.dom lacks the field
        ...({ actions } as object)
      });
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      windows.forEach((client) => client.postMessage({ type: 'push', title, body, deepLink, event: message.data?.event }));
    })()
  );
});

// Firefox for Android opens its own browser (last open tab) when a notification is tapped and
// ignores WindowClient.focus(), so an existing app window can't be brought forward there.
const isFirefoxAndroid = /Android.*Firefox\//.test(self.navigator.userAgent);

/** A choice button: send it with the token from the message, and confirm or explain in a new notification */
async function chooseFromNotification(mode: string, token: string) {
  let text = 'Kon de keuze niet doorgeven. Open de app om te kiezen.';
  try {
    const response = await fetch('/api/laden/actie', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, token })
    });
    const json = await response.json().catch(() => null);
    if (response.ok) text = json?.data?.reason ?? 'Keuze doorgegeven.';
    else if (json?.error?.message) text = json.error.message;
  } catch {
    // offline: keep the default text
  }
  await self.registration.showNotification('Laadkeuze', { body: text, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', tag: 'laadkeuze', data: { deepLink: '/' } });
}

// Notification tap: open the deep link, in an existing app window when possible.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const token = event.notification.data?.actionToken;
  if (event.action && typeof token === 'string') {
    event.waitUntil(chooseFromNotification(event.action, token));
    return;
  }

  let url = new URL(event.notification.data?.deepLink ?? '/', self.location.origin);
  if (url.origin !== self.location.origin) url = new URL('/', self.location.origin);

  if (isFirefoxAndroid) {
    // Open right away: Firefox only allows openWindow() shortly after the click.
    event.waitUntil(self.clients.openWindow(url.href));
    return;
  }

  // Focus an existing window at the deep link, or open a new one (research.md §11).
  event.waitUntil(
    (async () => {
      const clientsList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const existing = clientsList.find((c) => c.focused) ?? clientsList[0];
      if (existing) {
        const focused = await existing.focus();
        focused.postMessage({ type: 'navigate', deepLink: url.href });
        return;
      }
      await self.clients.openWindow(url.href);
    })()
  );
});

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});
