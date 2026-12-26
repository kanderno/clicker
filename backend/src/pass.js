// «Пельменный сезон» (боевой пропуск): заказы на день, уровни, две дорожки наград и счастливые пельмени.
// Прогресс, награды и покупка — в SQL-функциях pass_* (backend/sql/027_pass.sql).

export const PASS_ROUTES = ['/pass', '/pass/orders/:kind/done', '/pass/claim', '/pass/claim-all', '/pass/buy'];

const ORDER_KINDS = ['tap', 'spin', 'bank', 'streak', 'bet', 'location'];
const PASS_ERRORS = [
  'pass_off', 'user_not_found', 'order_not_found', 'order_not_ready', 'already_claimed', 'level_locked',
  'premium_required', 'bad_pick', 'nothing_to_claim', 'already_owned', 'insufficient_funds',
];

export function registerPassRoutes(app, { supabase, betsOn }) {
  const opts = (schema) => ({
    preHandler: app.authenticate,
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    ...(schema ? { schema } : {}),
  });

  // Вызов SQL-функции: известные ошибки — 400 с кодом, остальное — 500.
  async function rpc(req, reply, name, args) {
    const { data, error } = await supabase.rpc(name, { p_user: req.user.uid, ...args });
    if (!error) return data;
    const code = PASS_ERRORS.find((c) => error.message?.includes(c));
    if (code) return reply.code(400).send({ error: code });
    req.log.error(error, `${name} failed`);
    return reply.code(500).send({ error: 'db_error' });
  }

  // pass: null — пропуск выключен в админке.
  app.get('/pass', opts(), async (req, reply) => {
    const pass = await rpc(req, reply, 'pass_state', { p_bets: betsOn });
    return reply.sent ? reply : { pass };
  });

  app.post(
    '/pass/orders/:kind/done',
    opts({ params: { type: 'object', properties: { kind: { type: 'string', enum: ORDER_KINDS } } } }),
    (req, reply) => rpc(req, reply, 'pass_order_done', { p_kind: req.params.kind }),
  );

  app.post(
    '/pass/claim',
    opts({
      body: {
        type: 'object',
        required: ['level', 'lane'],
        properties: {
          level: { type: 'integer', minimum: 1, maximum: 1000 },
          lane: { type: 'string', enum: ['free', 'premium'] },
          pick: { type: 'integer', minimum: 1, maximum: 3 },
        },
      },
    }),
    (req, reply) => rpc(req, reply, 'pass_claim', { p_level: req.body.level, p_lane: req.body.lane, p_pick: req.body.pick ?? null }),
  );

  app.post('/pass/claim-all', opts(), (req, reply) => rpc(req, reply, 'pass_claim_all', {}));
  app.post('/pass/buy', opts(), (req, reply) => rpc(req, reply, 'pass_buy', {}));
}
