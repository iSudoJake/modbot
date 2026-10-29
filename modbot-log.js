// Put this next to the bot's starter.js. Add MODBOT_API (your Render address, no trailing slash)
// and MODBOT_API_KEY (same value as BOT_API_KEY on Render) to the bot's .env.
import 'dotenv/config';

async function post(path, body) {
  try {
    const r = await fetch(process.env.MODBOT_API + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-bot-key': process.env.MODBOT_API_KEY },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(70000), // Render's free tier can take a minute to wake up
    });
    if (!r.ok) console.error('Dashboard log failed:', r.status);
  } catch (e) {
    console.error('Dashboard log error:', e.message);
  }
}

// Don't await these in command handlers; let them run in the background.
// logActivation({ server_id, server_name, user_id })
export const logActivation = (a) => post('/bot/activation', a);
// logAction({ server_id, action: 'ban', target_id, target_name, reason, by_id, by_name })
export const logAction = (a) => post('/bot/actions', a);
