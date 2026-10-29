// Put this next to starter.js, then add two lines to starter.js:

import 'dotenv/config';
import http from 'node:http';

export function startKeepAlive() {
  // 1. Answer pings from the backend so the bot's host sees traffic.
  const port = process.env.PORT || 3000;
  http.createServer((req, res) => res.end('ModBot is running.'))
    .listen(port, () => console.log('Keep-alive listening on', port));

  // 2. Ping the backend every 10 minutes so Render never puts it to sleep.
  const url = process.env.MODBOT_API; // https://mbb.hijake.xyz
  if (!url) return console.warn('MODBOT_API is not set, so the backend will not be pinged.');
  const ping = () => fetch(url, { signal: AbortSignal.timeout(70000) })
    .catch((e) => console.log('Backend ping failed:', e.message));
  ping();
  setInterval(ping, 10 * 60 * 1000);
}
