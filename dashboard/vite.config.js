import { defineConfig, loadEnv } from 'vite';
import { fileURLToPath } from 'node:url';
import { markServiceHtml } from './server/html-marker.mjs';

// The wall tablet runs Android WebView 106 — keep JS output within Chromium 106.
// CSS targets chrome61 on purpose: the tablet's WebView rejects 4/8-digit hex colours (#0000,
// #ffffffbf) even though Chrome 106 should support them, and a newer target lets the minifier
// rewrite transparent/rgba() into that form. Verified on-device with CSS.supports().
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const apiPort = env.HOMEHQ_PORT || '8787';
  const apiKey = env.HOMEHQ_KEY || '';
  // The Docker container can run on another machine. The default is a local container.
  const apiOrigin = env.HOMEHQ_DEV_API || 'http://127.0.0.1:' + apiPort;

  // Every build gets its own id. The page reads it from a meta tag and checks the served
  // page for a newer one, so a deploy reloads the frame without a finger on the screen.
  const buildId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);

  return {
    // The dev server always expects the local data service, so it waits for live data too.
    // Production builds stay unmarked; server/index.mjs adds the marker at request time.
    plugins: [{
      name: 'homehq-service',
      apply: 'serve',
      transformIndexHtml(html) {
        const marked = markServiceHtml(html);
        if (!/data-homehq-service\b/i.test(marked)) throw new Error('Could not mark index.html for live data.');
        return marked;
      },
    }, {
      name: 'homehq-build-id',
      apply: 'build',
      transformIndexHtml(html) {
        if (!html.includes('</head>')) throw new Error('Could not add the build id: index.html has no </head>.');
        return html.replace('</head>', '  <meta name="homehq-build" content="' + buildId + '">\n</head>');
      },
    }],
    build: {
      target: 'chrome106',
      cssTarget: 'chrome61',
      rollupOptions: {
        input: {
          main: fileURLToPath(new URL('./index.html', import.meta.url)),
          shop: fileURLToPath(new URL('./shop.html', import.meta.url)),
        },
      },
    },
    server: {
      host: '127.0.0.1',
      // Never serve the private config or the data service through the Vite origin.
      fs: {
        deny: [
          '.data/**', '**/.data/**',
          'server/**', '**/server/**',
          '.env', '**/.env', '.env.*', '**/.env.*',
          'secrets/**', '**/secrets/**',
        ],
      },
      proxy: {
        '/api': {
          target: apiOrigin,
          // The container needs the key for requests from outside itself. The browser
          // never sees the key; the Vite server adds it to the proxied request only.
          configure(proxy) {
            if (!apiKey) return;
            proxy.on('proxyReq', (proxyReq) => {
              proxyReq.setHeader('X-HomeHQ-Key', apiKey);
            });
          },
        },
      },
    },
  };
});
