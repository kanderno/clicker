// Прогнозы с друзьями: игрок сам создаёт прогноз, приглашает друзей, подводит итог; участники оценивают честность.
// Деньги и права — в SQL-функциях user_* / vote_event (backend/sql/025_friend_bets.sql).
import { cleanTerm, userView } from './clans.js';
import { truthView } from './events.js';

export const FRIEND_BET_ROUTES = [
  '/friend-bets', '/friend-bets/search', '/friend-bets/:id/invite', '/friend-bets/:id/resolve', '/events/:id/vote',
];

const ERRORS = [
  'too_many_events', 'bad_deadline', 'bad_title', 'bad_options', 'not_creator', 'event_closed', 'bad_target',
  'user_not_found', 'too_many_invites', 'event_not_finished', 'bad_option', 'event_not_found', 'cannot_vote',
  'already_voted',
];
const SETTLE_CHECK_MS = 10 * 60_000;

export function registerFriendBetRoutes(app, { supabase, playerEvents }) {
  const fail = (req, reply, error, what) => {
    req.log.error(error, what);
    return reply.code(500).send({ error: 'db_error' });
  };

  async function rpc(req, reply, name, args) {
    const { data, error } = await supabase.rpc(name, args);
    if (error) {
      const code = ERRORS.find((c) => error.message?.includes(c));
      if (code) reply.code(code === 'not_creator' ? 403 : 400).send({ error: code });
      else fail(req, reply, error, `${name} failed`);
      return { failed: true };
    }
    return { data };
  }

  const idParams = { type: 'object', properties: { id: { type: 'integer', minimum: 1 } } };
  const actionLimit = { rateLimit: { max: 30, timeWindow: '1 minute' } };

  // Мои прогнозы с друзьями: созданные мной и те, куда меня пригласили.
  app.get('/friend-bets', { preHandler: app.authenticate }, async (req, reply) => {
    const uid = req.user.uid;
    const [created, invited, me] = await Promise.all([
      supabase.from('events').select('id').eq('creator_id', uid).is('community_id', null)
        .order('id', { ascending: false }).limit(100),
      supabase.from('event_invites').select('event_id').eq('user_id', uid)
        .order('event_id', { ascending: false }).limit(100),
      supabase.from('users').select('balance, truth_settled, truth_fair, truth_unfair').eq('id', uid).single(),
    ]);
    const error = created.error || invited.error || me.error;
    if (error) return fail(req, reply, error, 'friend bets ids failed');

    const ids = [...new Set([...created.data.map((e) => e.id), ...invited.data.map((i) => i.event_id)])];
    let events = [];
    if (ids.length) {
      const r = await playerEvents(uid, { ids });
      if (r.error) return fail(req, reply, r.error, 'friend bets failed');
      events = r.events;
    }
    return { events, balance: me.data.balance, myTruth: truthView(me.data) };
  });

  app.post(
    '/friend-bets',
    {
      preHandler: app.authenticate,
      config: actionLimit,
      schema: {
        body: {
          type: 'object',
          required: ['title', 'deadline', 'options'],
          properties: {
            title: { type: 'string', minLength: 3, maxLength: 200 },
            description: { type: 'string', maxLength: 1000 },
            deadline: { type: 'string', format: 'date-time' },
            options: { type: 'array', minItems: 2, maxItems: 10, items: { type: 'string', minLength: 1, maxLength: 100 } },
          },
        },
      },
    },
    async (req, reply) => {
      const { title, description, deadline, options } = req.body;
      const r = await rpc(req, reply, 'user_create_event', {
        p_user: req.user.uid, p_title: title, p_description: description ?? null, p_deadline: deadline, p_options: options,
      });
      if (r.failed) return reply;
      return { id: r.data };
    },
  );

  // Поиск друга, чтобы пригласить. Минимум 2 символа: всех игроков списком не выдаём.
  app.get(
    '/friend-bets/search',
    {
      preHandler: app.authenticate,
      config: actionLimit,
      schema: { querystring: { type: 'object', required: ['q'], properties: { q: { type: 'string', maxLength: 64 } } } },
    },
    async (req, reply) => {
      const term = cleanTerm(req.query.q);
      if (term.length < 2) return { users: [] };
      const { data, error } = await supabase.from('users').select('id, username, first_name, photo_url')
        .or(`username.ilike.%${term}%,first_name.ilike.%${term}%`)
        .neq('id', req.user.uid).order('id', { ascending: true }).limit(20);
      if (error) return fail(req, reply, error, 'friend search failed');
      return { users: data.map(userView) };
    },
  );

  app.post(
    '/friend-bets/:id/invite',
    {
      preHandler: app.authenticate,
      config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
      schema: {
        params: idParams,
        body: { type: 'object', required: ['userId'], properties: { userId: { type: 'integer', minimum: 1 } } },
      },
    },
    async (req, reply) => {
      const r = await rpc(req, reply, 'user_invite_event', {
        p_user: req.user.uid, p_event: req.params.id, p_target: req.body.userId,
      });
      if (r.failed) return reply;
      return { status: r.data };
    },
  );

  // optionId = null — отменить прогноз и вернуть ставки.
  app.post(
    '/friend-bets/:id/resolve',
    {
      preHandler: app.authenticate,
      config: actionLimit,
      schema: {
        params: idParams,
        body: {
          type: 'object',
          required: ['optionId'],
          properties: { optionId: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] } },
        },
      },
    },
    async (req, reply) => {
      const r = await rpc(req, reply, 'user_resolve_event', {
        p_user: req.user.uid, p_event: req.params.id, p_option: req.body.optionId,
      });
      if (r.failed) return reply;
      const row = r.data?.[0];
      return { changed: row?.res_changed ?? false, status: row?.res_status ?? null, refunded: row?.res_refunded ?? null };
    },
  );

  // Голос «честно / нечестно» за итог прогноза игрока (с друзьями или в клане).
  app.post(
    '/events/:id/vote',
    {
      preHandler: app.authenticate,
      config: actionLimit,
      schema: {
        params: idParams,
        body: { type: 'object', required: ['fair'], properties: { fair: { type: 'boolean' } } },
      },
    },
    async (req, reply) => {
      const r = await rpc(req, reply, 'vote_event', { p_user: req.user.uid, p_event: req.params.id, p_fair: req.body.fair });
      if (r.failed) return reply;
      return { ok: true };
    },
  );
}

// Прогнозы, по которым создатель не подвёл итог вовремя, отменяются с возвратом ставок.
export function startSettleWatch({ supabase, log }) {
  const run = async () => {
    const { data, error } = await supabase.rpc('expire_user_events');
    if (error) log.error({ err: error.message }, 'expire_user_events failed');
    else if (data) log.info({ count: data }, 'friend bets expired');
  };
  setTimeout(run, 20_000).unref?.();
  setInterval(run, SETTLE_CHECK_MS).unref?.();
}
