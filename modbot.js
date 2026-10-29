// Yapper moderation bot (paid, per-server activation)
import { Bot } from './yapper.js';
import fs from 'node:fs';
import crypto from 'node:crypto';
import 'dotenv/config';
// ───────────────────────── CONFIG (from .env) ─────────────────────────
const list = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);

import http from 'node:http';

http.createServer((req, res) => {
  res.writeHead(200);
  res.end('Bot is running');
}).listen(process.env.PORT || 3000);

// The bot's own login token (Settings -> Developer in Yapper).
const BOT_TOKEN = process.env.YAPPER_BOT_TOKEN;
if (!BOT_TOKEN || BOT_TOKEN.includes('PASTE')) {
  console.error('Set YAPPER_TOKEN in your .env file.');
  process.exit(1);
}

// You (the seller): the only people who can use /keys to create and manage license tokens.
const OWNER_IDS = list("71e4848d-b95c-4291-9363-e8a94d696023");

const MAX_TIMEOUT_MINUTES = 28 * 24 * 60;

// ───────────────────────── STORAGE ─────────────────────────
const readJson = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
};
const writeJson = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2));

// tokens.json: license tokens you sell. Shape:
//   { "early_access": { "1": { "id": 1, "purchaser": "Name", "token": "..." } } }
// When a server redeems a token with /token, the entry also gets
//   server_id, activated_by, activated_at
const TOKENS_FILE = './tokens.json';
const loadTokens = () => readJson(TOKENS_FILE, {});

// serverId -> { group, entry } for every server that has redeemed a token.
let activations = new Map();
const refreshActivations = (all = loadTokens()) => {
  activations = new Map();
  for (const [group, entries] of Object.entries(all)) {
    for (const entry of Object.values(entries)) {
      if (entry.server_id) activations.set(entry.server_id, { group, entry });
    }
  }
};
const saveTokens = (all) => {
  writeJson(TOKENS_FILE, all);
  refreshActivations(all);
};
refreshActivations();

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const makeToken = (len = 100) =>
  Array.from({ length: len }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');

// servers.json: per-server settings, created on activation.
//   { "<serverId>": { admins: [userId], modUserIds: [], modRoleIds: [], logChannelId: "" } }
const SERVERS_FILE = './servers.json';
const servers = readJson(SERVERS_FILE, {});
const saveServers = () => writeJson(SERVERS_FILE, servers);

const isActivated = (serverId) => activations.has(serverId);
const cfgFor = (serverId) => {
  const act = activations.get(serverId);
  if (!act) return null;
  return (servers[serverId] ??= {
    admins: act.entry.activated_by ? [act.entry.activated_by] : [],
    modUserIds: [],
    modRoleIds: [],
    logChannelId: '',
  });
};

// warnings.json: { serverId: { userId: [{ reason, by, at }] } }
const WARN_FILE = './warnings.json';
const warnings = readJson(WARN_FILE, {});
const saveWarnings = () => writeJson(WARN_FILE, warnings);

// ───────────────────────── BOT + HELPERS ─────────────────────────
const bot = new Bot(BOT_TOKEN);
let botId = null;

const asList = (r, key) => (Array.isArray(r) ? r : r?.[key] ?? []);

// Accepts <@id>, <#id> or a raw id.
const parseId = (s) => {
  if (!s) return null;
  const m = s.match(/^<[@#][!&]?([^>]+)>$/);
  return (m ? m[1] : s).trim() || null;
};

const parseMinutes = (s) => {
  const m = /^(\d+)([mhd]?)$/i.exec(s || '');
  if (!m) return null;
  const n = Number(m[1]);
  const mult = { '': 1, m: 1, h: 60, d: 1440 }[m[2].toLowerCase()];
  return Math.min(n * mult, MAX_TIMEOUT_MINUTES);
};

const isAdmin = (serverId, userId) => !!cfgFor(serverId)?.admins.includes(userId);

async function isMod(serverId, userId) {
  const cfg = cfgFor(serverId);
  if (!cfg) return false;
  if (cfg.admins.includes(userId) || cfg.modUserIds.includes(userId)) return true;
  if (!cfg.modRoleIds.length) return false;
  try {
    const m = await bot.member(serverId, userId);
    const roleIds = (m?.roles ?? []).map((r) => (typeof r === 'object' ? r.id : r));
    return roleIds.some((id) => cfg.modRoleIds.includes(id));
  } catch {
    return false;
  }
}

const explain = (e) => {
  const msg = e?.message || String(e);
  if (/403|forbidden|permission/i.test(msg)) {
    return `${msg}\nThe bot probably lacks the needed permission. Give it a role with Kick / Ban / Timeout / Manage messages / Manage channels in Server settings -> Members.`;
  }
  return msg;
};

async function modLog(msg, action, target, reason, extra = []) {
  const channel = cfgFor(msg.server_id)?.logChannelId;
  if (!channel) return;
  try {
    await bot.send(channel, '', {
      embeds: [{
        title: action,
        color: '#ed4245',
        fields: [
          ...(target ? [{ name: 'User', value: `<@${target}>`, inline: true }] : []),
          { name: 'Moderator', value: `<@${msg.author_id}>`, inline: true },
          { name: 'Channel', value: `<#${msg.channel_id}>`, inline: true },
          ...(reason ? [{ name: 'Reason', value: reason }] : []),
          ...extra,
        ],
        timestamp: new Date().toISOString(),
      }],
    });
  } catch (e) {
    console.error('mod log failed:', e.message);
  }
}

// Resolves and sanity-checks the user a command targets.
async function target(msg) {
  const id = parseId(msg.argv[0]);
  if (!id) throw new Error('Tell me who: mention them or paste their user id.');
  if (id === msg.author_id) throw new Error("You can't do that to yourself.");
  if (botId && id === botId) throw new Error("I'm not doing that to myself.");
  if (await isMod(msg.server_id, id)) throw new Error("That user is a moderator, so I won't touch them.");
  return id;
}

const reasonOf = (msg, from = 1) => msg.argv.slice(from).join(' ') || 'No reason given';

const NOT_ACTIVE = "This server hasn't activated the bot yet. The server owner can run `/token <your token>` to activate it.";

// Wraps a command: server-only, activated-only, mod-only (or admin-only), errors shown instead of crashing.
const guard = (fn, { admin = false } = {}) => async (msg) => {
  try {
    if (!msg.server_id) return await msg.reply('This command only works inside a server.');
    if (!isActivated(msg.server_id)) return await msg.reply(NOT_ACTIVE);
    const allowed = admin ? isAdmin(msg.server_id, msg.author_id) : await isMod(msg.server_id, msg.author_id);
    if (!allowed) {
      return await msg.reply(admin
        ? 'Only the server admin who activated the bot can do that.'
        : "You don't have permission to use moderation commands.");
    }
    await fn(msg);
  } catch (e) {
    console.error(`/${msg.command} failed:`, e);
    msg.reply(`⚠️ ${explain(e)}`).catch(() => {});
  }
};

const tryDm = (userId, text) => bot.dmSend(userId, text).catch(() => {});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let broadcasting = false;

async function pickChannel(serverId) {
  const chans = asList(await bot.channels(serverId, { type: 'text' }), 'channels');
  const postable = chans.filter((c) => !c.read_only);
  return postable.find((c) => c.name === 'general' && !c.private)
    ?? postable.find((c) => !c.private)
    ?? postable[0]
    ?? null;
}

bot.command('broadcast', 'Owner only: post a message in every server', async (msg) => {
  try {
    if (!OWNER_IDS.includes(msg.author_id)) return await msg.reply('Only the bot owner can use this.');
    const text = (msg.args || '').trim();
    if (!text) return await msg.reply('Usage: `/broadcast <message>`');
    if (broadcasting) return await msg.reply('A broadcast is already running.');

    const serverList = asList(await bot.servers(), 'servers');
    broadcasting = true;
    await msg.reply(`📣 Broadcasting to ${serverList.length} server(s)...`);

    let sent = 0;
    const failed = [];
    for (const server of serverList) {
      try {
        const channel = await pickChannel(server.id);
        if (!channel) throw new Error('no channel I can post in');
        await bot.send(channel.id, text);
        sent += 1;
      } catch (e) {
        failed.push(`${server.name ?? server.id}: ${e.message}`);
      }
      await sleep(2100); // stays under 30 messages a minute
    }
    await msg.say(`✅ Sent to ${sent}/${serverList.length}.` + (failed.length ? `\n❌ ${failed.join('\n❌ ')}` : ''));
  } catch (e) {
    msg.reply(`⚠️ ${e.message}`).catch(() => {});
  } finally {
    broadcasting = false;
  }
});
// ───────────────────────── ACTIVATION ─────────────────────────
bot.command('token', 'Activate the bot in this server: /token <your token>', async (msg) => {
  try {
    if (!msg.server_id) return await msg.reply('Run this inside the server you want to activate.');

    // Remove the message at once so the token doesn't sit in the channel.
    const res = await bot.bulkDelete(msg.channel_id, [msg.id]).catch(() => null);
    const deleted = !!res && (res.deleted ?? 1) > 0;
    const warnDelete = deleted ? '' : "\n⚠️ I couldn't delete your message. Delete it yourself, and give me the Manage messages permission.";

    if (isActivated(msg.server_id)) {
      return await bot.send(msg.channel_id, `This server is already activated.${warnDelete}`);
    }
    const given = msg.argv[0];
    if (!given) return await bot.send(msg.channel_id, 'Usage: `/token <your token>`');

    const all = loadTokens();
    const found = Object.values(all).flatMap((g) => Object.values(g)).find((t) => t.token === given);
    if (!found) return await bot.send(msg.channel_id, `That token isn't valid.${warnDelete}`);
    if (found.server_id) return await bot.send(msg.channel_id, `That token has already been used on a server.${warnDelete}`);

    found.server_id = msg.server_id;
    found.activated_by = msg.author_id;
    found.activated_at = new Date().toISOString();
    saveTokens(all);
    delete servers[msg.server_id]; // fresh settings, with the activator as admin
    cfgFor(msg.server_id);
    saveServers();

    await bot.send(
      msg.channel_id,
      `✅ Bot activated for this server, thanks <@${msg.author_id}>! You're the bot admin. Use \`/help\` to see commands, and \`/mods\` and \`/logchannel\` to set it up.${warnDelete}`,
    );
  } catch (e) {
    console.error('/token failed:', e);
    msg.reply(`⚠️ ${e.message || e}`).catch(() => {});
  }
});

// Server admin: who counts as a moderator, and where actions are logged.
bot.command('mods', 'Manage who can moderate: /mods list|adduser|removeuser|addrole|removerole', guard(async (msg) => {
  const cfg = cfgFor(msg.server_id);
  const [sub, rawId] = msg.argv;
  const id = parseId(rawId);
  const toggle = (arr, value, add) => {
    const i = arr.indexOf(value);
    if (add && i === -1) arr.push(value);
    if (!add && i !== -1) arr.splice(i, 1);
    saveServers();
  };
  switch ((sub || 'list').toLowerCase()) {
    case 'list':
      return msg.reply([
        '**Bot admins:** ' + (cfg.admins.map((u) => `<@${u}>`).join(', ') || 'none'),
        '**Moderator users:** ' + (cfg.modUserIds.map((u) => `<@${u}>`).join(', ') || 'none'),
        '**Moderator role ids:** ' + (cfg.modRoleIds.map((r) => `\`${r}\``).join(', ') || 'none'),
        '**Log channel:** ' + (cfg.logChannelId ? `<#${cfg.logChannelId}>` : 'not set'),
      ].join('\n'));
    case 'adduser':
      if (!id) throw new Error('Mention a user or paste their id.');
      toggle(cfg.modUserIds, id, true);
      return msg.reply(`Added <@${id}> as a moderator.`);
    case 'removeuser':
      if (!id) throw new Error('Mention a user or paste their id.');
      toggle(cfg.modUserIds, id, false);
      return msg.reply(`Removed <@${id}> from moderators.`);
    case 'addrole':
      if (!id) throw new Error('Paste the role id (Developer Mode -> right-click the role -> Copy ID).');
      toggle(cfg.modRoleIds, id, true);
      return msg.reply(`Members with role \`${id}\` are now moderators.`);
    case 'removerole':
      if (!id) throw new Error('Paste the role id.');
      toggle(cfg.modRoleIds, id, false);
      return msg.reply(`Role \`${id}\` is no longer a moderator role.`);
    default:
      return msg.reply('Usage: `/mods list`, `/mods adduser <user>`, `/mods removeuser <user>`, `/mods addrole <role id>`, `/mods removerole <role id>`');
  }
}, { admin: true }));

bot.command('logchannel', 'Set the mod-log channel: /logchannel <#channel> (or "off")', guard(async (msg) => {
  const cfg = cfgFor(msg.server_id);
  const arg = msg.argv[0];
  if (!arg) return msg.reply(cfg.logChannelId ? `Logging to <#${cfg.logChannelId}>. Use \`/logchannel off\` to stop.` : 'No log channel set. Use `/logchannel <#channel>`.');
  if (arg.toLowerCase() === 'off') {
    cfg.logChannelId = '';
    saveServers();
    return msg.reply('Mod log turned off.');
  }
  const id = parseId(arg);
  if (!id) throw new Error('Mention a channel or paste its id.');
  cfg.logChannelId = id;
  saveServers();
  await msg.reply(`Mod actions will be logged in <#${id}>.`);
}, { admin: true }));

// ───────────────────────── MODERATION COMMANDS ─────────────────────────
bot.command('help', 'List commands', async (msg) => {
  const active = msg.server_id && isActivated(msg.server_id);
  const lines = active ? [
    '**Moderation commands** (mods only)',
    '`/kick <user> [reason]`',
    '`/ban <user> [reason]`',
    '`/unban <user>`',
    '`/bans` list banned users',
    '`/timeout <user> <10m|2h|1d> [reason]`',
    '`/untimeout <user>`',
    '`/purge <1-100>` delete recent messages here',
    '`/warn <user> [reason]`',
    '`/warnings <user>`',
    '`/clearwarnings <user>`',
    '`/userinfo <user>`',
    '`/slowmode <seconds>` (0 turns it off)',
    '**Admin only:** `/mods`, `/logchannel`',
  ] : [NOT_ACTIVE];
  await msg.reply(lines.join('\n')).catch(() => {});
});

bot.command('kick', 'Kick a member: /kick <user> [reason]', guard(async (msg) => {
  const id = await target(msg);
  const reason = reasonOf(msg);
  await tryDm(id, `You were kicked from the server. Reason: ${reason}`);
  await bot.kick(msg.server_id, id);
  await msg.reply(`👢 Kicked <@${id}>. Reason: ${reason}`);
  await modLog(msg, 'Member kicked', id, reason);
}));

bot.command('ban', 'Ban a member: /ban <user> [reason]', guard(async (msg) => {
  const id = await target(msg);
  const reason = reasonOf(msg);
  await tryDm(id, `You were banned from the server. Reason: ${reason}`);
  await bot.ban(msg.server_id, id);
  await msg.reply(`🔨 Banned <@${id}>. Reason: ${reason}`);
  await modLog(msg, 'Member banned', id, reason);
}));

bot.command('unban', 'Unban a user: /unban <user id>', guard(async (msg) => {
  const id = parseId(msg.argv[0]);
  if (!id) throw new Error('Give me the id of the user to unban (see /bans).');
  await bot.unban(msg.server_id, id);
  await msg.reply(`✅ Unbanned \`${id}\`.`);
  await modLog(msg, 'Member unbanned', id, null);
}));

bot.command('bans', 'List banned users', guard(async (msg) => {
  const bans = asList(await bot.bans(msg.server_id), 'bans');
  if (!bans.length) return msg.reply('Nobody is banned.');
  const lines = bans.slice(0, 25).map((b) => {
    const name = b.username ?? b.user?.username ?? 'unknown';
    const id = b.user_id ?? b.user?.id ?? b.id;
    return `• ${name} (\`${id}\`)`;
  });
  const more = bans.length > 25 ? `\n…and ${bans.length - 25} more` : '';
  await msg.reply(`**Bans (${bans.length})**\n${lines.join('\n')}${more}`);
}));

bot.command('timeout', 'Timeout a member: /timeout <user> <10m|2h|1d> [reason]', guard(async (msg) => {
  const id = await target(msg);
  const minutes = parseMinutes(msg.argv[1]);
  if (!minutes) throw new Error('Give a duration like `10m`, `2h` or `1d`.');
  const reason = reasonOf(msg, 2);
  await bot.timeout(msg.server_id, id, minutes, reason);
  await msg.reply(`🔇 Timed out <@${id}> for ${minutes} minute(s). Reason: ${reason}`);
  await modLog(msg, 'Member timed out', id, reason, [{ name: 'Duration', value: `${minutes} min`, inline: true }]);
}));

bot.command('untimeout', 'Clear a timeout: /untimeout <user>', guard(async (msg) => {
  const id = parseId(msg.argv[0]);
  if (!id) throw new Error('Tell me who: mention them or paste their user id.');
  await bot.timeout(msg.server_id, id, 0);
  await msg.reply(`🔊 Cleared the timeout on <@${id}>.`);
  await modLog(msg, 'Timeout cleared', id, null);
}));

bot.command('purge', 'Delete recent messages here: /purge <1-100>', guard(async (msg) => {
  const n = Math.floor(Number(msg.argv[0]));
  if (!n || n < 1 || n > 100) throw new Error('Give a number from 1 to 100.');
  // Fetch one extra so the command message itself is included in the sweep.
  const recent = asList(await bot.messages(msg.channel_id, n + 1), 'messages');
  const ids = recent.slice(-(n + 1)).map((m) => m.id);
  if (!ids.length) return msg.reply('Nothing to delete.');
  const res = await bot.bulkDelete(msg.channel_id, ids);
  const note = res?.skipped ? ` (${res.skipped} skipped)` : '';
  const done = await bot.send(msg.channel_id, `🧹 Deleted ${res?.deleted ?? ids.length} message(s)${note}.`);
  await modLog(msg, 'Messages purged', null, null, [{ name: 'Count', value: String(res?.deleted ?? ids.length), inline: true }]);
  // Tidy up the confirmation after a few seconds.
  setTimeout(() => bot.bulkDelete(msg.channel_id, [done.id]).catch(() => {}), 5000);
}));

bot.command('warn', 'Warn a member: /warn <user> [reason]', guard(async (msg) => {
  const id = await target(msg);
  const reason = reasonOf(msg);
  const userWarnings = ((warnings[msg.server_id] ??= {})[id] ??= []);
  userWarnings.push({ reason, by: msg.author_id, at: new Date().toISOString() });
  saveWarnings();
  await tryDm(id, `You received a warning. Reason: ${reason}`);
  await msg.reply(`⚠️ Warned <@${id}> (warning #${userWarnings.length}). Reason: ${reason}`);
  await modLog(msg, 'Member warned', id, reason, [{ name: 'Total warnings', value: String(userWarnings.length), inline: true }]);
}));

bot.command('warnings', "Show a member's warnings: /warnings <user>", guard(async (msg) => {
  const id = parseId(msg.argv[0]);
  if (!id) throw new Error('Tell me who: mention them or paste their user id.');
  const userWarnings = warnings[msg.server_id]?.[id] ?? [];
  if (!userWarnings.length) return msg.reply(`<@${id}> has no warnings.`);
  const lines = userWarnings.map((w, i) => `${i + 1}. ${w.reason} (by <@${w.by}>, ${w.at.slice(0, 10)})`);
  await msg.reply(`**Warnings for <@${id}>**\n${lines.join('\n')}`);
}));

bot.command('clearwarnings', "Clear a member's warnings: /clearwarnings <user>", guard(async (msg) => {
  const id = parseId(msg.argv[0]);
  if (!id) throw new Error('Tell me who: mention them or paste their user id.');
  if (warnings[msg.server_id]?.[id]) {
    delete warnings[msg.server_id][id];
    saveWarnings();
  }
  await msg.reply(`🧽 Cleared warnings for <@${id}>.`);
  await modLog(msg, 'Warnings cleared', id, null);
}));

bot.command('userinfo', 'Look up a member: /userinfo <user>', guard(async (msg) => {
  const id = parseId(msg.argv[0]);
  if (!id) throw new Error('Tell me who: mention them or paste their user id.');
  const [user, member] = await Promise.all([bot.user(id), bot.member(msg.server_id, id).catch(() => null)]);
  const lines = [
    `**${user?.display_name ?? user?.username ?? 'Unknown'}** (\`${id}\`)`,
    member ? `Nickname: ${member.nickname ?? 'none'}` : 'Not a member of this server',
    member ? `Roles: ${(member.roles ?? []).length}` : null,
    member?.timeout ? `Timed out until: ${member.timeout}` : null,
    `Warnings: ${warnings[msg.server_id]?.[id]?.length ?? 0}`,
  ].filter(Boolean);
  await msg.reply(lines.join('\n'));
}));

bot.command('slowmode', 'Set slowmode in this channel: /slowmode <seconds>', guard(async (msg) => {
  const secs = Math.floor(Number(msg.argv[0]));
  if (Number.isNaN(secs) || secs < 0) throw new Error('Give a number of seconds (0 turns slowmode off).');
  await bot.editChannel(msg.channel_id, { slowmode: secs });
  await msg.reply(secs ? `🐢 Slowmode set to ${secs}s.` : 'Slowmode turned off.');
  await modLog(msg, 'Slowmode changed', null, null, [{ name: 'Seconds', value: String(secs), inline: true }]);
}));

// ───────────────────────── OWNER: LICENSE KEYS ─────────────────────────
// Create and manage the tokens you sell. Tokens are only ever sent by DM, never posted in a channel.
bot.command('keys', 'Owner only: manage license tokens (/keys list|add|show|remove|reset)', async (msg) => {
  try {
    if (!OWNER_IDS.includes(msg.author_id)) return await msg.reply('Only the bot owner can manage license keys.');
    const [subRaw, group, arg] = msg.argv;
    const sub = (subRaw || 'list').toLowerCase();
    const all = loadTokens();
    const usage = 'Usage: `/keys list [group]`, `/keys add <group> <purchaser>`, `/keys show <group> <id>`, `/keys remove <group> <id>`, `/keys reset <group> <id>`';
    const dm = (text) => bot.dmSend(msg.author_id, text)
      .catch(() => { throw new Error("I couldn't DM you. Check your DM settings."); });

    if (sub === 'list') {
      const groups = group ? { [group]: all[group] } : all;
      const lines = Object.entries(groups).flatMap(([g, entries]) =>
        entries
          ? [`**${g}** (${Object.keys(entries).length})`, ...Object.values(entries).map(
            (t) => `• #${t.id} ${t.purchaser} — ${t.server_id ? `active (server \`${t.server_id}\`)` : 'unused'}`,
          )]
          : [],
      );
      return await msg.reply(lines.length ? lines.join('\n') : 'No tokens saved.');
    }

    if (!group || !arg) return await msg.reply(usage);

    if (sub === 'add') {
      const purchaser = msg.argv.slice(2).join(' ');
      const entries = all[group] ?? {};
      const id = Math.max(0, ...Object.values(entries).map((t) => Number(t.id))) + 1;
      const token = makeToken();
      // DM first: if you can't receive it, nothing is saved.
      await dm(`Token #${id} for **${purchaser}** (${group}):\n\`${token}\``);
      (all[group] ??= {})[id] = { id, purchaser, token };
      saveTokens(all);
      return await msg.reply(`Created ${group} token #${id} for ${purchaser}. I sent it to you by DM.`);
    }

    const entry = all[group]?.[arg];
    if (!entry) throw new Error(`No token #${arg} in ${group}. Try \`/keys list ${group}\`.`);

    if (sub === 'show') {
      await dm(`Token #${entry.id} for **${entry.purchaser}** (${group}):\n\`${entry.token}\``);
      return await msg.reply('Sent you the token by DM.');
    }

    if (sub === 'reset') {
      if (entry.server_id) { delete servers[entry.server_id]; saveServers(); }
      delete entry.server_id;
      delete entry.activated_by;
      delete entry.activated_at;
      saveTokens(all);
      return await msg.reply(`Token #${arg} (${entry.purchaser}) is unused again and can be redeemed on a server.`);
    }

    if (sub === 'remove') {
      if (entry.server_id) { delete servers[entry.server_id]; saveServers(); }
      delete all[group][arg];
      if (!Object.keys(all[group]).length) delete all[group];
      saveTokens(all);
      return await msg.reply(`Removed ${group} token #${arg} (${entry.purchaser}).${entry.server_id ? ' That server is now deactivated.' : ''}`);
    }

    await msg.reply(usage);
  } catch (e) {
    console.error('/keys failed:', e);
    msg.reply(`⚠️ ${e.message || e}`).catch(() => {});
  }
});

// ───────────────────────── LIFECYCLE ─────────────────────────
bot.on('ready', (me) => {
  botId = me?.id ?? null;
  console.log('Moderation bot online as', me?.username, `(${activations.size} activated server(s))`);
  if (!OWNER_IDS.length) console.warn('WARNING: OWNER_IDS is empty, so nobody can create license tokens with /keys.');
});
bot.on('error', (e) => console.error('bot error:', e));

bot.start();
