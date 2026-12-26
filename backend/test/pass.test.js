import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { registerPassRoutes } from '../src/pass.js';

function build(rpc) {
  const app = Fastify();
  app.decorateRequest('user', null);
  app.decorate('authenticate', async (req) => { req.user = { uid: 7 }; });
  registerPassRoutes(app, { supabase: { rpc }, betsOn: false });
  return app;
}

test('пропуск: состояние отдаётся как есть, выключенный — null', async () => {
  const calls = [];
  const app = build(async (name, args) => { calls.push([name, args]); return { data: null, error: null }; });
  const r = await app.inject('/pass');
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json(), { pass: null });
  assert.deepEqual(calls, [['pass_state', { p_user: 7, p_bets: false }]]);
});

test('пропуск: известная ошибка — 400 с кодом, неизвестная — 500', async () => {
  const known = await build(async () => ({ error: { message: 'level_locked' } }))
    .inject({ method: 'POST', url: '/pass/claim', payload: { level: 3, lane: 'free' } });
  assert.equal(known.statusCode, 400);
  assert.equal(known.json().error, 'level_locked');
  const other = await build(async () => ({ error: { message: 'boom' } })).inject('/pass');
  assert.equal(other.statusCode, 500);
  assert.equal(other.json().error, 'db_error');
});

test('пропуск: неверные параметры не доходят до базы', async () => {
  const app = build(async () => assert.fail('rpc не должен вызываться'));
  const post = (url, payload) => app.inject({ method: 'POST', url, payload });
  assert.equal((await post('/pass/claim', { level: 1, lane: 'gold' })).statusCode, 400);
  assert.equal((await post('/pass/claim', { level: 5, lane: 'free', pick: 4 })).statusCode, 400);
  assert.equal((await post('/pass/orders/hack/done')).statusCode, 400);
});
