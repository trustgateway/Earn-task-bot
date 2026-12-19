'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { validateTelegramInitData, createTelegramAuthMiddleware } = require('../miniapp-auth');

const BOT_TOKEN = '123456:TEST_TOKEN_FOR_UNIT_TESTS';
const NOW_MS = 1_900_000_000_000;

function makeInitData(fields, token = BOT_TOKEN) {
  const params = new URLSearchParams(fields);
  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

function validFields(overrides = {}) {
  return {
    auth_date: String(Math.floor(NOW_MS / 1000) - 30),
    query_id: 'AAEAAE-123',
    user: JSON.stringify({ id: 8061612320, first_name: 'Ari', username: 'ari_test' }),
    ...overrides
  };
}

test('accepts Telegram-signed initData and returns the verified identity', () => {
  const initData = makeInitData(validFields());
  const result = validateTelegramInitData(initData, BOT_TOKEN, { nowMs: NOW_MS });
  assert.equal(result.user.id, 8061612320);
  assert.equal(result.user.first_name, 'Ari');
});

test('rejects altered, stale, future-dated, duplicate-key, and oversized initData', () => {
  const valid = makeInitData(validFields());
  const altered = new URLSearchParams(valid);
  altered.set('user', JSON.stringify({ id: 9, first_name: 'Mallory' }));
  assert.equal(validateTelegramInitData(altered.toString(), BOT_TOKEN, { nowMs: NOW_MS }), null);

  const stale = makeInitData(validFields({ auth_date: String(Math.floor(NOW_MS / 1000) - 86401) }));
  assert.equal(validateTelegramInitData(stale, BOT_TOKEN, { nowMs: NOW_MS }), null);

  const future = makeInitData(validFields({ auth_date: String(Math.floor(NOW_MS / 1000) + 301) }));
  assert.equal(validateTelegramInitData(future, BOT_TOKEN, { nowMs: NOW_MS }), null);

  assert.equal(validateTelegramInitData(`${valid}&user=duplicate`, BOT_TOKEN, { nowMs: NOW_MS }), null);
  assert.equal(validateTelegramInitData('x'.repeat(16385), BOT_TOKEN, { nowMs: NOW_MS }), null);
});

test('middleware rejects missing initData and attaches only a signed user identity', () => {
  const middleware = createTelegramAuthMiddleware(BOT_TOKEN, { nowMs: NOW_MS });
  const body = { statusCode: 0, payload: null };
  const res = {
    headers: {},
    set(name, value) { this.headers[name.toLowerCase()] = value; return this; },
    status(code) { body.statusCode = code; return this; },
    json(payload) { body.payload = payload; return this; }
  };

  let nextCalled = false;
  middleware({ get: () => undefined }, res, () => { nextCalled = true; });
  assert.equal(body.statusCode, 401);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(nextCalled, false);

  const initData = makeInitData(validFields());
  const req = { get: (header) => header === 'X-Telegram-Init-Data' ? initData : undefined };
  middleware(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.equal(req.telegramUserId, 8061612320);
  assert.equal(req.telegramUser.first_name, 'Ari');
});
