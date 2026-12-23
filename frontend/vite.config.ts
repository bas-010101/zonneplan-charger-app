/// <reference types="vitest" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';
import { readFileSync } from 'node:fs';

// Shown next to the title, so a phone shows which build it runs: package version + build moment (Dutch time)
const appVersion = (JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string }).version;
const buildTime = new Intl.DateTimeFormat('nl-NL', {
  timeZone: 'Europe/Amsterdam',
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit'
})
  .format(new Date())
  .replace(',', '');

// PWA config: injectManifest strategy so our custom service worker
// (Web Push display + notification click) controls the SW lifecycle
// instead of a generated Workbox one. Tailwind turns the design's classes into CSS at build time (spec 007).
export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(`v${appVersion} · ${buildTime}`)
  },
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src/sw',
      filename: 'sw.ts',
      registerType: 'autoUpdate',
      // Precache the bundled fonts (woff2 only; every browser we support reads it) and icons, so an offline start
      // looks the same as an online one (spec 007 FR-029)
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,woff2,png}']
      },
      manifest: {
        name: 'Laadplanner',
        short_name: 'Laadplanner',
        description:
          'Eenvoudige, doordachte laadpaal-assistent voor het huishouden. Zorgt automatisch dat de elektrische auto op tijd vol is zonder gedoe.',
        lang: 'nl',
        start_url: '/',
        display: 'standalone',
        background_color: '#0f172a',
        theme_color: '#0f172a',
        icons: [
          {
            src: '/icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png'
          },
          {
            src: '/icons/icon-512.png',
            sizes: '512x512',
            type: 'image/png'
          },
          {
            src: '/icons/icon-maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable'
          }
        ]
      },
      devOptions: {
        enabled: true,
        type: 'module'
      }
    })
  ],
  server: {
    port: 5173,
    // The backend (npm run dev in backend/) serves /api on :8080; in production both share one origin
    proxy: { '/api': 'http://localhost:8080' }
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts']
  }
});
