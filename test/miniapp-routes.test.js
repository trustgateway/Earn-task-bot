'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerMiniAppRoutes } = require('../miniapp-routes');

function makeHarness(overrides = {}) {
  const routes = new Map();
  const app = {
    get(path, handler) { routes.set(`GET ${path}`, handler); },
    post(path, handler) { routes.set(`POST ${path}`, handler); },
    use(path, handler) { routes.set(`USE ${path}`, handler); }
  };

  const user = {
    userId: 42,
    firstName: 'Alice',
    lastName: 'Example',
    username: 'alice',
    balance: 12.5,
    withdrawnTotal: 3,
    walletAccount: 'alice-wallet',
    walletNumber: '',
    upiId: 'alice@upi',
    bankAccNo: '1234567890',
    bankIfsc: 'ABCD0123456',
    amazonEmail: 'alice@example.com',
    redeemCodeAddr: 'gift-address',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    isBanned: false,
    referredBy: null,
    totalReferrals: 0,
    secretField: 'must not escape'
  };

  const deps = {
    app,
    miniAppAuth(_req, _res, next) { next(); },
    bot: { botInfo: { username: 'earn_task_bot' }, api: {} },
    BOT_TOKEN: 'test-token',
    MAIN_OWNER_ID: 1,
    InputFile: class InputFile {},
    User: {
      async findOne({ userId }) { return userId === 42 ? { ...user, async save() {} } : null; }
    },
    Task: {},
    TaskSubmission: { async countDocuments() { return 4; } },
    Withdrawal: {},
    BalanceHistory: {},
    UPIPayment: {},
    Verification: {},
    Gateway: {},
    BotAdmin: {},
    WithdrawSettings: {},
    LiveFund: {},
    GiftCode: {},
    async isAdmin(id) { return id === 1; },
    async isOwner(id) { return id === 1; },
    async isWhitelisted() { return false; },
    async getConfig(_key, value) { return value; },
    async setConfig() {},
    async getUser() { return { ...user, async save() {} }; },
    async getMethodPayoutChannel() { return 'Not Set'; },
    calculateFixedTax() { return 0; },
    async logBalanceHistory() {},
    async logAdminAction() {},
    validateUPI() { return true; },
    validateBankAcc() { return true; },
    validateIFSC() { return true; },
    validateWallet() { return true; },
    escapeHtml(value) { return String(value); },
    generateTxnNumber() { return 'txn'; },
    generatePaymentRef() { return 'ref'; },
    rootDir: process.cwd(),
    ...overrides
  };
  registerMiniAppRoutes(deps);

  return { routes, user };
}

function makeResponse() {
  return {
    statusCode: 200,
    headersSent: false,
    headers: {},
    payload: null,
    set(name, value) { this.headers[name.toLowerCase()] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; this.headersSent = true; return this; }
  };
}

test('Mini App page aliases and API authentication mount are registered', () => {
  const { routes } = makeHarness();
  for (const route of [
    'GET /miniapp/addfund',
    'GET /miniapp/gift',
    'GET /miniapp/verify',
    'GET /miniapp/withdraw'
  ]) assert.equal(typeof routes.get(route), 'function', `${route} should exist`);
  assert.equal(typeof routes.get('USE /miniapp/api'), 'function');
});

test('Mini App user endpoint permits only the signed-in Telegram user and returns a safe projection', async () => {
  const { routes } = makeHarness();
  const handler = routes.get('GET /miniapp/api/user/:userId');
  const req = {
    params: { userId: '42' },
    query: {},
    telegramUserId: 42,
    telegramUser: { id: 42, first_name: 'Alice', username: 'alice' }
  };
  const res = makeResponse();
  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.user.balance, 12.5);
  assert.equal(res.payload.user.totalTasks, 4);
  assert.equal('secretField' in res.payload.user, false);
});

test('Mini App user endpoint rejects a path identity different from the verified Telegram user', async () => {
  const { routes } = makeHarness();
  const handler = routes.get('GET /miniapp/api/user/:userId');
  const res = makeResponse();
  await handler({
    params: { userId: '99' },
    query: {},
    telegramUserId: 42,
    telegramUser: { id: 42, first_name: 'Alice' }
  }, res);

  assert.equal(res.statusCode, 403);
  assert.equal(res.payload.success, false);
});

test('gift redemption credits the authenticated Telegram user and ignores body-supplied identity', async () => {
  const user = {
    userId: 42,
    firstName: 'Alice',
    lastName: '',
    username: 'alice',
    balance: 12.5,
    isBanned: false
  };
  const claimedUsers = [];
  const balanceLogs = [];
  const candidate = { code: 'GIFT20', amount: 20 };
  const User = {
    async findOne({ userId }) { return userId === 42 ? user : null; },
    async findOneAndUpdate({ userId }, update) {
      if (userId !== 42) return null;
      user.balance += update.$inc.balance;
      return { ...user };
    }
  };
  const GiftCode = {
    findOne() {
      return { select() { return { lean: async () => candidate }; } };
    },
    async findOneAndUpdate() {
      if (claimedUsers.includes(42) || claimedUsers.length >= 1) return null;
      claimedUsers.push(42);
      return { _id: 'gift-record', code: candidate.code, amount: candidate.amount };
    },
    async updateOne(_query, update) {
      if (update.$pull) {
        const index = claimedUsers.indexOf(update.$pull.usedUsers);
        if (index >= 0) claimedUsers.splice(index, 1);
      }
    }
  };
  const { routes } = makeHarness({
    User,
    GiftCode,
    async logBalanceHistory(userId, action, amount) { balanceLogs.push({ userId, action, amount }); }
  });
  const handler = routes.get('POST /miniapp/api/gift/redeem');
  const req = {
    telegramUserId: 42,
    telegramUser: { id: 42, first_name: 'Alice', username: 'alice' },
    body: { code: 'GIFT20', userId: 999999 }
  };
  const res = makeResponse();
  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.amount, 20);
  assert.equal(res.payload.newBalance, 32.5);
  assert.deepEqual(claimedUsers, [42]);
  assert.deepEqual(balanceLogs, [{ userId: 42, action: 'Gift Redeemed (GIFT20)', amount: 20 }]);

  const secondRes = makeResponse();
  await handler(req, secondRes);
  assert.equal(secondRes.statusCode, 404);
  assert.equal(user.balance, 32.5);
});
