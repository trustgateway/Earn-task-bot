'use strict';

const crypto = require('crypto');

const DEFAULT_MAX_AGE_SECONDS = 24 * 60 * 60;
const CLOCK_SKEW_SECONDS = 5 * 60;

/**
 * Validate Telegram Mini App initData using the WebAppData HMAC scheme.
 * Returns the signed user and auth date, or null when the payload is invalid.
 */
function validateTelegramInitData(initData, botToken, options = {}) {
  if (typeof initData !== 'string' || !initData || initData.length > 16384 || typeof botToken !== 'string' || !botToken) return null;

  const params = new URLSearchParams(initData);
  const entries = Array.from(params.entries());
  if (!entries.length) return null;

  // Reject duplicate keys so the value used for validation cannot differ from
  // the value a downstream parser reads.
  const keys = new Set();
  for (const [key] of entries) {
    if (keys.has(key)) return null;
    keys.add(key);
  }

  const hashes = params.getAll('hash');
  if (hashes.length !== 1 || !/^[a-f0-9]{64}$/i.test(hashes[0])) return null;
  const receivedHash = Buffer.from(hashes[0], 'hex');

  const dataCheckString = entries
    .filter(([key]) => key !== 'hash')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expectedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest();
  if (receivedHash.length !== expectedHash.length || !crypto.timingSafeEqual(receivedHash, expectedHash)) return null;

  const authDate = Number(params.get('auth_date'));
  if (!Number.isSafeInteger(authDate) || authDate <= 0) return null;
  const nowSeconds = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const maxAgeSeconds = options.maxAgeSeconds ?? DEFAULT_MAX_AGE_SECONDS;
  if (authDate > nowSeconds + CLOCK_SKEW_SECONDS || nowSeconds - authDate > maxAgeSeconds) return null;

  let user;
  try {
    user = JSON.parse(params.get('user') || 'null');
  } catch {
    return null;
  }
  if (!user || !['number', 'string'].includes(typeof user.id) || !/^\d+$/.test(String(user.id))) return null;
  const userId = Number(user.id);
  if (!Number.isSafeInteger(userId) || userId <= 0) return null;

  return { user: { ...user, id: userId }, authDate };
}

function createTelegramAuthMiddleware(botToken, options = {}) {
  return function telegramMiniAppAuth(req, res, next) {
    res.set('Cache-Control', 'no-store');
    const initData = req.get('X-Telegram-Init-Data');
    const auth = validateTelegramInitData(initData, botToken, options);
    if (!auth) {
      return res.status(401).json({ success: false, error: 'Open this app from Telegram and try again.' });
    }
    req.telegramUser = auth.user;
    req.telegramUserId = Number(auth.user.id);
    return next();
  };
}

module.exports = { validateTelegramInitData, createTelegramAuthMiddleware };
