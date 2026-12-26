import test from 'node:test';
import assert from 'node:assert/strict';
import { canClaim, isFinished, readyOrders, readyRewards } from './passView.js';

const pass = {
  level: 2,
  premium: false,
  rewards: [
    { level: 1, free: { coins: 5 }, premium: { spins: 1 } },
    { level: 2, free: { lucky: 1 }, premium: { coins: 9 } },
    { level: 3, free: { coins: 7 }, premium: { coins: 9 } },
  ],
  claims: [],
  orders: [{ done: false, progress: 5, target: 5 }, { done: true, progress: 1, target: 1 }, { done: false, progress: 0, target: 1 }],
};

test('без сметаны доступны только обычные награды пройденных уровней', () => {
  assert.deepEqual(readyRewards(pass), { plain: 1, lucky: 1 });
  assert.equal(canClaim(pass, 1, 'premium'), false);
  assert.equal(canClaim(pass, 3, 'free'), false);
});

test('со сметаной открываются и пройденные уровни, забранное не считается', () => {
  const p = { ...pass, premium: true, claims: [{ level: 1, lane: 'free' }, { level: 1, lane: 'premium' }] };
  assert.deepEqual(readyRewards(p), { plain: 1, lucky: 1 });
  assert.equal(isFinished(p, 1), true);
  assert.equal(isFinished(p, 2), false);
});

test('готовые заказы: выполнены, но ещё не отданы', () => assert.equal(readyOrders(pass), 1));
