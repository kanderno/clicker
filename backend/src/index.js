import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import { config } from './config.js';
import { supabase } from './db.js';
import { validateInitData } from './telegram.js';
import { listEventsWithOptions, toMyBetsView, toPlayerView, withCreators } from './events.js';
import { buildMinersView } from './miners.js';
import { buildLeaderboard } from './leaderboard.js';
import { SETTINGS, isImageUrl, settingsView, validateSettings } from './adminGame.js';
import {
  BOT_DESCRIPTION, BOT_SHORT_DESCRIPTION, createTelegramApi, handleUpdate, isHttpsUrl, parseRefParam, secretMatches,
} from './bot.js';
import { setupBot } from './botSetup.js';
import { createAutoEvents } from './autoEvents.js';
import { CLAN_ROUTES, registerClanRoutes } from './clans.js';
import { PASS_ROUTES, registerPassRoutes } from './pass.js';
import { FRIEND_BET_ROUTES, registerFriendBetRoutes, startSettleWatch } from './friendBets.js';
import { ECO_BUCKET, ECO_MAX_BYTES, ECO_MIME, cleanEcoMedia, ecoFilePath, ecoReportView } from './eco.js';

const app = Fastify({ logger: true, trustProxy: true });

await app.register(cors, { origin: config.origins.length ? config.origins : false });
// Лимиты считаем по игроку из проверенного JWT: IP за прокси берётся из X-Forwarded-For,
// который клиент может подделать и так обойти лимит. Без токена (или с поддельным) — по IP.
await app.register(rateLimit, {
  max: 120,
  timeWindow: '1 minute',
  keyGenerator: (req) => {
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) {
      try {
        return `u${app.jwt.verify(auth.slice(7)).uid}`;
      } catch { /* неверный токен: считаем по IP */ }
    }
    return req.ip;
  },
});
await app.register(jwt, { secret: config.jwtSecret, sign: { expiresIn: '7d' } });

// Все эндпоинты, кроме /auth и /health, подключают этот хук.
app.decorate('authenticate', async (req, reply) => {
  try {
    await req.jwtVerify();
  } catch {
    return reply.code(401).send({ error: 'unauthorized' });
  }
});

// Только для админов (ID берётся из подписанного JWT, а не из запроса).
app.decorate('requireAdmin', async (req, reply) => {
  if (!config.adminIds.includes(req.user.tg)) {
    return reply.code(403).send({ error: 'forbidden' });
  }
});

// Проверять заявки «Экология» могут админы и модераторы экологии (пока экология включена).
const isEcoReviewer = (tg) =>
  config.features.eco && (config.adminIds.includes(tg) || config.ecoModeratorIds.includes(tg));
app.decorate('requireEcoReviewer', async (req, reply) => {
  if (!isEcoReviewer(req.user.tg)) return reply.code(403).send({ error: 'forbidden' });
});

// Выключенные функции (ставки, переводы, экология): их маршруты отвечают 404, код остаётся на случай возврата.
const BETS_ROUTES = [
  '/events', '/bet', '/bet/free', '/free-bets', '/bets/mine',
  '/admin/events', '/admin/events/:id', '/admin/events/:id/resolve', '/admin/events/:id/cancel',
  ...FRIEND_BET_ROUTES,
];
const TRANSFER_ROUTES = ['/users/search', '/transfer', '/transfers', '/transfers/unseen', '/transfers/seen'];
const ECO_ROUTES = ['/eco', '/eco/upload', '/eco/reports', '/eco/review', '/eco/review/:id'];
const disabledRoutes = new Set([
  ...(config.features.bets ? [] : BETS_ROUTES),
  ...(config.features.transfers ? [] : TRANSFER_ROUTES),
  ...(config.features.eco ? [] : ECO_ROUTES),
  ...(config.features.clans ? [] : CLAN_ROUTES),
  ...(config.features.pass ? [] : PASS_ROUTES),
]);
app.addHook('onRequest', async (req, reply) => {
  if (disabledRoutes.has(req.routeOptions.url)) return reply.code(404).send({ error: 'feature_disabled' });
});

const USER_FIELDS = 'id, telegram_id, username, first_name, photo_url, balance';

// Переход по реферальной ссылке. Сама SQL-функция отсекает старых игроков и свою же ссылку.
async function referralInvite(req, referrerId, referredTg) {
  const { error } = await supabase.rpc('referral_invite', { p_referrer: referrerId, p_referred_tg: referredTg });
  if (error) req.log.error(error, 'referral_invite failed');
}

// Имя бота нужно для реферальной ссылки: берём из BOT_USERNAME или один раз спрашиваем у Telegram.
let botUsername = (process.env.BOT_USERNAME || '').replace(/^@/, '') || null;
async function getBotUsername() {
  if (!botUsername) {
    const me = await createTelegramApi(config.botToken, { base: config.telegramApiBase }).call('getMe');
    botUsername = me.username;
  }
  return botUsername;
}

app.get('/health', async () => ({ ok: true, time: new Date().toISOString() }));

app.post(
  '/auth',
  {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: {
      body: {
        type: 'object',
        required: ['initData'],
        properties: { initData: { type: 'string', minLength: 1, maxLength: 4096 } },
      },
    },
  },
  async (req, reply) => {
    const result = validateInitData(req.body.initData, config.botToken);
    if (!result) return reply.code(401).send({ error: 'invalid_init_data' });

    const { user: tg, startParam } = result;

    // Новый ли это игрок: реферальная награда только за тех, кого ещё не было в игре.
    const { data: existing, error: findError } = await supabase
      .from('users').select('id').eq('telegram_id', tg.id).maybeSingle();
    if (findError) {
      req.log.error(findError, 'users lookup failed');
      return reply.code(500).send({ error: 'db_error' });
    }
    const referrer = existing ? null : parseRefParam(startParam);
    if (referrer) await referralInvite(req, referrer, tg.id);

    // Upsert без поля balance: у существующего игрока баланс не трогаем.
    const { data, error } = await supabase
      .from('users')
      .upsert(
        {
          telegram_id: tg.id,
          username: tg.username ?? null,
          first_name: tg.first_name ?? null,
          // Аватарка из Telegram (есть, если игрок не скрыл фото настройками приватности)
          photo_url: typeof tg.photo_url === 'string' && tg.photo_url.startsWith('https://') ? tg.photo_url : null,
        },
        { onConflict: 'telegram_id' },
      )
      .select(USER_FIELDS)
      .single();

    if (error) {
      req.log.error(error, 'users upsert failed');
      return reply.code(500).send({ error: 'db_error' });
    }

    // Первый вход: если человек пришёл по ссылке (через бота или startapp), награду получают оба.
    if (!existing) {
      const { data: claim, error: claimError } = await supabase.rpc('referral_claim', { p_user: data.id });
      if (claimError) req.log.error(claimError, 'referral_claim failed');
      else if (Number(claim?.[0]?.welcome) > 0) data.balance = Number(data.balance) + Number(claim[0].welcome);
    }

    const token = app.jwt.sign({ uid: data.id, tg: data.telegram_id });
    return {
      token,
      user: data,
      isAdmin: config.adminIds.includes(data.telegram_id),
      isEcoReviewer: isEcoReviewer(data.telegram_id),
    };
  },
);

app.get('/me', { preHandler: app.authenticate }, async (req, reply) => {
  const { data, error } = await supabase
    .from('users')
    .select(USER_FIELDS)
    .eq('id', req.user.uid)
    .single();

  if (error || !data) return reply.code(404).send({ error: 'user_not_found' });
  return { user: data, isAdmin: config.adminIds.includes(data.telegram_id), isEcoReviewer: isEcoReviewer(data.telegram_id) };
});

app.post(
  '/tap',
  {
    preHandler: app.authenticate,
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: {
      body: {
        type: 'object',
        required: ['count'],
        properties: {
          count: { type: 'integer', minimum: 1, maximum: 1000000 },
          active: { type: 'number', minimum: 0, maximum: 3600 }, // сколько секунд игрок тапал (для комбо)
        },
      },
    },
  },
  async (req, reply) => {
    // Лимит 15 кликов/сек и бонус комбо за темп считаются внутри SQL-функции apply_taps (атомарно).
    const { data, error } = await supabase.rpc('apply_taps', {
      p_user: req.user.uid,
      p_count: req.body.count,
      p_active: req.body.active ?? null,
    });
    if (error || !data?.length) {
      req.log.error(error, 'apply_taps failed');
      return reply.code(500).send({ error: 'db_error' });
    }
    return { balance: data[0].new_balance, accepted: data[0].accepted, bonus: Number(data[0].bonus ?? 0) };
  },
);

// ---------- Главный экран: прокачка удара, стрик, заряды кражи ----------
const GAME_ERRORS = [
  'max_level', 'insufficient_funds', 'already_claimed', 'user_not_found', 'no_steal_charges', 'self_steal',
  'victim_not_found', 'victim_too_poor', 'victim_protected', 'steal_limit', 'self_transfer', 'recipient_not_found',
];
const gameLimit = { rateLimit: { max: 60, timeWindow: '1 minute' } };
function gameFail(req, reply, error, what) {
  const code = GAME_ERRORS.find((c) => error?.message?.includes(c));
  if (code) return reply.code(code.endsWith('not_found') ? 404 : 400).send({ error: code });
  req.log.error(error, what);
  return reply.code(500).send({ error: 'db_error' });
}

app.get('/game/state', { preHandler: app.authenticate, config: gameLimit }, async (req, reply) => {
  const { data, error } = await supabase.rpc('game_state', { p_user: req.user.uid });
  if (error || !data?.length) return gameFail(req, reply, error, 'game_state failed');
  const r = data[0];
  return {
    balance: Number(r.balance),
    tap: {
      level: r.tap_level,
      power: Number(r.tap_power),
      upgradeCost: r.tap_cost === null ? null : Number(r.tap_cost),
      maxLevel: r.tap_max,
    },
    streak: {
      days: r.streak_days,
      claimedToday: r.streak_claimed_today,
      next: r.streak_next,
      rewards: r.streak_rewards,
    },
    steals: { charges: r.steal_charges, price: Number(r.steal_price), max: r.steal_max },
    bonusSpins: r.bonus_spins,
    boost: { until: r.boost_until, mult: r.boost_mult },
    vip: { until: r.vip_until, wheelDiscount: r.vip_discount },
  };
});

app.post('/tap/upgrade', { preHandler: app.authenticate, config: gameLimit }, async (req, reply) => {
  const { data, error } = await supabase.rpc('tap_upgrade', { p_user: req.user.uid });
  if (error || !data?.length) return gameFail(req, reply, error, 'tap_upgrade failed');
  const r = data[0];
  return {
    balance: Number(r.new_balance),
    level: r.new_level,
    nextCost: r.next_cost === null ? null : Number(r.next_cost),
  };
});

app.post('/streak/claim', { preHandler: app.authenticate, config: gameLimit }, async (req, reply) => {
  const { data, error } = await supabase.rpc('streak_claim', { p_user: req.user.uid });
  if (error || !data?.length) return gameFail(req, reply, error, 'streak_claim failed');
  const r = data[0];
  return {
    day: r.day_count,
    coins: Number(r.coins),
    spins: r.spins,
    steals: r.steals,
    boost: r.boost_minutes,
    vip: r.vip_hours,
    balance: Number(r.new_balance),
  };
});

// Кража у выбранного игрока: тратится заряд, процент (2–10%) случайный и заранее игроку не показывается.
app.post(
  '/steal',
  {
    preHandler: app.authenticate,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: {
      body: { type: 'object', required: ['victimId'], properties: { victimId: { type: 'integer', minimum: 1 } } },
    },
  },
  async (req, reply) => {
    const { data, error } = await supabase.rpc('steal_player', { p_thief: req.user.uid, p_victim: req.body.victimId });
    if (error || !data?.length) return gameFail(req, reply, error, 'steal_player failed');
    const r = data[0];
    return { stolen: Number(r.stolen), balance: Number(r.new_balance), charges: r.charges_left };
  },
);

app.post('/steals/buy', { preHandler: app.authenticate, config: gameLimit }, async (req, reply) => {
  const { data, error } = await supabase.rpc('steal_buy', { p_user: req.user.uid });
  if (error || !data?.length) return gameFail(req, reply, error, 'steal_buy failed');
  return { balance: Number(data[0].new_balance), charges: data[0].charges };
});

app.post(
  '/steals/gift',
  {
    preHandler: app.authenticate,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: { body: { type: 'object', required: ['toId'], properties: { toId: { type: 'integer', minimum: 1 } } } },
  },
  async (req, reply) => {
    const { data, error } = await supabase.rpc('steal_gift', { p_from: req.user.uid, p_to: req.body.toId });
    if (error || !data?.length) return gameFail(req, reply, error, 'steal_gift failed');
    return { charges: data[0].charges_left };
  },
);

// ---------- Лидерборды и лиги ----------
app.get('/leaderboard', { preHandler: app.authenticate, config: gameLimit }, async (req, reply) => {
  // Недельные награды лиг выдаются при первом открытии лидерборда после конца недели (повторно не платятся).
  const settle = await supabase.rpc('league_settle');
  if (settle.error) req.log.error(settle.error, 'league_settle failed');

  const [rowsRes, leaguesRes, meRes] = await Promise.all([
    supabase.rpc('leaderboard_view', { p_user: req.user.uid, p_limit: 20 }),
    supabase.from('leagues').select('id, name, min_peak, reward_1, reward_2, reward_3'),
    supabase.from('users').select('peak_balance').eq('id', req.user.uid).single(),
  ]);
  const failed = [rowsRes, leaguesRes, meRes].find((r) => r.error);
  if (failed) {
    req.log.error(failed.error, 'leaderboard failed');
    return reply.code(500).send({ error: 'db_error' });
  }
  // @ники чужих игроков (а значит и ссылки на их профили) видит только админ.
  const isAdmin = config.adminIds.includes(req.user.tg);
  const rows = isAdmin
    ? rowsRes.data
    : rowsRes.data.map((r) => (r.user_id === req.user.uid ? r : { ...r, username: null }));
  return buildLeaderboard({
    rows,
    leagues: leaguesRes.data,
    myId: req.user.uid,
    peak: meRes.data.peak_balance,
  });
});

// ---------- Банк ----------
const BANK_ERRORS = ['insufficient_funds', 'bad_amount', 'user_not_found'];
function bankFail(req, reply, error) {
  const code = BANK_ERRORS.find((c) => error?.message?.includes(c));
  if (code) return reply.code(400).send({ error: code });
  req.log.error(error, 'bank rpc failed');
  return reply.code(500).send({ error: 'db_error' });
}

const amountBody = {
  type: 'object',
  required: ['amount'],
  properties: { amount: { type: 'integer', minimum: 1, maximum: 1000000000000 } },
};
const bankLimit = { rateLimit: { max: 60, timeWindow: '1 minute' } };

app.get('/bank/state', { preHandler: app.authenticate, config: bankLimit }, async (req, reply) => {
  const { data, error } = await supabase.rpc('bank_state', { p_user: req.user.uid });
  if (error || !data?.length) return bankFail(req, reply, error);
  const r = data[0];
  return {
    wallet: r.wallet_balance,
    savings: r.savings_balance,
    hourlyGain: r.hourly_gain,
    ratePerHour: r.rate_per_hour,
    maxHours: r.max_hours,
  };
});

for (const [path, fn] of [['/bank/deposit', 'bank_deposit'], ['/bank/withdraw', 'bank_withdraw']]) {
  app.post(
    path,
    { preHandler: app.authenticate, config: bankLimit, schema: { body: amountBody } },
    async (req, reply) => {
      const { data, error } = await supabase.rpc(fn, { p_user: req.user.uid, p_amount: req.body.amount });
      if (error || !data?.length) return bankFail(req, reply, error);
      return { wallet: data[0].wallet_balance, savings: data[0].savings_balance };
    },
  );
}

// ---------- Telegram-бот: приветствие (вебхук) ----------
if (config.webhookSecret && isHttpsUrl(config.webAppUrl)) {
  const tg = createTelegramApi(config.botToken, { base: config.telegramApiBase });
  app.post('/telegram/webhook', { config: { rateLimit: false } }, async (req, reply) => {
    // Принимаем только запросы с секретом, который мы сами передали Telegram при setWebhook
    if (!secretMatches(req.headers['x-telegram-bot-api-secret-token'], config.webhookSecret)) {
      return reply.code(403).send({ error: 'forbidden' });
    }
    try {
      await handleUpdate(req.body, {
        api: tg,
        webAppUrl: config.webAppUrl,
        onReferral: (referrerId, referredTg) => referralInvite(req, referrerId, referredTg),
      });
    } catch (err) {
      // Всегда отвечаем 200, иначе Telegram будет бесконечно повторять то же сообщение
      req.log.error({ err: err.message }, 'telegram update failed');
    }
    return { ok: true };
  });
} else {
  app.log.info('Вебхук Telegram выключен (нужны WEBAPP_URL с https и TELEGRAM_WEBHOOK_SECRET)');
}

// ---------- Майнеры ----------
const MINER_ERRORS = [
  'not_enough_parts', 'max_level', 'insufficient_funds', 'miner_limit',
  'bad_type', 'miner_not_found', 'bad_part', 'bad_qty', 'user_not_found',
];
const minerLimit = { rateLimit: { max: 60, timeWindow: '1 minute' } };
function minerFail(req, reply, error, what) {
  const code = MINER_ERRORS.find((c) => error?.message?.includes(c));
  if (code) return reply.code(400).send({ error: code });
  req.log.error(error, what);
  return reply.code(500).send({ error: 'db_error' });
}

app.get('/miners', { preHandler: app.authenticate, config: minerLimit }, async (req, reply) => {
  const uid = req.user.uid;
  const [me, parts, inv, types, recipes, overview, cfg] = await Promise.all([
    supabase.from('users').select('balance').eq('id', uid).single(),
    supabase.from('part_types').select('id, code, name, shop_price').order('sort'),
    supabase.from('parts_inventory').select('part_type_id, qty').eq('user_id', uid),
    supabase.from('miner_types').select('id, code, name, base_income, max_level').eq('active', true).order('sort'),
    supabase.from('miner_recipes').select('miner_type_id, part_type_id, qty'),
    supabase.rpc('miners_overview', { p_user: uid }),
    supabase.rpc('miners_config'),
  ]);
  const failed = [me, parts, inv, types, recipes, overview, cfg].find((r) => r.error);
  if (failed || !cfg.data?.length) return minerFail(req, reply, failed?.error, 'miners view failed');

  return buildMinersView({
    balance: me.data.balance,
    parts: parts.data,
    inventory: inv.data,
    types: types.data,
    recipes: recipes.data,
    overview: overview.data,
    config: cfg.data[0],
  });
});

app.post(
  '/miners/build',
  {
    preHandler: app.authenticate,
    config: minerLimit,
    schema: { body: { type: 'object', required: ['typeId'], properties: { typeId: { type: 'integer', minimum: 1 } } } },
  },
  async (req, reply) => {
    const { data, error } = await supabase.rpc('miner_build', { p_user: req.user.uid, p_type: req.body.typeId });
    if (error || !data?.length) return minerFail(req, reply, error, 'miner_build failed');
    return { minerId: data[0].new_miner_id };
  },
);

app.post(
  '/miners/collect',
  { preHandler: app.authenticate, config: minerLimit },
  async (req, reply) => {
    const { data, error } = await supabase.rpc('miners_collect', { p_user: req.user.uid });
    if (error || !data?.length) return minerFail(req, reply, error, 'miners_collect failed');
    return { collected: data[0].collected, balance: data[0].new_balance };
  },
);

app.post(
  '/miners/:id/upgrade',
  {
    preHandler: app.authenticate,
    config: minerLimit,
    schema: { params: { type: 'object', properties: { id: { type: 'integer', minimum: 1 } } } },
  },
  async (req, reply) => {
    const { data, error } = await supabase.rpc('miner_upgrade', { p_user: req.user.uid, p_miner: req.params.id });
    if (error || !data?.length) return minerFail(req, reply, error, 'miner_upgrade failed');
    return { balance: data[0].new_balance, level: data[0].new_level, paid: data[0].paid };
  },
);

app.post(
  '/parts/buy',
  {
    preHandler: app.authenticate,
    config: minerLimit,
    schema: {
      body: {
        type: 'object',
        required: ['partId', 'qty'],
        properties: {
          partId: { type: 'integer', minimum: 1 },
          qty: { type: 'integer', minimum: 1, maximum: 100 },
        },
      },
    },
  },
  async (req, reply) => {
    const { data, error } = await supabase.rpc('part_buy', {
      p_user: req.user.uid,
      p_part: req.body.partId,
      p_qty: req.body.qty,
    });
    if (error || !data?.length) return minerFail(req, reply, error, 'part_buy failed');
    return { balance: data[0].new_balance, qty: data[0].new_qty };
  },
);

// ---------- Локации (пассивный доход вместо майнеров) ----------
const LOCATION_ERRORS = ['max_level', 'insufficient_funds', 'location_not_found', 'user_not_found'];
function locationFail(req, reply, error, what) {
  const code = LOCATION_ERRORS.find((c) => error?.message?.includes(c));
  if (code) return reply.code(code.endsWith('not_found') ? 404 : 400).send({ error: code });
  req.log.error(error, what);
  return reply.code(500).send({ error: 'db_error' });
}

app.get('/locations', { preHandler: app.authenticate, config: minerLimit }, async (req, reply) => {
  const uid = req.user.uid;
  const [overview, state, leagues, cap] = await Promise.all([
    supabase.rpc('locations_overview', { p_user: uid }),
    supabase.rpc('game_state', { p_user: uid }),
    supabase.from('leagues').select('min_peak'),
    supabase.from('settings').select('value').eq('key', 'locations_cap_hours').maybeSingle(),
  ]);
  const failed = [overview, state, leagues, cap].find((r) => r.error);
  if (failed || !state.data?.length) return locationFail(req, reply, failed?.error, 'locations view failed');

  const st = state.data[0];
  const peak = Number(st.peak_balance);
  const nextMin = leagues.data.map((l) => Number(l.min_peak)).filter((m) => m > peak).sort((a, b) => a - b)[0];
  const locations = overview.data.map((l) => ({
    id: l.type_id,
    code: l.code,
    name: l.name,
    imageUrl: l.image_url,
    level: l.level,
    maxLevel: l.max_level,
    incomePerHour: Number(l.income_per_hour),
    nextIncome: l.next_income === null ? null : Number(l.next_income),
    upgradeCost: l.upgrade_cost === null ? null : Number(l.upgrade_cost),
    pending: Number(l.pending),
    pendingMax: Number(l.pending_max),
  }));
  return {
    balance: Number(st.balance),
    tapPower: Number(st.tap_power),
    coinsToNext: nextMin === undefined ? null : nextMin - peak,
    capHours: Number(cap.data?.value ?? 3),
    profitPerHour: locations.reduce((sum, l) => sum + l.incomePerHour, 0),
    pendingTotal: locations.reduce((sum, l) => sum + l.pending, 0),
    locations,
  };
});

app.post(
  '/locations/:id/upgrade',
  {
    preHandler: app.authenticate,
    config: minerLimit,
    schema: { params: { type: 'object', properties: { id: { type: 'integer', minimum: 1 } } } },
  },
  async (req, reply) => {
    const { data, error } = await supabase.rpc('location_upgrade', { p_user: req.user.uid, p_type: req.params.id });
    if (error || !data?.length) return locationFail(req, reply, error, 'location_upgrade failed');
    return { balance: Number(data[0].new_balance), level: data[0].new_level, paid: Number(data[0].paid) };
  },
);

app.post('/locations/collect', { preHandler: app.authenticate, config: minerLimit }, async (req, reply) => {
  const { data, error } = await supabase.rpc('locations_collect', { p_user: req.user.uid });
  if (error || !data?.length) return locationFail(req, reply, error, 'locations_collect failed');
  return { collected: Number(data[0].collected), balance: Number(data[0].new_balance) };
});

// ---------- Колесо фортуны ----------
const WHEEL_ERRORS = ['free_spin_used', 'paid_limit', 'no_bonus_spins', 'insufficient_funds', 'user_not_found', 'bad_mode'];
const wheelLimit = { rateLimit: { max: 30, timeWindow: '1 minute' } };

app.get('/wheel', { preHandler: app.authenticate, config: wheelLimit }, async (req, reply) => {
  const [stateRes, prizesRes] = await Promise.all([
    supabase.rpc('wheel_state', { p_user: req.user.uid }),
    // Веса (шансы) игроку не отдаём: только то, что нужно для отрисовки секторов.
    supabase.from('prizes').select('id, kind, value, label, image_url').eq('active', true).order('sort').order('id'),
  ]);
  if (stateRes.error || !stateRes.data?.length || prizesRes.error) {
    req.log.error(stateRes.error || prizesRes.error, 'wheel state failed');
    return reply.code(500).send({ error: 'db_error' });
  }
  const st = stateRes.data[0];
  return {
    freeAvailable: st.free_available,
    paidToday: st.paid_today,
    paidMax: st.paid_max,
    price: st.price,
    secondsToReset: st.seconds_to_reset,
    bonusSpins: st.bonus_spins,
    stealCharges: st.steal_charges,
    basePrice: st.base_price,
    vipUntil: st.vip_until,
    prizes: prizesRes.data,
  };
});

app.post(
  '/wheel/spin',
  {
    preHandler: app.authenticate,
    config: wheelLimit,
    schema: {
      body: {
        type: 'object',
        required: ['mode'],
        properties: { mode: { type: 'string', enum: ['free', 'paid', 'bonus'] } },
      },
    },
  },
  async (req, reply) => {
    // Приз выбирается на сервере (SQL, криптостойкий рандом). Клиент только анимирует присланный результат.
    const { data, error } = await supabase.rpc('wheel_spin', { p_user: req.user.uid, p_mode: req.body.mode });
    if (error || !data?.length) {
      const code = WHEEL_ERRORS.find((c) => error?.message?.includes(c));
      if (code) return reply.code(400).send({ error: code });
      req.log.error(error, 'wheel_spin failed');
      return reply.code(500).send({ error: 'db_error' });
    }
    const r = data[0];
    return {
      prize: { id: r.prize_id, label: r.prize_label, kind: r.prize_kind, value: r.prize_value },
      balance: r.new_balance,
      wasFree: r.was_free,
    };
  },
);

// ---------- Уведомления о кражах ----------
// Жертва должна узнать, куда пропали монеты. Вор остаётся анонимным.
app.get('/steals/unseen', { preHandler: app.authenticate }, async (req, reply) => {
  const [stealsRes, meRes] = await Promise.all([
    supabase
      .from('steals')
      .select('id, amount, created_at')
      .eq('victim_id', req.user.uid)
      .eq('seen', false)
      .order('id', { ascending: true })
      .limit(50),
    supabase.from('users').select('balance').eq('id', req.user.uid).single(),
  ]);
  if (stealsRes.error || meRes.error) {
    req.log.error(stealsRes.error || meRes.error, 'unseen steals failed');
    return reply.code(500).send({ error: 'db_error' });
  }
  return { balance: meRes.data.balance, steals: stealsRes.data };
});

// Помечаем прочитанными только то, что игрок реально увидел (id <= upToId): кражи, случившиеся позже, не теряются.
app.post(
  '/steals/seen',
  {
    preHandler: app.authenticate,
    schema: {
      body: { type: 'object', required: ['upToId'], properties: { upToId: { type: 'integer', minimum: 1 } } },
    },
  },
  async (req, reply) => {
    const { error } = await supabase
      .from('steals')
      .update({ seen: true })
      .eq('victim_id', req.user.uid)
      .eq('seen', false)
      .lte('id', req.body.upToId);
    if (error) {
      req.log.error(error, 'mark steals seen failed');
      return reply.code(500).send({ error: 'db_error' });
    }
    return { ok: true };
  },
);

// ---------- Уведомления (результаты ставок и др.) ----------
app.get('/notices/unseen', { preHandler: app.authenticate }, async (req, reply) => {
  const [rowsRes, meRes] = await Promise.all([
    supabase
      .from('notices')
      .select('id, kind, amount, title, body, created_at')
      .eq('user_id', req.user.uid)
      .eq('seen', false)
      .order('id', { ascending: true })
      .limit(50),
    supabase.from('users').select('balance').eq('id', req.user.uid).single(),
  ]);
  if (rowsRes.error || meRes.error) {
    req.log.error(rowsRes.error || meRes.error, 'unseen notices failed');
    return reply.code(500).send({ error: 'db_error' });
  }
  return {
    balance: meRes.data.balance,
    notices: rowsRes.data.map((n) => ({ ...n, amount: Number(n.amount) })),
  };
});

app.post(
  '/notices/seen',
  {
    preHandler: app.authenticate,
    schema: {
      body: { type: 'object', required: ['upToId'], properties: { upToId: { type: 'integer', minimum: 1 } } },
    },
  },
  async (req, reply) => {
    const { error } = await supabase
      .from('notices')
      .update({ seen: true })
      .eq('user_id', req.user.uid)
      .eq('seen', false)
      .lte('id', req.body.upToId);
    if (error) {
      req.log.error(error, 'mark notices seen failed');
      return reply.code(500).send({ error: 'db_error' });
    }
    return { ok: true };
  },
);

// ---------- Переводы между игроками ----------
const TRANSFER_ERRORS = [
  'bad_amount', 'bad_comment', 'self_transfer', 'insufficient_funds',
  'daily_limit', 'recipient_not_found', 'user_not_found',
];
const PUBLIC_USER_FIELDS = 'id, username, first_name, photo_url'; // баланс и Telegram ID чужим игрокам не отдаём
const transferLimit = { rateLimit: { max: 30, timeWindow: '1 minute' } };

// Поиск получателя по @нику или имени. Минимум 2 символа: список всех игроков целиком не выдаём.
app.get(
  '/users/search',
  {
    preHandler: app.authenticate,
    config: transferLimit,
    schema: {
      querystring: {
        type: 'object',
        required: ['q'],
        properties: { q: { type: 'string', minLength: 1, maxLength: 64 } },
      },
    },
  },
  async (req, reply) => {
    // В фильтре PostgREST запятые и скобки — разделители, поэтому из запроса их вырезаем.
    const term = req.query.q.trim().replace(/^@/, '').replace(/[%,()\\'"*]/g, '');
    if (term.length < 2) return { users: [] };
    const { data, error } = await supabase
      .from('users')
      .select(PUBLIC_USER_FIELDS)
      .or(`username.ilike.%${term}%,first_name.ilike.%${term}%`)
      .neq('id', req.user.uid)
      .order('id', { ascending: true })
      .limit(20);
    if (error) {
      req.log.error(error, 'users search failed');
      return reply.code(500).send({ error: 'db_error' });
    }
    return { users: data };
  },
);

app.post(
  '/transfer',
  {
    preHandler: app.authenticate,
    config: transferLimit,
    schema: {
      body: {
        type: 'object',
        required: ['toId', 'amount'],
        properties: {
          toId: { type: 'integer', minimum: 1 },
          amount: { type: 'integer', minimum: 1, maximum: 1000000000000 },
          comment: { type: 'string', maxLength: 100 },
        },
      },
    },
  },
  async (req, reply) => {
    // Отправитель берётся только из JWT: перевести чужие монеты нельзя.
    const { data, error } = await supabase.rpc('transfer_coins', {
      p_from: req.user.uid,
      p_to: req.body.toId,
      p_amount: req.body.amount,
      p_comment: req.body.comment ?? null,
    });
    if (error || !data?.length) {
      const code = TRANSFER_ERRORS.find((c) => error?.message?.includes(c));
      if (code) return reply.code(code === 'recipient_not_found' ? 404 : 400).send({ error: code });
      req.log.error(error, 'transfer_coins failed');
      return reply.code(500).send({ error: 'db_error' });
    }
    return { balance: data[0].new_balance, transferId: data[0].transfer_id };
  },
);

async function loadTransferUsers(rows) {
  const ids = [...new Set(rows.flatMap((t) => [t.from_id, t.to_id]))];
  if (!ids.length) return { byId: new Map() };
  const { data, error } = await supabase.from('users').select(PUBLIC_USER_FIELDS).in('id', ids);
  return { byId: new Map((data ?? []).map((u) => [u.id, u])), error };
}

// История: последние входящие и исходящие переводы.
app.get('/transfers', { preHandler: app.authenticate }, async (req, reply) => {
  const uid = req.user.uid;
  const { data: rows, error } = await supabase
    .from('transfers')
    .select('id, from_id, to_id, amount, comment, created_at')
    .or(`from_id.eq.${uid},to_id.eq.${uid}`)
    .order('id', { ascending: false })
    .limit(30);
  if (error) {
    req.log.error(error, 'transfers list failed');
    return reply.code(500).send({ error: 'db_error' });
  }
  const { byId, error: uErr } = await loadTransferUsers(rows);
  if (uErr) {
    req.log.error(uErr, 'transfers users failed');
    return reply.code(500).send({ error: 'db_error' });
  }
  return {
    transfers: rows.map((t) => {
      const outgoing = t.from_id === uid;
      return {
        id: t.id,
        outgoing,
        amount: Number(t.amount),
        comment: t.comment,
        createdAt: t.created_at,
        other: byId.get(outgoing ? t.to_id : t.from_id) ?? null,
      };
    }),
  };
});

// Уведомления о входящих переводах (как у краж, но отправитель виден).
app.get('/transfers/unseen', { preHandler: app.authenticate }, async (req, reply) => {
  const [rowsRes, meRes] = await Promise.all([
    supabase
      .from('transfers')
      .select('id, from_id, to_id, amount, comment')
      .eq('to_id', req.user.uid)
      .eq('seen', false)
      .order('id', { ascending: true })
      .limit(50),
    supabase.from('users').select('balance').eq('id', req.user.uid).single(),
  ]);
  if (rowsRes.error || meRes.error) {
    req.log.error(rowsRes.error || meRes.error, 'unseen transfers failed');
    return reply.code(500).send({ error: 'db_error' });
  }
  const { byId, error: uErr } = await loadTransferUsers(rowsRes.data);
  if (uErr) {
    req.log.error(uErr, 'unseen transfers users failed');
    return reply.code(500).send({ error: 'db_error' });
  }
  return {
    balance: meRes.data.balance,
    transfers: rowsRes.data.map((t) => ({
      id: t.id,
      amount: Number(t.amount),
      comment: t.comment,
      from: byId.get(t.from_id) ?? null,
    })),
  };
});

app.post(
  '/transfers/seen',
  {
    preHandler: app.authenticate,
    schema: {
      body: { type: 'object', required: ['upToId'], properties: { upToId: { type: 'integer', minimum: 1 } } },
    },
  },
  async (req, reply) => {
    const { error } = await supabase
      .from('transfers')
      .update({ seen: true })
      .eq('to_id', req.user.uid)
      .eq('seen', false)
      .lte('id', req.body.upToId);
    if (error) {
      req.log.error(error, 'mark transfers seen failed');
      return reply.code(500).send({ error: 'db_error' });
    }
    return { ok: true };
  },
);

// ---------- Предсказания (для игроков) ----------
const BET_ERRORS = [
  'event_closed', 'event_not_found', 'bad_option', 'insufficient_funds',
  'other_option', 'bad_amount', 'user_not_found', 'not_member', 'clan_free_bet', 'not_invited',
];

// Ставки и пулы видны всем. Множитель только для отображения: итоговая выплата считается при закрытии.
// Открытые и недавно закрытые события одним списком: самые новые сверху, старые и закрытые ниже.
const CLOSED_EVENTS_SHOWN = 20;
// События с моими ставками: общие (scope = {}), клана ({ community }) или с друзьями ({ ids }).
// У прогнозов игроков добавляем создателя с рейтингом честности и мой голос. { events } или { error }.
async function playerEvents(uid, scope = {}) {
  const [openRes, closedRes] = await Promise.all([
    listEventsWithOptions(supabase, { statuses: ['open'], orderBy: 'id', ascending: false, ...scope }),
    listEventsWithOptions(supabase, {
      statuses: ['resolved', 'cancelled'],
      orderBy: 'id',
      ascending: false,
      limit: CLOSED_EVENTS_SHOWN,
      ...scope,
    }),
  ]);
  const error = openRes.error || closedRes.error;
  if (error) return { error };
  const events = [...openRes.events, ...closedRes.events].sort((a, b) => b.id - a.id);
  if (!events.length) return { events: [] };
  const eventIds = events.map((e) => e.id);
  const creatorIds = [...new Set(events.map((e) => e.creator_id).filter(Boolean))];

  const [betsRes, creatorsRes, votesRes] = await Promise.all([
    supabase.from('bets').select('event_id, option_id, amount, free_amount, payout')
      .eq('user_id', uid).in('event_id', eventIds),
    creatorIds.length
      ? supabase.from('users').select('id, username, first_name, photo_url, truth_settled, truth_fair, truth_unfair')
        .in('id', creatorIds)
      : Promise.resolve({ data: [] }),
    creatorIds.length
      ? supabase.from('event_votes').select('event_id, fair').eq('user_id', uid).in('event_id', eventIds)
      : Promise.resolve({ data: [] }),
  ]);
  const failed = betsRes.error || creatorsRes.error || votesRes.error;
  if (failed) return { error: failed };

  const mine = new Map();
  for (const b of betsRes.data) {
    mine.set(b.event_id, {
      optionId: b.option_id,
      amount: Number(b.amount),
      freeAmount: Number(b.free_amount),
      payout: b.payout === null ? null : Number(b.payout),
    });
  }
  return {
    events: withCreators(
      toPlayerView(events, mine),
      events,
      new Map(creatorsRes.data.map((u) => [u.id, u])),
      new Map(votesRes.data.map((v) => [v.event_id, v.fair])),
      uid,
    ),
  };
}

// Числовые настройки с умолчаниями из SETTINGS: { values } или { error }.
async function loadNumSettings(keys) {
  const { data, error } = await supabase.from('settings').select('key, value').in('key', keys);
  if (error) return { error };
  const byKey = new Map(data.map((r) => [r.key, Number(r.value)]));
  return { values: Object.fromEntries(keys.map((k) => [k, byKey.get(k) ?? SETTINGS[k].def])) };
}

registerClanRoutes(app, { supabase, playerEvents, loadNumSettings });
registerFriendBetRoutes(app, { supabase, playerEvents });
registerPassRoutes(app, { supabase, betsOn: config.features.bets });

app.get('/events', { preHandler: app.authenticate }, async (req, reply) => {
  const { events, error } = await playerEvents(req.user.uid);
  if (error) {
    req.log.error(error, 'events list failed');
    return reply.code(500).send({ error: 'db_error' });
  }
  return { events };
});

app.post(
  '/bet',
  {
    preHandler: app.authenticate,
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: {
      body: {
        type: 'object',
        required: ['eventId', 'optionId', 'amount'],
        properties: {
          eventId: { type: 'integer', minimum: 1 },
          optionId: { type: 'integer', minimum: 1 },
          amount: { type: 'integer', minimum: 1, maximum: 1000000000000 },
        },
      },
    },
  },
  async (req, reply) => {
    // Дедлайн, баланс, списание, ставка, пул: всё внутри SQL-функции place_bet, одной транзакцией.
    const { eventId, optionId, amount } = req.body;
    const { data, error } = await supabase.rpc('place_bet', {
      p_user: req.user.uid,
      p_event: eventId,
      p_option: optionId,
      p_amount: amount,
    });
    if (error || !data?.length) {
      const code = BET_ERRORS.find((c) => error?.message?.includes(c));
      if (code) return reply.code(400).send({ error: code });
      req.log.error(error, 'place_bet failed');
      return reply.code(500).send({ error: 'db_error' });
    }
    return { balance: data[0].new_balance, myStake: data[0].my_stake, optionPool: data[0].option_pool };
  },
);

// ---------- Бесплатные ставки ----------
app.get('/free-bets', { preHandler: app.authenticate }, async (req, reply) => {
  const { data, error } = await supabase
    .from('free_bets')
    .select('id, amount, created_at')
    .eq('user_id', req.user.uid)
    .eq('status', 'available')
    .order('id', { ascending: true });
  if (error) {
    req.log.error(error, 'free bets list failed');
    return reply.code(500).send({ error: 'db_error' });
  }
  return { freeBets: data };
});

app.post(
  '/bet/free',
  {
    preHandler: app.authenticate,
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    schema: {
      body: {
        type: 'object',
        required: ['eventId', 'optionId', 'freeBetId'],
        properties: {
          eventId: { type: 'integer', minimum: 1 },
          optionId: { type: 'integer', minimum: 1 },
          freeBetId: { type: 'integer', minimum: 1 },
        },
      },
    },
  },
  async (req, reply) => {
    // Монеты игрока не списываются: бесплатная часть идёт в пул за счёт казино. Всё в одной транзакции SQL.
    const { eventId, optionId, freeBetId } = req.body;
    const { data, error } = await supabase.rpc('place_free_bet', {
      p_user: req.user.uid,
      p_event: eventId,
      p_option: optionId,
      p_free_bet: freeBetId,
    });
    if (error || !data?.length) {
      const code = [...BET_ERRORS, 'free_bet_unavailable'].find((c) => error?.message?.includes(c));
      if (code) return reply.code(400).send({ error: code });
      req.log.error(error, 'place_free_bet failed');
      return reply.code(500).send({ error: 'db_error' });
    }
    return { myStake: data[0].my_stake, optionPool: data[0].option_pool, myFree: data[0].my_free };
  },
);

app.get('/bets/mine', { preHandler: app.authenticate }, async (req, reply) => {
  const fail = (error, what) => {
    req.log.error(error, what);
    return reply.code(500).send({ error: 'db_error' });
  };

  const { data: bets, error } = await supabase
    .from('bets')
    .select('id, event_id, option_id, amount, free_amount, payout')
    .eq('user_id', req.user.uid)
    .order('id', { ascending: false })
    .limit(30);
  if (error) return fail(error, 'my bets failed');

  const { data: me, error: meErr } = await supabase.from('users').select('balance').eq('id', req.user.uid).single();
  if (meErr) return fail(meErr, 'balance failed');
  if (!bets.length) return { balance: me.balance, bets: [] };

  const { data: events, error: evErr } = await supabase
    .from('events')
    .select('id, title, status, winning_option_id, refunded')
    .in('id', [...new Set(bets.map((b) => b.event_id))]);
  if (evErr) return fail(evErr, 'my bets events failed');

  const optionIds = new Set(bets.map((b) => b.option_id));
  for (const e of events) if (e.winning_option_id) optionIds.add(e.winning_option_id);
  const { data: options, error: optErr } = await supabase
    .from('event_options')
    .select('id, title')
    .in('id', [...optionIds]);
  if (optErr) return fail(optErr, 'my bets options failed');

  return {
    balance: me.balance,
    bets: toMyBetsView(
      bets,
      new Map(events.map((e) => [e.id, e])),
      new Map(options.map((o) => [o.id, o])),
    ),
  };
});

// ---------- Админка: предсказания ----------
const adminOnly = [app.authenticate, app.requireAdmin];
const EVENT_ERRORS = ['bad_title', 'bad_options', 'bad_deadline', 'bad_odds', 'bad_mode'];

app.get('/admin/events', { preHandler: adminOnly }, async (req, reply) => {
  const { events, error } = await listEventsWithOptions(supabase);
  if (error) {
    req.log.error(error, 'admin events list failed');
    return reply.code(500).send({ error: 'db_error' });
  }
  return { events };
});

app.post(
  '/admin/events',
  {
    preHandler: adminOnly,
    schema: {
      body: {
        type: 'object',
        required: ['title', 'deadline', 'options'],
        properties: {
          title: { type: 'string', minLength: 3, maxLength: 200 },
          description: { type: 'string', maxLength: 1000 },
          deadline: { type: 'string', format: 'date-time' },
          options: { type: 'array', minItems: 2, maxItems: 10, items: { type: 'string', minLength: 1, maxLength: 100 } },
          // 'pool' — тотализатор (как раньше), 'odds' — фиксированные коэффициенты
          payoutMode: { type: 'string', enum: ['pool', 'odds'] },
          // Коэффициенты: по одному на вариант, нужны только при payoutMode = 'odds'
          odds: { type: 'array', minItems: 2, maxItems: 10, items: { type: 'number', minimum: 1.01, maximum: 1000 } },
        },
      },
    },
  },
  async (req, reply) => {
    const { title, description, deadline, options, payoutMode = 'pool', odds } = req.body;
    // Длину массивов проверяет и SQL (bad_odds), здесь — чтобы не ходить в БД зря.
    if (payoutMode === 'odds' && (!odds || odds.length !== options.length)) {
      return reply.code(400).send({ error: 'bad_odds' });
    }
    const { data, error } = await supabase.rpc('admin_create_event', {
      p_title: title,
      p_description: description ?? null,
      p_deadline: deadline,
      p_options: options,
      p_mode: payoutMode,
      p_odds: payoutMode === 'odds' ? odds : null,
    });
    if (error) {
      const code = EVENT_ERRORS.find((c) => error.message?.includes(c));
      if (code) return reply.code(400).send({ error: code });
      req.log.error(error, 'admin_create_event failed');
      return reply.code(500).send({ error: 'db_error' });
    }
    return { id: data };
  },
);

// Закрытие события: выплаты или возврат считаются внутри SQL-функции одной транзакцией.
// Повторный вызов безопасен: changed = false, ничего не меняется.
const RESOLVE_ERRORS = ['bad_option', 'bad_odds', 'event_not_found'];
async function resolveEvent(req, reply, optionId) {
  const { data, error } = await supabase.rpc('admin_resolve_event', {
    p_event: req.params.id,
    p_option: optionId,
  });
  if (error || !data?.length) {
    const code = RESOLVE_ERRORS.find((c) => error?.message?.includes(c));
    if (code) return reply.code(code === 'event_not_found' ? 404 : 400).send({ error: code });
    req.log.error(error, 'admin_resolve_event failed');
    return reply.code(500).send({ error: 'db_error' });
  }
  const r = data[0];
  req.log.info({ event: req.params.id, optionId, admin: req.user.tg, changed: r.res_changed }, 'event resolved');
  return {
    changed: r.res_changed,
    status: r.res_status,
    refunded: r.res_refunded,
    totalPool: r.res_total,
    paidOut: r.res_paid,
  };
}
const idParams = { type: 'object', properties: { id: { type: 'integer', minimum: 1 } } };

app.post(
  '/admin/events/:id/resolve',
  {
    preHandler: adminOnly,
    schema: {
      params: idParams,
      body: {
        type: 'object',
        required: ['optionId'],
        properties: { optionId: { type: 'integer', minimum: 1 } },
      },
    },
  },
  (req, reply) => resolveEvent(req, reply, req.body.optionId),
);

app.post(
  '/admin/events/:id/cancel',
  { preHandler: adminOnly, schema: { params: idParams } },
  (req, reply) => resolveEvent(req, reply, null),
);

// Удалить можно только событие без ставок (защита целостности: FK без cascade).
app.delete(
  '/admin/events/:id',
  {
    preHandler: adminOnly,
    schema: { params: { type: 'object', properties: { id: { type: 'integer', minimum: 1 } } } },
  },
  async (req, reply) => {
    const { data, error } = await supabase.from('events').delete().eq('id', req.params.id).select('id');
    if (error) {
      if (error.code === '23503') return reply.code(409).send({ error: 'event_has_bets' });
      req.log.error(error, 'admin event delete failed');
      return reply.code(500).send({ error: 'db_error' });
    }
    if (!data?.length) return reply.code(404).send({ error: 'not_found' });
    return { ok: true };
  },
);

// ---------- Админка: монеты игрокам ----------
const GRANT_ERRORS = ['bad_amount', 'bad_reason', 'user_not_found', 'admin_not_found', 'insufficient_funds'];

// Поиск игрока по имени, нику или Telegram ID. Без запроса — последние зарегистрировавшиеся.
app.get(
  '/admin/users',
  {
    preHandler: adminOnly,
    schema: {
      querystring: {
        type: 'object',
        properties: {
          q: { type: 'string', maxLength: 64 },
          limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
        },
      },
    },
  },
  async (req, reply) => {
    // В фильтре PostgREST запятые и скобки — разделители, поэтому из запроса их вырезаем.
    const term = (req.query.q ?? '').trim().replace(/[%,()\\'"*]/g, '');
    let q = supabase
      .from('users')
      .select(USER_FIELDS)
      .order('id', { ascending: false })
      .limit(req.query.limit);
    if (term) {
      const filters = [`username.ilike.%${term}%`, `first_name.ilike.%${term}%`];
      if (/^\d+$/.test(term)) filters.push(`telegram_id.eq.${term}`);
      q = q.or(filters.join(','));
    }
    const { data, error } = await q;
    if (error) {
      req.log.error(error, 'admin users search failed');
      return reply.code(500).send({ error: 'db_error' });
    }
    return { users: data };
  },
);

// Начислить (amount > 0) или списать (amount < 0) монеты игроку.
// Всё внутри SQL-функции: баланс, запись в ledger и журнал начислений — одной транзакцией.
app.post(
  '/admin/users/:id/coins',
  {
    preHandler: adminOnly,
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: {
      params: idParams,
      body: {
        type: 'object',
        required: ['amount'],
        properties: {
          amount: { type: 'integer', minimum: -1000000000000, maximum: 1000000000000 },
          reason: { type: 'string', maxLength: 200 },
        },
      },
    },
  },
  async (req, reply) => {
    if (req.body.amount === 0) return reply.code(400).send({ error: 'bad_amount' });
    const { data, error } = await supabase.rpc('admin_grant_coins', {
      p_admin: req.user.uid,
      p_user: req.params.id,
      p_amount: req.body.amount,
      p_reason: req.body.reason ?? null,
    });
    if (error || !data?.length) {
      const code = GRANT_ERRORS.find((c) => error?.message?.includes(c));
      if (code) return reply.code(code === 'user_not_found' ? 404 : 400).send({ error: code });
      req.log.error(error, 'admin_grant_coins failed');
      return reply.code(500).send({ error: 'db_error' });
    }
    req.log.info(
      { admin: req.user.tg, user: req.params.id, amount: req.body.amount, grant: data[0].grant_id },
      'admin coins granted',
    );
    return { balance: data[0].new_balance, grantId: data[0].grant_id };
  },
);

// История ручных начислений: видно, кто и кому выдал монеты.
app.get('/admin/coins/history', { preHandler: adminOnly }, async (req, reply) => {
  const { data: grants, error } = await supabase
    .from('admin_grants')
    .select('id, admin_id, user_id, amount, reason, balance_after, created_at')
    .order('id', { ascending: false })
    .limit(30);
  if (error) {
    req.log.error(error, 'admin grants list failed');
    return reply.code(500).send({ error: 'db_error' });
  }
  if (!grants.length) return { grants: [] };

  // Два FK на users (admin_id и user_id): вложенный select PostgREST не разрешает, грузим отдельно.
  const ids = [...new Set(grants.flatMap((g) => [g.admin_id, g.user_id]))];
  const { data: users, error: uErr } = await supabase
    .from('users')
    .select('id, telegram_id, username, first_name')
    .in('id', ids);
  if (uErr) {
    req.log.error(uErr, 'admin grants users failed');
    return reply.code(500).send({ error: 'db_error' });
  }
  const byId = new Map(users.map((u) => [u.id, u]));
  return {
    grants: grants.map((g) => ({
      id: g.id,
      amount: Number(g.amount),
      reason: g.reason,
      balanceAfter: Number(g.balance_after),
      createdAt: g.created_at,
      admin: byId.get(g.admin_id) ?? null,
      user: byId.get(g.user_id) ?? null,
    })),
  };
});

// ---------- Админка: призы колеса, цены, локации, лиги, картинки ----------
function dbFail(req, reply, error, what) {
  // 23514 — нарушен CHECK в таблице (например, приз-монеты с нулевым значением), 23505 — повтор уникального поля
  if (error?.code === '23514' || error?.code === '23505') return reply.code(400).send({ error: 'bad_value' });
  if (error?.code === '23503') return reply.code(409).send({ error: 'in_use' });
  req.log.error(error, what);
  return reply.code(500).send({ error: 'db_error' });
}
const adminLimit = { rateLimit: { max: 60, timeWindow: '1 minute' } };
const imageUrlProp = { anyOf: [{ type: 'null' }, { type: 'string', maxLength: 500 }] };

async function loadSettings() {
  const { data, error } = await supabase.from('settings').select('key, value');
  return { settings: data ? settingsView(data) : null, error };
}

app.get('/admin/game', { preHandler: adminOnly }, async (req, reply) => {
  const [{ settings, error }, prizes, locations, leagues] = await Promise.all([
    loadSettings(),
    supabase.from('prizes').select('id, kind, value, weight, label, sort, active, image_url').order('sort').order('id'),
    supabase.from('location_types')
      .select('id, code, name, image_url, base_price, base_income, max_level, sort, active').order('sort').order('id'),
    supabase.from('leagues').select('id, name, min_peak, reward_1, reward_2, reward_3').order('min_peak'),
  ]);
  const failed = error || [prizes, locations, leagues].find((r) => r.error)?.error;
  if (failed) return dbFail(req, reply, failed, 'admin game failed');
  return { settings, prizes: prizes.data, locations: locations.data, leagues: leagues.data };
});

app.put('/admin/settings', { preHandler: adminOnly, config: adminLimit }, async (req, reply) => {
  const { settings, error } = await loadSettings();
  if (error) return dbFail(req, reply, error, 'settings load failed');
  const check = validateSettings(req.body, settings);
  if (check.error) return reply.code(400).send({ error: check.error, key: check.key });
  if (check.rows.length) {
    // null = «вернуть по умолчанию» (например, убрать свою монету): такую строку удаляем,
    // в колонку value (not null) пустое значение записать нельзя.
    const toSave = check.rows.filter((r) => r.value !== null);
    const toReset = check.rows.filter((r) => r.value === null).map((r) => r.key);
    const now = new Date().toISOString();
    if (toSave.length) {
      const { error: upErr } = await supabase.from('settings')
        .upsert(toSave.map((r) => ({ ...r, updated_at: now })), { onConflict: 'key' });
      if (upErr) return dbFail(req, reply, upErr, 'settings save failed');
    }
    if (toReset.length) {
      const { error: delErr } = await supabase.from('settings').delete().in('key', toReset);
      if (delErr) return dbFail(req, reply, delErr, 'settings reset failed');
    }
    req.log.info({ admin: req.user.tg, keys: check.rows.map((r) => r.key) }, 'settings changed');
  }
  return { settings: { ...settings, ...Object.fromEntries(check.rows.map((r) => [r.key, r.value])) } };
});

// Призы колеса. Удалять нельзя (на них ссылается история спинов) — только выключать.
const prizeProps = {
  kind: { type: 'string', enum: ['coins', 'free_bet', 'steal'] },
  value: { type: 'integer', minimum: 0, maximum: 1000000000000 },
  weight: { type: 'integer', minimum: 1, maximum: 1000000 },
  label: { type: 'string', minLength: 1, maxLength: 40 },
  sort: { type: 'integer', minimum: -1000, maximum: 1000 },
  active: { type: 'boolean' },
  imageUrl: imageUrlProp,
};
const prizeRow = (b) => {
  const row = {};
  for (const k of ['kind', 'value', 'weight', 'label', 'sort', 'active']) if (b[k] !== undefined) row[k] = b[k];
  if (b.imageUrl !== undefined) row.image_url = b.imageUrl;
  if (row.label !== undefined) row.label = row.label.trim();
  return row;
};

app.post(
  '/admin/prizes',
  {
    preHandler: adminOnly,
    config: adminLimit,
    schema: { body: { type: 'object', required: ['kind', 'value', 'weight', 'label'], properties: prizeProps } },
  },
  async (req, reply) => {
    if (!isImageUrl(req.body.imageUrl ?? null)) return reply.code(400).send({ error: 'bad_image' });
    const { data, error } = await supabase.from('prizes').insert(prizeRow(req.body)).select('id').single();
    if (error) return dbFail(req, reply, error, 'prize insert failed');
    return { id: data.id };
  },
);

app.patch(
  '/admin/prizes/:id',
  {
    preHandler: adminOnly,
    config: adminLimit,
    schema: { params: idParams, body: { type: 'object', minProperties: 1, properties: prizeProps } },
  },
  async (req, reply) => {
    if (req.body.imageUrl !== undefined && !isImageUrl(req.body.imageUrl)) {
      return reply.code(400).send({ error: 'bad_image' });
    }
    const { data, error } = await supabase.from('prizes').update(prizeRow(req.body)).eq('id', req.params.id).select('id');
    if (error) return dbFail(req, reply, error, 'prize update failed');
    if (!data.length) return reply.code(404).send({ error: 'not_found' });
    return { ok: true };
  },
);

// Локации: название, цены, доход, картинка. Выключенную новые игроки купить не смогут.
const locationProps = {
  name: { type: 'string', minLength: 1, maxLength: 40 },
  basePrice: { type: 'integer', minimum: 1, maximum: 1000000000000 },
  baseIncome: { type: 'integer', minimum: 1, maximum: 1000000000000 },
  maxLevel: { type: 'integer', minimum: 1, maximum: 1000 },
  sort: { type: 'integer', minimum: -1000, maximum: 1000 },
  active: { type: 'boolean' },
  imageUrl: imageUrlProp,
};
const LOCATION_COLUMNS = {
  name: 'name', basePrice: 'base_price', baseIncome: 'base_income', maxLevel: 'max_level',
  sort: 'sort', active: 'active', imageUrl: 'image_url',
};
const locationRow = (b) => {
  const row = {};
  for (const [k, col] of Object.entries(LOCATION_COLUMNS)) {
    if (b[k] !== undefined) row[col] = k === 'name' ? b[k].trim() : b[k];
  }
  return row;
};

app.post(
  '/admin/locations',
  {
    preHandler: adminOnly,
    config: adminLimit,
    schema: { body: { type: 'object', required: ['name', 'basePrice', 'baseIncome'], properties: locationProps } },
  },
  async (req, reply) => {
    if (!isImageUrl(req.body.imageUrl ?? null)) return reply.code(400).send({ error: 'bad_image' });
    const row = { ...locationRow(req.body), code: `loc_${Date.now().toString(36)}` };
    const { data, error } = await supabase.from('location_types').insert(row).select('id').single();
    if (error) return dbFail(req, reply, error, 'location insert failed');
    return { id: data.id };
  },
);

app.patch(
  '/admin/locations/:id',
  {
    preHandler: adminOnly,
    config: adminLimit,
    schema: { params: idParams, body: { type: 'object', minProperties: 1, properties: locationProps } },
  },
  async (req, reply) => {
    if (req.body.imageUrl !== undefined && !isImageUrl(req.body.imageUrl)) {
      return reply.code(400).send({ error: 'bad_image' });
    }
    const { data, error } = await supabase.from('location_types').update(locationRow(req.body))
      .eq('id', req.params.id).select('id');
    if (error) return dbFail(req, reply, error, 'location update failed');
    if (!data.length) return reply.code(404).send({ error: 'not_found' });
    return { ok: true };
  },
);

// Лиги: порог (максимальный баланс за всё время) и недельные награды за 1–3 место.
const leagueProps = {
  name: { type: 'string', minLength: 1, maxLength: 40 },
  minPeak: { type: 'integer', minimum: 0, maximum: 1000000000000000 },
  rewards: { type: 'array', minItems: 3, maxItems: 3, items: { type: 'integer', minimum: 0, maximum: 1000000000000 } },
};
const leagueRow = (b) => ({
  ...(b.name !== undefined ? { name: b.name.trim() } : {}),
  ...(b.minPeak !== undefined ? { min_peak: b.minPeak } : {}),
  ...(b.rewards ? { reward_1: b.rewards[0], reward_2: b.rewards[1], reward_3: b.rewards[2] } : {}),
});

app.post(
  '/admin/leagues',
  {
    preHandler: adminOnly,
    config: adminLimit,
    schema: { body: { type: 'object', required: ['name', 'minPeak', 'rewards'], properties: leagueProps } },
  },
  async (req, reply) => {
    const { data, error } = await supabase.from('leagues').insert(leagueRow(req.body)).select('id').single();
    if (error) return dbFail(req, reply, error, 'league insert failed');
    return { id: data.id };
  },
);

app.patch(
  '/admin/leagues/:id',
  {
    preHandler: adminOnly,
    config: adminLimit,
    schema: { params: idParams, body: { type: 'object', minProperties: 1, properties: leagueProps } },
  },
  async (req, reply) => {
    const { data, error } = await supabase.from('leagues').update(leagueRow(req.body)).eq('id', req.params.id).select('id');
    if (error) return dbFail(req, reply, error, 'league update failed');
    if (!data.length) return reply.code(404).send({ error: 'not_found' });
    return { ok: true };
  },
);

// Удалить можно только лигу, по которой ещё не было выплат.
app.delete('/admin/leagues/:id', { preHandler: adminOnly, schema: { params: idParams } }, async (req, reply) => {
  const { data, error } = await supabase.from('leagues').delete().eq('id', req.params.id).select('id');
  if (error) return dbFail(req, reply, error, 'league delete failed');
  if (!data.length) return reply.code(404).send({ error: 'not_found' });
  return { ok: true };
});

// Загрузка картинки (base64 в JSON). SVG не принимаем: он может содержать скрипты.
const IMAGE_MAX_BYTES = 700 * 1024;
app.post(
  '/admin/images',
  {
    preHandler: adminOnly,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    bodyLimit: 1024 * 1024,
    schema: {
      body: {
        type: 'object',
        required: ['mime', 'data'],
        properties: {
          mime: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] },
          data: { type: 'string', minLength: 8, maxLength: 1000000 },
        },
      },
    },
  },
  async (req, reply) => {
    const { mime, data } = req.body;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return reply.code(400).send({ error: 'bad_image' });
    if (Buffer.byteLength(data, 'base64') > IMAGE_MAX_BYTES) return reply.code(400).send({ error: 'image_too_big' });
    const { data: row, error } = await supabase.from('images').insert({ mime, data }).select('id').single();
    if (error) return dbFail(req, reply, error, 'image insert failed');
    return { url: `/img/${row.id}` };
  },
);

// Картинки отдаются без JWT: их грузит тег <img>, который не умеет слать заголовок авторизации.
// Картинка по id не меняется, поэтому кэшируется навсегда.
app.get(
  '/img/:id',
  { config: { rateLimit: { max: 600, timeWindow: '1 minute' } }, schema: { params: idParams } },
  async (req, reply) => {
    const { data, error } = await supabase.from('images').select('mime, data').eq('id', req.params.id).maybeSingle();
    if (error) return dbFail(req, reply, error, 'image load failed');
    if (!data) return reply.code(404).send({ error: 'not_found' });
    return reply
      .header('Cache-Control', 'public, max-age=31536000, immutable')
      .header('X-Content-Type-Options', 'nosniff')
      .type(data.mime)
      .send(Buffer.from(data.data, 'base64'));
  },
);

// ---------- Рефералы: ссылка, награда за друга, список приглашённых ----------
app.get('/referrals', { preHandler: app.authenticate, config: gameLimit }, async (req, reply) => {
  const [stateRes, listRes, welcomeRes] = await Promise.all([
    supabase.rpc('referral_state', { p_user: req.user.uid }),
    supabase
      .from('referrals')
      .select('referred_id, bonus, rewarded_at')
      .eq('referrer_id', req.user.uid)
      .not('referred_id', 'is', null)
      .order('rewarded_at', { ascending: false })
      .limit(50),
    supabase.from('settings').select('value').eq('key', 'referral_welcome_bonus').maybeSingle(),
  ]);
  if (stateRes.error || !stateRes.data?.length || listRes.error) {
    return dbFail(req, reply, stateRes.error || listRes.error, 'referrals failed');
  }
  const ids = listRes.data.map((r) => r.referred_id);
  const { data: users, error } = ids.length
    ? await supabase.from('users').select(PUBLIC_USER_FIELDS).in('id', ids)
    : { data: [] };
  if (error) return dbFail(req, reply, error, 'referral users failed');
  const byId = new Map(users.map((u) => [u.id, u]));

  let link = null;
  try {
    link = `https://t.me/${await getBotUsername()}?start=ref_${req.user.uid}`;
  } catch (err) {
    req.log.error({ err: err.message }, 'getMe failed'); // без ссылки экран всё равно покажет статистику
  }
  const s = stateRes.data[0];
  return {
    link,
    bonus: Number(s.bonus),
    welcome: Math.max(Number(welcomeRes.data?.value ?? SETTINGS.referral_welcome_bonus.def), 0),
    invited: s.invited,
    earned: Number(s.earned),
    friends: listRes.data.map((r) => ({ user: byId.get(r.referred_id) ?? null, bonus: Number(r.bonus), at: r.rewarded_at })),
  };
});

// ---------- Экология: заявки с фото/видео, проверка, награда ----------
const ECO_ERRORS = ['bad_description', 'bad_media', 'eco_pending_limit', 'eco_daily_limit', 'bad_amount', 'report_not_found'];
function ecoFail(req, reply, error, what) {
  const code = ECO_ERRORS.find((c) => error?.message?.includes(c));
  if (code) return reply.code(code === 'report_not_found' ? 404 : 400).send({ error: code });
  req.log.error(error, what);
  return reply.code(500).send({ error: 'db_error' });
}
const ecoLimit = { rateLimit: { max: 30, timeWindow: '1 minute' } };

// Файлы в закрытом бакете: клиенту отдаём временные ссылки (на 2 часа).
async function ecoSignedUrls(rows) {
  const paths = [...new Set(rows.flatMap((r) => (r.media ?? []).map((f) => f.path)))];
  if (!paths.length) return new Map();
  const { data, error } = await supabase.storage.from(ECO_BUCKET).createSignedUrls(paths, 2 * 3600);
  if (error) throw error;
  return new Map(data.filter((x) => x.signedUrl).map((x) => [x.path, x.signedUrl]));
}

// Бакет создаёт 019_eco.sql; если его там не создали — создаём при первой загрузке.
async function ecoUpload(path, body, mime) {
  const put = () => supabase.storage.from(ECO_BUCKET).upload(path, body, { contentType: mime, upsert: false });
  let { error } = await put();
  if (error && /bucket not found/i.test(error.message)) {
    await supabase.storage.createBucket(ECO_BUCKET, {
      public: false, fileSizeLimit: ECO_MAX_BYTES, allowedMimeTypes: Object.keys(ECO_MIME),
    });
    ({ error } = await put());
  }
  return error;
}

// Файл приходит «как есть» (тело запроса = байты файла, тип в Content-Type), без base64.
app.addContentTypeParser(Object.keys(ECO_MIME), { parseAs: 'buffer', bodyLimit: ECO_MAX_BYTES }, (req, body, done) =>
  done(null, body),
);

app.post(
  '/eco/upload',
  { preHandler: app.authenticate, config: { rateLimit: { max: 20, timeWindow: '1 minute' } }, bodyLimit: ECO_MAX_BYTES },
  async (req, reply) => {
    const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const path = ecoFilePath(req.user.uid, mime);
    if (!path || !Buffer.isBuffer(req.body) || !req.body.length) return reply.code(400).send({ error: 'bad_file' });
    const error = await ecoUpload(path, req.body, mime);
    if (error) {
      req.log.error(error, 'eco upload failed');
      return reply.code(500).send({ error: 'upload_failed' });
    }
    return { path, mime };
  },
);

app.post(
  '/eco/reports',
  {
    preHandler: app.authenticate,
    config: ecoLimit,
    schema: {
      body: {
        type: 'object',
        required: ['description', 'media'],
        properties: {
          description: { type: 'string', minLength: 3, maxLength: 500 },
          media: { type: 'array', minItems: 1, maxItems: 5, items: { type: 'object' } },
        },
      },
    },
  },
  async (req, reply) => {
    // Прикрепить можно только свои файлы, загруженные через /eco/upload.
    const media = cleanEcoMedia(req.user.uid, req.body.media);
    if (!media) return reply.code(400).send({ error: 'bad_media' });
    const { data, error } = await supabase.rpc('eco_submit', {
      p_user: req.user.uid, p_description: req.body.description, p_media: media,
    });
    if (error) return ecoFail(req, reply, error, 'eco_submit failed');
    return { id: data };
  },
);

// Экран игрока: награда, кто проверяет, мои заявки.
app.get('/eco', { preHandler: app.authenticate, config: ecoLimit }, async (req, reply) => {
  const [rowsRes, settingRes] = await Promise.all([
    supabase.from('eco_reports').select('*').eq('user_id', req.user.uid).order('id', { ascending: false }).limit(20),
    supabase.from('settings').select('value').eq('key', 'eco_reward').maybeSingle(),
  ]);
  if (rowsRes.error || settingRes.error) return ecoFail(req, reply, rowsRes.error || settingRes.error, 'eco state failed');
  let urls;
  try {
    urls = await ecoSignedUrls(rowsRes.data);
  } catch (err) {
    req.log.error(err, 'eco signed urls failed');
    urls = new Map(); // без превью список всё равно показываем
  }
  return {
    reward: Number(settingRes.data?.value ?? SETTINGS.eco_reward.def),
    reviewer: config.ecoReviewerName,
    reports: rowsRes.data.map((r) => ecoReportView(r, urls)),
  };
});

// Проверка: заявки по статусу (по умолчанию — ждущие, старые первыми).
app.get(
  '/eco/review',
  {
    preHandler: [app.authenticate, app.requireEcoReviewer],
    config: ecoLimit,
    schema: {
      querystring: {
        type: 'object',
        properties: { status: { type: 'string', enum: ['pending', 'approved', 'rejected'], default: 'pending' } },
      },
    },
  },
  async (req, reply) => {
    const pending = req.query.status === 'pending';
    const [rowsRes, countRes] = await Promise.all([
      supabase.from('eco_reports').select('*').eq('status', req.query.status)
        .order(pending ? 'id' : 'reviewed_at', { ascending: pending }).limit(30),
      supabase.from('eco_reports').select('id', { count: 'exact', head: true }).eq('status', 'pending'),
    ]);
    if (rowsRes.error || countRes.error) return ecoFail(req, reply, rowsRes.error || countRes.error, 'eco review list failed');
    const ids = [...new Set(rowsRes.data.map((r) => r.user_id))];
    const { data: users, error } = ids.length
      ? await supabase.from('users').select(PUBLIC_USER_FIELDS).in('id', ids)
      : { data: [] };
    if (error) return ecoFail(req, reply, error, 'eco review users failed');
    const byId = new Map(users.map((u) => [u.id, u]));
    let urls;
    try {
      urls = await ecoSignedUrls(rowsRes.data);
    } catch (err) {
      return ecoFail(req, reply, err, 'eco signed urls failed'); // без файлов проверять нечего
    }
    const { data: rewardRow } = await supabase.from('settings').select('value').eq('key', 'eco_reward').maybeSingle();
    return {
      pendingCount: countRes.count ?? 0,
      defaultReward: Number(rewardRow?.value ?? SETTINGS.eco_reward.def),
      reviewer: config.ecoReviewerName,
      reports: rowsRes.data.map((r) => ecoReportView(r, urls, byId.get(r.user_id) ?? null)),
    };
  },
);

app.post(
  '/eco/review/:id',
  {
    preHandler: [app.authenticate, app.requireEcoReviewer],
    config: ecoLimit,
    schema: {
      params: idParams,
      body: {
        type: 'object',
        required: ['approve'],
        properties: {
          approve: { type: 'boolean' },
          reward: { type: 'integer', minimum: 0, maximum: 1000000000000 },
          comment: { type: 'string', maxLength: 300 },
        },
      },
    },
  },
  async (req, reply) => {
    const { data, error } = await supabase.rpc('eco_review', {
      p_report: req.params.id,
      p_approve: req.body.approve,
      p_reward: req.body.reward ?? null,
      p_comment: req.body.comment ?? null,
      p_reviewer_tg: req.user.tg,
      p_reviewer_name: config.ecoReviewerName,
    });
    if (error || !data?.length) return ecoFail(req, reply, error, 'eco_review failed');
    req.log.info({ reviewer: req.user.tg, report: req.params.id, ...data[0] }, 'eco report reviewed');
    return { changed: data[0].changed, reward: Number(data[0].reward) };
  },
);

// Оформление для всех игроков: свой логотип и монета (если админ загрузил).
const COMBO_KEYS = ['tap_combo_tps1', 'tap_combo_bonus1', 'tap_combo_tps2', 'tap_combo_bonus2'];
app.get('/config', { preHandler: app.authenticate }, async (req, reply) => {
  const { data, error } = await supabase.from('settings').select('key, value')
    .in('key', ['logo_url', 'coin_url', 'nav_icons', ...COMBO_KEYS]);
  if (error) return dbFail(req, reply, error, 'config failed');
  const byKey = new Map(data.map((r) => [r.key, r.value]));
  const num = (k) => Number(byKey.get(k) ?? SETTINGS[k].def);
  return {
    logoUrl: byKey.get('logo_url') ?? null,
    coinUrl: byKey.get('coin_url') ?? null,
    navIcons: byKey.get('nav_icons') ?? {},
    // Пороги комбо — только для подсказки «+N» на экране; монеты считает сервер.
    combo: [
      { tps: num('tap_combo_tps1'), bonus: num('tap_combo_bonus1') },
      { tps: num('tap_combo_tps2'), bonus: num('tap_combo_bonus2') },
    ],
  };
});

// ---------- Mini App: раздача собранного фронтенда ----------
// В Docker фронт собирается в /usr/src/app/frontend/dist (вне /app, чтобы bind mount Bothost его не затёр).
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(process.env.FRONTEND_DIST || path.join(__dirname, '../../frontend/dist'));
const MIME = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

if (fs.existsSync(path.join(distDir, 'index.html'))) {
  app.get('/', (req, reply) =>
    reply
      .header('Cache-Control', 'no-cache')
      .type(MIME['.html'])
      .send(fs.createReadStream(path.join(distDir, 'index.html'))),
  );

  app.get('/assets/*', async (req, reply) => {
    const assetsDir = path.join(distDir, 'assets');
    const file = path.resolve(assetsDir, req.params['*']);
    if (!file.startsWith(assetsDir + path.sep)) return reply.code(404).send({ error: 'not_found' });
    try {
      const stat = await fs.promises.stat(file);
      if (!stat.isFile()) return reply.code(404).send({ error: 'not_found' });
      return reply
        .header('Cache-Control', 'public, max-age=31536000, immutable')
        .type(MIME[path.extname(file).toLowerCase()] || 'application/octet-stream')
        .send(fs.createReadStream(file));
    } catch {
      return reply.code(404).send({ error: 'not_found' });
    }
  });

  app.log.info(`Mini App: ${distDir}`);
} else {
  app.log.warn(`Mini App не собрана: нет ${path.join(distDir, 'index.html')}`);
}

try {
  await app.listen({ port: config.port, host: '0.0.0.0' });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}

// Автособытия: раз в 5 минут подводим итоги и выставляем новые (настройки — в админке, «Автособытия»).
if (config.features.bets && !config.autoEvents.off) {
  createAutoEvents({ supabase, log: app.log, ...config.autoEvents }).start();
  startSettleWatch({ supabase, log: app.log }); // прогнозы с друзьями без итога — возврат ставок
}

// Сменили BOT_TOKEN (другой бот) — у нового бота нет вебхука и кнопки «Играть».
// Поэтому при запуске сверяем вебхук и, если он не наш, настраиваем бота сами (как npm run bot:prod).
if (config.webhookSecret && isHttpsUrl(config.webAppUrl)) {
  const apiBaseUrl = (process.env.PUBLIC_API_URL || config.webAppUrl).replace(/\/+$/, '');
  const tg = createTelegramApi(config.botToken, { base: config.telegramApiBase });
  try {
    const [info, me] = await Promise.all([tg.call('getWebhookInfo'), tg.call('getMe')]);
    if (info.url !== `${apiBaseUrl}/telegram/webhook`) {
      const done = await setupBot(tg, { webAppUrl: config.webAppUrl, apiBaseUrl, webhookSecret: config.webhookSecret });
      app.log.info({ bot: me.username, done }, 'бот настроен автоматически');
    } else {
      // Тексты бота поменялись в коде (например, вернули ставки) — обновляем описание без смены вебхука.
      const { description } = await tg.call('getMyDescription');
      if (description !== BOT_DESCRIPTION) {
        await tg.call('setMyDescription', { description: BOT_DESCRIPTION });
        await tg.call('setMyShortDescription', { short_description: BOT_SHORT_DESCRIPTION });
        app.log.info({ bot: me.username }, 'описание бота обновлено');
      }
      app.log.info({ bot: me.username }, 'вебхук бота уже настроен');
    }
  } catch (err) {
    app.log.error({ err: err.message }, 'автонастройка бота не удалась (проверь BOT_TOKEN)');
  }
}
