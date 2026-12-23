import test from 'node:test';
import assert from 'node:assert/strict';
import { CLAN_ROUTES, clanView, cleanTerm, userView } from '../src/clans.js';

test('поиск: спецсимволы фильтра PostgREST вырезаются, @ в начале убирается', () => {
  assert.equal(cleanTerm('@pelmen'), 'pelmen');
  assert.equal(cleanTerm('a,b(c)%*"\'\\'), 'abc');
  assert.equal(cleanTerm(undefined), '');
  assert.equal(cleanTerm('x'.repeat(100)).length, 32);
});

test('вид клана и игрока: наружу только публичные поля', () => {
  const c = clanView({ id: 1, name: 'N', description: null, is_private: true, members_count: 3, owner_id: 9, closed: false });
  assert.deepEqual(c, { id: 1, name: 'N', description: null, isPrivate: true, membersCount: 3 });
  const u = userView({ id: 2, username: 'u', first_name: 'F', photo_url: null, balance: 100, telegram_id: 5 });
  assert.deepEqual(u, { id: 2, username: 'u', firstName: 'F', photoUrl: null });
  assert.equal(userView(null), null);
});

test('все маршруты кланов перечислены для флага FEATURE_CLANS', () => {
  for (const r of ['/clans', '/clan', '/clan/messages', '/clan/events', '/clan/events/:id/resolve']) {
    assert.ok(CLAN_ROUTES.includes(r), r);
  }
});
