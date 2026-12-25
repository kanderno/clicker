// Кланы: список и создание, вступление по заявке или приглашению, чат и свои прогнозы внутри клана.
// Все изменения членства и денег — в SQL-функциях community_* (backend/sql/024_clans.sql).
// Игрок состоит максимум в одном клане, поэтому маршруты /clan/... работают с «моим» кланом.

export const CLAN_ROUTES = [
  '/clans', '/clans/:id/join', '/clans/:id/cancel',
  '/clan', '/clan/leave', '/clan/requests/:userId', '/clan/invite', '/clan/kick', '/clan/transfer', '/clan/search',
  '/clan/messages', '/clan/events', '/clan/events/:id/resolve',
];

const PUBLIC_USER_FIELDS = 'id, username, first_name, photo_url';
const CLAN_FIELDS = 'id, name, description, is_private, members_count, owner_id';
const MESSAGES_SHOWN = 50;

const CLAN_ERRORS = [
  'bad_name', 'bad_description', 'level_too_low', 'already_member', 'name_taken', 'insufficient_funds',
  'community_not_found', 'community_full', 'not_member', 'has_open_events', 'not_owner', 'request_not_found',
  'user_not_found', 'cannot_kick_self', 'cannot_transfer_self', 'bad_text', 'too_many_events', 'event_not_found', 'event_not_finished',
  'bad_title', 'bad_options', 'bad_deadline', 'bad_option',
];

export function clanView(c) {
  return {
    id: c.id,
    name: c.name,
    description: c.description,
    isPrivate: c.is_private,
    membersCount: c.members_count,
  };
}

export const userView = (u) =>
  u ? { id: u.id, username: u.username, firstName: u.first_name, photoUrl: u.photo_url } : null;

// Строка поиска для фильтра PostgREST: запятые, скобки и спецсимволы — разделители, вырезаем.
export const cleanTerm = (q) => (q ?? '').trim().replace(/^@/, '').replace(/[%,()\\'"*]/g, '').slice(0, 32);

export function registerClanRoutes(app, { supabase, playerEvents, loadNumSettings }) {
  const fail = (req, reply, error, what) => {
    req.log.error(error, what);
    return reply.code(500).send({ error: 'db_error' });
  };

  // Вызов SQL-функции: известные ошибки — 400 с кодом, остальное — 500.
  async function rpc(req, reply, name, args) {
    const { data, error } = await supabase.rpc(name, args);
    if (error) {
      const code = CLAN_ERRORS.find((c) => error.message?.includes(c));
      if (code) {
        reply.code(code === 'not_owner' ? 403 : 400).send({ error: code });
      } else {
        fail(req, reply, error, `${name} failed`);
      }
      return { failed: true };
    }
    return { data };
  }

  async function membership(uid) {
    const { data, error } = await supabase
      .from('community_members').select('community_id, role').eq('user_id', uid).maybeSingle();
    return { member: data, error };
  }

  async function usersById(ids) {
    if (!ids.length) return { users: new Map() };
    const { data, error } = await supabase.from('users').select(PUBLIC_USER_FIELDS).in('id', [...new Set(ids)]);
    return { users: new Map((data ?? []).map((u) => [u.id, userView(u)])), error };
  }

  // Маршрут только для участника клана: req.member = { community_id, role }.
  const memberOnly = [
    app.authenticate,
    async (req, reply) => {
      const { member, error } = await membership(req.user.uid);
      if (error) return fail(req, reply, error, 'membership failed');
      if (!member) return reply.code(403).send({ error: 'not_member' });
      req.member = member;
    },
  ];

  const idParams = { type: 'object', properties: { id: { type: 'integer', minimum: 1 } } };
  const userIdBody = {
    type: 'object', required: ['userId'], properties: { userId: { type: 'integer', minimum: 1 } },
  };
  const actionLimit = { rateLimit: { max: 30, timeWindow: '1 minute' } };

  // ---------- список кланов и моё состояние ----------
  app.get(
    '/clans',
    {
      preHandler: app.authenticate,
      schema: { querystring: { type: 'object', properties: { q: { type: 'string', maxLength: 64 } } } },
    },
    async (req, reply) => {
      const uid = req.user.uid;
      const term = cleanTerm(req.query.q);
      let list = supabase.from('communities').select(CLAN_FIELDS).eq('closed', false)
        .order('members_count', { ascending: false }).order('id', { ascending: true }).limit(30);
      if (term.length >= 2) list = list.ilike('name', `%${term}%`);

      const [clans, mine, reqs, me, settings] = await Promise.all([
        list,
        membership(uid),
        supabase.from('community_requests').select('community_id, kind').eq('user_id', uid),
        supabase.from('users').select('tap_level').eq('id', uid).single(),
        loadNumSettings(['community_min_level', 'community_price']),
      ]);
      const error = clans.error || mine.error || reqs.error || me.error || settings.error;
      if (error) return fail(req, reply, error, 'clans list failed');

      // Приглашения показываем с названием клана, даже если клана нет на первой странице списка.
      const inviteIds = reqs.data.filter((r) => r.kind === 'invite').map((r) => r.community_id);
      let invites = [];
      if (inviteIds.length) {
        const { data, error: invErr } = await supabase
          .from('communities').select(CLAN_FIELDS).in('id', inviteIds).eq('closed', false);
        if (invErr) return fail(req, reply, invErr, 'clan invites failed');
        invites = data.map(clanView);
      }

      return {
        myClanId: mine.member?.community_id ?? null,
        clans: clans.data.map(clanView),
        invites,
        requested: reqs.data.filter((r) => r.kind === 'request').map((r) => r.community_id),
        minLevel: settings.values.community_min_level,
        price: settings.values.community_price,
        myLevel: me.data.tap_level,
      };
    },
  );

  app.post(
    '/clans',
    {
      preHandler: app.authenticate,
      config: actionLimit,
      schema: {
        body: {
          type: 'object',
          required: ['name'],
          properties: {
            name: { type: 'string', minLength: 3, maxLength: 32 },
            description: { type: 'string', maxLength: 300 },
            isPrivate: { type: 'boolean' },
          },
        },
      },
    },
    async (req, reply) => {
      const { name, description, isPrivate = false } = req.body;
      const r = await rpc(req, reply, 'community_create', {
        p_user: req.user.uid, p_name: name, p_description: description ?? null, p_private: isPrivate,
      });
      if (r.failed) return reply;
      return { id: r.data };
    },
  );

  app.post(
    '/clans/:id/join',
    { preHandler: app.authenticate, config: actionLimit, schema: { params: idParams } },
    async (req, reply) => {
      const r = await rpc(req, reply, 'community_join', { p_user: req.user.uid, p_comm: req.params.id });
      if (r.failed) return reply;
      return { status: r.data };
    },
  );

  // Отказаться от приглашения или отозвать свою заявку.
  app.post(
    '/clans/:id/cancel',
    { preHandler: app.authenticate, config: actionLimit, schema: { params: idParams } },
    async (req, reply) => {
      const { error } = await supabase.from('community_requests').delete()
        .eq('community_id', req.params.id).eq('user_id', req.user.uid);
      if (error) return fail(req, reply, error, 'clan cancel failed');
      return { ok: true };
    },
  );

  // ---------- мой клан ----------
  app.get('/clan', { preHandler: app.authenticate }, async (req, reply) => {
    const { member, error } = await membership(req.user.uid);
    if (error) return fail(req, reply, error, 'membership failed');
    if (!member) return { clan: null };
    const isOwner = member.role === 'owner';

    const [clan, members, reqs] = await Promise.all([
      supabase.from('communities').select(CLAN_FIELDS).eq('id', member.community_id).single(),
      supabase.from('community_members').select('user_id, role, joined_at')
        .eq('community_id', member.community_id).order('joined_at', { ascending: true }),
      isOwner
        ? supabase.from('community_requests').select('user_id, kind, created_at')
          .eq('community_id', member.community_id).order('created_at', { ascending: true })
        : Promise.resolve({ data: [] }),
    ]);
    const err = clan.error || members.error || reqs.error;
    if (err) return fail(req, reply, err, 'clan failed');

    const { users, error: uErr } = await usersById([
      ...members.data.map((m) => m.user_id), ...reqs.data.map((r) => r.user_id),
    ]);
    if (uErr) return fail(req, reply, uErr, 'clan users failed');

    const byRole = (a, b) => (a.role === 'owner' ? -1 : b.role === 'owner' ? 1 : 0);
    return {
      clan: clanView(clan.data),
      role: member.role,
      members: [...members.data].sort(byRole).map((m) => ({
        user: users.get(m.user_id), role: m.role, joinedAt: m.joined_at, isMe: m.user_id === req.user.uid,
      })),
      requests: reqs.data.filter((r) => r.kind === 'request').map((r) => users.get(r.user_id)).filter(Boolean),
      invited: reqs.data.filter((r) => r.kind === 'invite').map((r) => users.get(r.user_id)).filter(Boolean),
    };
  });

  app.post('/clan/leave', { preHandler: app.authenticate, config: actionLimit }, async (req, reply) => {
    const r = await rpc(req, reply, 'community_leave', { p_user: req.user.uid });
    if (r.failed) return reply;
    return { ok: true };
  });

  app.post(
    '/clan/requests/:userId',
    {
      preHandler: app.authenticate,
      config: actionLimit,
      schema: {
        params: { type: 'object', properties: { userId: { type: 'integer', minimum: 1 } } },
        body: { type: 'object', required: ['accept'], properties: { accept: { type: 'boolean' } } },
      },
    },
    async (req, reply) => {
      const r = await rpc(req, reply, 'community_decide', {
        p_owner: req.user.uid, p_target: req.params.userId, p_accept: req.body.accept,
      });
      if (r.failed) return reply;
      return { ok: true };
    },
  );

  app.post(
    '/clan/invite',
    { preHandler: app.authenticate, config: actionLimit, schema: { body: userIdBody } },
    async (req, reply) => {
      const r = await rpc(req, reply, 'community_invite', { p_owner: req.user.uid, p_target: req.body.userId });
      if (r.failed) return reply;
      return { status: r.data };
    },
  );

  app.post(
    '/clan/kick',
    { preHandler: app.authenticate, config: actionLimit, schema: { body: userIdBody } },
    async (req, reply) => {
      const r = await rpc(req, reply, 'community_kick', { p_owner: req.user.uid, p_target: req.body.userId });
      if (r.failed) return reply;
      return { ok: true };
    },
  );

  // Передать главенство другому участнику: сам остаёшься в клане обычным участником.
  app.post(
    '/clan/transfer',
    { preHandler: app.authenticate, config: actionLimit, schema: { body: userIdBody } },
    async (req, reply) => {
      const r = await rpc(req, reply, 'community_transfer', { p_owner: req.user.uid, p_target: req.body.userId });
      if (r.failed) return reply;
      return { ok: true };
    },
  );

  // Поиск игрока, чтобы пригласить. Минимум 2 символа: всех игроков списком не выдаём.
  app.get(
    '/clan/search',
    {
      preHandler: memberOnly,
      config: actionLimit,
      schema: { querystring: { type: 'object', required: ['q'], properties: { q: { type: 'string', maxLength: 64 } } } },
    },
    async (req, reply) => {
      const term = cleanTerm(req.query.q);
      if (term.length < 2) return { users: [] };
      const { data, error } = await supabase.from('users').select(PUBLIC_USER_FIELDS)
        .or(`username.ilike.%${term}%,first_name.ilike.%${term}%`)
        .neq('id', req.user.uid).order('id', { ascending: true }).limit(20);
      if (error) return fail(req, reply, error, 'clan search failed');
      return { users: data.map(userView) };
    },
  );

  // ---------- чат ----------
  app.get(
    '/clan/messages',
    {
      preHandler: memberOnly,
      schema: { querystring: { type: 'object', properties: { after: { type: 'integer', minimum: 0 } } } },
    },
    async (req, reply) => {
      let q = supabase.from('community_messages').select('id, user_id, text, created_at')
        .eq('community_id', req.member.community_id).order('id', { ascending: false }).limit(MESSAGES_SHOWN);
      if (req.query.after) q = q.gt('id', req.query.after);
      const { data, error } = await q;
      if (error) return fail(req, reply, error, 'clan messages failed');
      const { users, error: uErr } = await usersById(data.map((m) => m.user_id));
      if (uErr) return fail(req, reply, uErr, 'clan message users failed');
      return {
        messages: data.reverse().map((m) => ({
          id: m.id, text: m.text, createdAt: m.created_at, user: users.get(m.user_id), isMe: m.user_id === req.user.uid,
        })),
      };
    },
  );

  app.post(
    '/clan/messages',
    {
      preHandler: app.authenticate,
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: {
        body: { type: 'object', required: ['text'], properties: { text: { type: 'string', minLength: 1, maxLength: 500 } } },
      },
    },
    async (req, reply) => {
      const r = await rpc(req, reply, 'community_post', { p_user: req.user.uid, p_text: req.body.text });
      if (r.failed) return reply;
      return { id: r.data };
    },
  );

  // ---------- прогнозы клана ----------
  app.get('/clan/events', { preHandler: memberOnly }, async (req, reply) => {
    const [{ events, error }, me] = await Promise.all([
      playerEvents(req.user.uid, { community: req.member.community_id }),
      supabase.from('users').select('balance').eq('id', req.user.uid).single(),
    ]);
    if (error || me.error) return fail(req, reply, error || me.error, 'clan events failed');
    return { events, balance: me.data.balance, isOwner: req.member.role === 'owner' };
  });

  app.post(
    '/clan/events',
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
      const r = await rpc(req, reply, 'community_create_event', {
        p_owner: req.user.uid, p_title: title, p_description: description ?? null, p_deadline: deadline, p_options: options,
      });
      if (r.failed) return reply;
      return { id: r.data };
    },
  );

  // optionId = null — отменить событие и вернуть ставки.
  app.post(
    '/clan/events/:id/resolve',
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
      const r = await rpc(req, reply, 'community_resolve_event', {
        p_owner: req.user.uid, p_event: req.params.id, p_option: req.body.optionId,
      });
      if (r.failed) return reply;
      const row = r.data?.[0];
      return { changed: row?.res_changed ?? false, status: row?.res_status ?? null };
    },
  );
}
