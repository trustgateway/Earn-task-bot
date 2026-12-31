require("dotenv").config();
const { Bot, Keyboard, InlineKeyboard, InputFile } = require("grammy");
const mongoose = require("mongoose");
const express = require("express");
const path = require("path");
const axios = require("axios");
const crypto = require("crypto");
const { TelegramClient } = require("teleproto");
const { StringSession } = require("teleproto/sessions");
const { registerConnectMoreId } = require("./connect-more-id");

const RUPEE = String.fromCharCode(8377);
const configCache = { data: {}, loaded: false, lastLoad: 0 };
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.urlencoded({ extended: true }));
app.use(express.json({ limit: "10mb" }));

app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With, X-Telegram-Init-Data");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});

app.use("/miniapp", express.static(path.join(__dirname, "public")));

const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const BOT_TOKEN = process.env.BOT_TOKEN;
const MONGO_URI = process.env.MONGO_URI;
const MAIN_OWNER_ID = parseInt(process.env.ADMIN_ID || "8061612320", 10);

if (!BOT_TOKEN || !MONGO_URI) {
  console.error("BOT_TOKEN & MONGO_URI required!");
  process.exit(1);
}

const bot = new Bot(BOT_TOKEN);

// Enforce Maintenance/Disabled mode for every Telegram update, not only /start.
bot.use(async (ctx, next) => {
  var telegramId = ctx.from && Number(ctx.from.id);
  if (!telegramId) return next();
  if ((ctx.callbackQuery && isCancelOrBackCallback(ctx)) ||
      (ctx.message && typeof ctx.message.text === "string" && /^(?:❌\s*)?cancel(?:\s*❌)?$/i.test(ctx.message.text.trim()))) return next();
  var botStatus = await getConfig("bot_status", "active");
  if (botStatus !== "maintenance" && botStatus !== "disabled") return next();
  if (await isAdmin(telegramId)) return next();

  var configuredText = botStatus === "maintenance"
    ? await getConfig("bot_maintenance_text", "⚠️ Bot is under maintenance. Please try again later.")
    : await getConfig("bot_off_text", "❌ Bot is currently disabled.");
  if (ctx.callbackQuery) {
    var alertText = String(configuredText || "Bot unavailable.").replace(/<[^>]*>/g, "").slice(0, 190);
    await ctx.answerCallbackQuery({ text: alertText, show_alert: true }).catch(() => { });
    return;
  }
  if (ctx.inlineQuery) {
    await ctx.answerInlineQuery([], { cache_time: 1, is_personal: true }).catch(() => { });
    return;
  }
  if (ctx.message) {
    await ctx.reply(String(configuredText || "Bot unavailable."), { parse_mode: "HTML" }).catch(async () => {
      await ctx.reply(String(configuredText || "Bot unavailable.").replace(/<[^>]*>/g, "")).catch(() => { });
    });
  }
  return;
});

const userState = {};

function isCancelOrBackCallback(ctx) {
  if (!ctx || !ctx.callbackQuery) return false;
  var data = String(ctx.callbackQuery.data || "");
  if (/(?:^|_)(?:cancel|no)$/i.test(data)) return true;
  var message = ctx.callbackQuery.message;
  var rows = message && message.reply_markup && message.reply_markup.inline_keyboard;
  if (!Array.isArray(rows)) return false;
  for (var i = 0; i < rows.length; i++) {
    for (var j = 0; j < rows[i].length; j++) {
      var button = rows[i][j];
      if (button && String(button.callback_data || "") === data && /^(?:❌\s*)?(?:cancel|back(?:\s+to\b.*)?|close)(?:\s*❌)?$/i.test(String(button.text || "").trim())) return true;
    }
  }
  return false;
}

// Clear stale input state whenever an inline Cancel/Back/No action is pressed.
bot.use(async (ctx, next) => {
  if (ctx.callbackQuery && ctx.from && isCancelOrBackCallback(ctx)) {
    delete userState[ctx.from.id];
    if (global.quickPayCache) delete global.quickPayCache[ctx.from.id];
  }
  return next();
});

const CURRENT_LAYOUT_VERSION = "v3.0.0";

function toSmallCaps(text) {
  const map = {
    'a': 'ᴀ', 'b': 'ʙ', 'c': 'ᴄ', 'd': 'ᴅ', 'e': 'ᴇ', 'f': 'ꜰ', 'g': 'ɢ', 'h': 'ʜ', 'i': 'ɪ',
    'j': 'ᴊ', 'k': 'ᴋ', 'l': 'ʟ', 'm': 'ᴍ', 'n': 'ɴ', 'o': 'ᴏ', 'p': 'ᴘ', 'q': 'ǫ', 'r': 'ʀ',
    's': 'ꜱ', 't': 'ᴛ', 'u': 'ᴜ', 'v': 'ᴠ', 'w': 'ᴡ', 'x': 'x', 'y': 'ʏ', 'z': 'ᴢ'
  };
  return String(text).split('').map(c => map[c.toLowerCase()] || c).join('');
}

// Apply small caps only to user-visible prose. Protect markup, code, commands,
// URLs, email/UPI identifiers, Telegram handles, and mixed alphanumeric IDs.
function toSmallCapsDisplay(value) {
  var text = String(value == null ? "" : value);
  var held = [];
  function hold(part) {
    var marker = "\uE000" + held.length + "\uE001";
    held.push(part);
    return marker;
  }
  text = text.replace(/<code\b[^>]*>[\s\S]*?<\/code\s*>|<pre\b[^>]*>[\s\S]*?<\/pre\s*>/gi, hold);
  text = text.replace(/```[\s\S]*?```|`[^`\n]*`/g, hold);
  text = text.replace(/<[^>]*>/g, hold);
  text = text.replace(/(?:https?:\/\/|tg:\/\/|www\.)[^\s<>]+/gi, hold);
  text = text.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9._-]+\b/g, hold);
  text = text.replace(/@[A-Za-z0-9_]{3,}/g, hold);
  text = text.replace(/\/[A-Za-z][A-Za-z0-9_]*(?:@[A-Za-z0-9_]+)?/g, hold);
  text = text.replace(/\b(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+\b/g, hold);
  text = toSmallCaps(text);
  return text.replace(/\uE000(\d+)\uE001/g, function(_, index) { return held[Number(index)] || ""; });
}

function convertOutgoingDisplayPayload(value, key) {
  if (Array.isArray(value)) return value.map(function(item) { return convertOutgoingDisplayPayload(item, ""); });
  if (!value || typeof value !== "object") {
    return typeof value === "string" && (key === "text" || key === "caption") ? toSmallCapsDisplay(value) : value;
  }
  var prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  var converted = {};
  Object.keys(value).forEach(function(property) {
    converted[property] = convertOutgoingDisplayPayload(value[property], property);
  });
  return converted;
}

function normalizeInlineButtonColorLabel(value) {
  return String(value || "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase()
    .replace(/\b\d+(?:[.,]\d+)?\b/g, "#").slice(0, 120);
}

function inlineButtonColorKey(value) {
  var normalized = normalizeInlineButtonColorLabel(value);
  return crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

function safeInlineButtonCatalogLabel(value) {
  return String(value || "Inline button").trim().replace(/@[A-Za-z0-9_]{3,}/g, "@user").replace(/\b\d{4,}\b/g, "#").slice(0, 80) || "Inline button";
}

function scheduleInlineButtonCatalogSave(catalog) {
  configCache.data["inline_button_catalog"] = catalog;
  if (global.inlineButtonCatalogSaveTimer) return;
  global.inlineButtonCatalogSaveTimer = setTimeout(async function() {
    global.inlineButtonCatalogSaveTimer = null;
    try { await setConfig("inline_button_catalog", configCache.data["inline_button_catalog"] || {}); }
    catch (error) { console.error("Inline button catalog save failed:", error && error.message || error); }
  }, 500);
  if (global.inlineButtonCatalogSaveTimer.unref) global.inlineButtonCatalogSaveTimer.unref();
}

async function applyInlineButtonColors(payload) {
  if (!payload || typeof payload !== "object") return payload;
  var markup = payload.reply_markup;
  if (!markup || typeof markup !== "object") return payload;
  var rows = Array.isArray(markup.inline_keyboard) ? markup.inline_keyboard : null;
  if (!rows) return payload;

  var enabled = (await getConfig("inline_button_colors_enabled", true).catch(function() { return true; })) === true;
  var styles = await getConfig("inline_button_styles", {}).catch(function() { return {}; });
  if (!styles || typeof styles !== "object" || Array.isArray(styles)) styles = {};
  var catalog = await getConfig("inline_button_catalog", {}).catch(function() { return {}; });
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) catalog = {};
  var adminLayout = await getConfig("admin_panel_layout", DEFAULT_ADMIN_PANEL_LAYOUT).catch(function() { return DEFAULT_ADMIN_PANEL_LAYOUT; });
  var adminStyles = new Map((Array.isArray(adminLayout) ? adminLayout : []).map(function(button) { return [String(button.key || ""), button.style || "none"]; }));
  var catalogChanged = false;
  rows.forEach(function(row) {
    if (!Array.isArray(row)) return;
    row.forEach(function(button) {
      if (!button || typeof button !== "object" || typeof button.text !== "string") return;
      var label = safeInlineButtonCatalogLabel(button.text);
      var key = inlineButtonColorKey(button.text);
      if (!catalog[key]) {
        if (Object.keys(catalog).length < 500) {
          catalog[key] = { label: label };
          catalogChanged = true;
        }
      } else if (catalog[key] && typeof catalog[key] === "object" && catalog[key].label !== label) {
        catalog[key].label = label;
        catalogChanged = true;
      }
      var selected = Object.prototype.hasOwnProperty.call(styles, key) ? styles[key] : undefined;
      var callbackData = typeof button.callback_data === "string" ? button.callback_data : "";
      if (selected === undefined) {
        var legacyKey = {
          balance_statement: "balance_statement", wallet_statement: "balance_statement",
          live_fund: "live_fund", refresh_balance_only: "refresh_balance_only",
          wallet_refresh: "refresh_balance_only", check_join: "check_join"
        }[callbackData];
        if (legacyKey && Object.prototype.hasOwnProperty.call(styles, legacyKey)) selected = styles[legacyKey];
      }
      if (selected === undefined && adminStyles.has(callbackData)) selected = adminStyles.get(callbackData);
      if (!enabled) delete button.style;
      else if (selected === undefined) return;
      else if (["primary", "success", "danger"].indexOf(selected) >= 0) button.style = selected;
      else delete button.style;
    });
  });
  if (catalogChanged) scheduleInlineButtonCatalogSave(catalog);
  return payload;
}

// Apply text formatting and centrally-controlled Telegram button colors to every outgoing inline keyboard.
bot.api.config.use(async function(prev, method, payload, signal) {
  var smallCapsEnabled = await getConfig("small_caps_enabled", true).catch(function() { return true; });
  var outgoingPayload = smallCapsEnabled === true ? convertOutgoingDisplayPayload(payload, "") : payload;
  outgoingPayload = await applyInlineButtonColors(outgoingPayload);
  return prev(method, outgoingPayload, signal);
});

function stripTestStyleAdminButton(layout) {
  if (!Array.isArray(layout)) return [];
  return layout.filter(function(button) {
    var name = String(button && button.name || "").toLowerCase().replace(/[^a-z]/g, "");
    var key = String(button && button.key || "").toLowerCase().replace(/[^a-z]/g, "");
    return name !== "teststyle" && key !== "teststyle";
  });
}

function toCapitalSmallCaps(text) {
  let str = String(text);
  let isFirst = true;
  return str.split('').map(c => {
    if (/[a-zA-Z]/.test(c)) {
      if (isFirst) { isFirst = false; return c.toUpperCase(); }
      return toSmallCaps(c);
    }
    return c;
  }).join('');
}

function applyFont(text, fontType = "normal") {
  if (!text) return text;
  switch (fontType) {
    case "smallcaps": return toSmallCaps(text);
    case "capital_smallcaps": return toCapitalSmallCaps(text);
    case "bold": return `<b>${text}</b>`;
    case "italic": return `<i>${text}</i>`;
    case "bold_italic": return `<b><i>${text}</i></b>`;
    case "monospace": return `<code>${text}</code>`;
    case "underline": return `<u>${text}</u>`;
    case "strike": return `<s>${text}</s>`;
    case "spoiler": return `<tg-spoiler>${text}</tg-spoiler>`;
    case "normal":
    default: return text;
  }
}

function entitiesToHtml(text, entities) {
  if (!entities || entities.length === 0) return String(text || "");
  let sorted = [...entities].sort((a, b) => b.offset - a.offset);
  let result = String(text);
  for (let ent of sorted) {
    let before = result.substring(0, ent.offset);
    let target = result.substring(ent.offset, ent.offset + ent.length);
    let after = result.substring(ent.offset + ent.length);
    let wrapped = target;
    switch (ent.type) {
      case "bold": wrapped = `<b>${target}</b>`; break;
      case "italic": wrapped = `<i>${target}</i>`; break;
      case "underline": wrapped = `<u>${target}</u>`; break;
      case "strikethrough": wrapped = `<s>${target}</s>`; break;
      case "spoiler": wrapped = `<tg-spoiler>${target}</tg-spoiler>`; break;
      case "code": wrapped = `<code>${target}</code>`; break;
      case "pre": wrapped = `<pre>${target}</pre>`; break;
      case "text_link": wrapped = `<a href="${ent.url}">${target}</a>`; break;
      case "blockquote": wrapped = `<blockquote>${target}</blockquote>`; break;
      case "text_mention":
        if (ent.user) wrapped = `<a href="tg://user?id=${ent.user.id}">${target}</a>`;
        break;
      case "custom_emoji":
        wrapped = `<tg-emoji emoji-id="${ent.custom_emoji_id}">${target}</tg-emoji>`;
        break;
      default: wrapped = target;
    }
    result = before + wrapped + after;
  }
  return result;
}

function formatDateTime(date) {
  const d = new Date(date);
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const ist = new Date(d.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  let hours = ist.getHours();
  let ampm = hours >= 12 ? 'pm' : 'am';
  hours = hours % 12 || 12;
  return `${String(ist.getDate()).padStart(2,'0')} ${months[ist.getMonth()]} ${ist.getFullYear()}, ${String(hours).padStart(2,'0')}:${String(ist.getMinutes()).padStart(2,'0')}:${String(ist.getSeconds()).padStart(2,'0')} ${ampm}`;
}

function getIstTimestamp(date) {
  date = date || new Date();
  var parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true
  }).formatToParts(date);
  var values = {};
  parts.forEach(function(part) { values[part.type] = part.value; });
  return values.day + " " + values.month + " " + values.year + ", " + values.hour + ":" + values.minute + ":" + values.second + " " + String(values.dayPeriod || "").toLowerCase();
}

function maskUpiHalf(upiId) {
  var upi = String(upiId || "").trim();
  var atIndex = upi.indexOf("@");
  if (atIndex < 0) {
    if (upi.length <= 1) return "*";
    var keepChars = Math.max(1, Math.floor(upi.length / 2));
    return upi.slice(0, keepChars) + "*".repeat(upi.length - keepChars);
  }
  var local = upi.slice(0, atIndex);
  var handle = upi.slice(atIndex + 1);
  if (local.length <= 1) return "*@" + handle;
  var keep = Math.max(1, Math.floor(local.length / 2));
  return local.slice(0, keep) + "*".repeat(local.length - keep) + "@" + handle;
}

function halfMaskUPI(upi) {
  if (!upi || upi === "Not Set") return upi;
  let str = String(upi).trim();
  let parts = str.split('@');
  if (parts.length !== 2) {
    if (str.length <= 4) return str.substring(0, 1) + '***';
    return str.substring(0, 3) + '***' + str.substring(str.length - 2);
  }
  let name = parts[0];
  let domain = parts[1];
  let maskedName = name.length <= 3 ? name.substring(0, 1) + '***' : name.substring(0, 3) + '***';
  return `${maskedName}@${domain}`;
}

function halfMaskBank(accNo) {
  if (!accNo || accNo === "Not Set") return accNo;
  let str = String(accNo).trim();
  if (str.length <= 6) return str.substring(0, 2) + '***';
  return str.substring(0, 4) + '***' + str.substring(str.length - 4);
}

function halfMaskWallet(wallet) {
  if (!wallet || wallet === "Not Set") return wallet;
  let str = String(wallet).trim();
  if (str.length <= 6) return str.substring(0, 2) + '***';
  return str.substring(0, 4) + '***' + str.substring(str.length - 4);
}

function halfMaskDetails(method, details) {
  if (method === "UPI" || method === "AUTO_UPI" || method === "AUTO_BANK") return halfMaskUPI(details);
  if (method === "BANK" || method === "Bank") {
    let parts = String(details).split(',').map(s => s.trim());
    let maskedAcc = halfMaskBank(parts[0]);
    return maskedAcc + (parts[1] ? ` (${parts[1]})` : '');
  }
  if (method === "WALLET" || method === "Wallet") return halfMaskWallet(details);
  if (method === "AMAZON" || method === "Amazon") return halfMaskUPI(details);
  return halfMaskUPI(details);
}

function generateTxnNumber() {
  let num = '';
  for (let i = 0; i < 20; i++) num += Math.floor(Math.random() * 10);
  return num;
}

function generatePaymentRef() {
  return "PAY" + Date.now() + Math.floor(Math.random() * 1000);
}

function convertOwnerLink(input) {
  let str = String(input || "").trim();
  if (str.startsWith('http://') || str.startsWith('https://')) return str;
  if (str.startsWith('tg://')) return str;
  if (str.startsWith('@')) return `https://t.me/${str.substring(1)}`;
  if (/^\d+$/.test(str)) return `tg://user?id=${str}`;
  return `https://t.me/${str}`;
}

function isValidTelegramID(input) {
  let str = String(input || "").trim();
  if (!str) return false;
  if (str.startsWith("https://t.me/")) return true;
  if (str.startsWith("tg://user?id=")) return true;
  if (/^\d+$/.test(str)) return true;
  let cleanUsername = str.replace(/^@/, '');
  if (/^[a-zA-Z0-9_]{5,32}$/.test(cleanUsername)) return true;
  return false;
}

function formatBalance(balance) {
  let num = Number(balance) || 0;
  if (num < 0) return `-${RUPEE}${Math.abs(num).toFixed(2)}`;
  return `${RUPEE}${num.toFixed(2)}`;
}

function makeProgressBar(percent) {
  let total = 20;
  let filled = Math.round((Math.min(100, Math.max(0, percent)) / 100) * total);
  return `[${"█".repeat(filled)}${"░".repeat(total - filled)}]`;
}

function formatTimeAgo(date) {
  let diff = Date.now() - new Date(date).getTime();
  let min = Math.floor(diff / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  let hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

function calculateFixedTax(amount, slabs) {
  if (!slabs || !Array.isArray(slabs) || slabs.length === 0) return 0;
  var amt = Number(amount);
  for (var i = 0; i < slabs.length; i++) {
    var s = slabs[i];
    var min = Number(s.min);
    var max = Number(s.max);
    var tax = Number(s.tax);
    if (amt >= min && amt <= max) return tax;
  }
  return 0;
}

function parseTaxSlabInput(input) {
  var str = String(input || "").trim();
  var parts = str.split(/\s+/).filter(function(p) { return p !== ""; });
  if (parts.length !== 3) return null;
  var min = parseFloat(parts[0]);
  var max = parseFloat(parts[1]);
  var tax = parseFloat(parts[2]);
  if (isNaN(min) || isNaN(max) || isNaN(tax)) return null;
  if (min < 0 || max < 0 || tax < 0) return null;
  if (min >= max) return null;
  return { min: min, max: max, tax: tax };
}

function removeUPIFieldsFromResponse(responseData) {
  try {
    var data = typeof responseData === 'string' ? JSON.parse(responseData) : responseData;
    if (!data || typeof data !== 'object') return responseData;
    var upiFields = ['upi', 'upi_id', 'vpa', 'address', 'payee', 'payee_upi', 'payee_vpa', 'account', 'wallet', 'phone', 'mobile'];
    function cleanObj(obj) {
      if (!obj || typeof obj !== 'object') return obj;
      if (Array.isArray(obj)) return obj.map(cleanObj);
      var cleaned = {};
      for (var key in obj) {
        if (upiFields.indexOf(key.toLowerCase()) >= 0) continue;
        cleaned[key] = cleanObj(obj[key]);
      }
      return cleaned;
    }
    return JSON.stringify(cleanObj(data));
  } catch (e) {
    return String(responseData);
  }
}

function parseInlineButtons(input) {
  if (!input || !input.trim()) return null;
  var lines = input.trim().split("\n").filter(function(l) { return l.trim() !== ""; });
  var rows = [];
  for (var i = 0; i < lines.length; i++) {
    var parts = lines[i].trim().split("&&").map(function(p) { return p.trim(); }).filter(function(p) { return p !== ""; });
    var rowButtons = [];
    for (var j = 0; j < parts.length; j++) {
      var match = parts[j].match(/^(.+?)\s*-\s*(https?:\/\/\S+)\s*$/);
      if (match) rowButtons.push({ text: match[1].trim(), url: match[2].trim() });
    }
    if (rowButtons.length > 0) rows.push(rowButtons);
  }
  return rows.length > 0 ? rows : null;
}

function buildInlineKeyboardFromRows(rows) {
  if (!rows || rows.length === 0) return null;
  var inline_keyboard = [];
  for (var i = 0; i < rows.length; i++) {
    var btnRow = [];
    for (var j = 0; j < rows[i].length; j++) {
      btnRow.push({ text: rows[i][j].text, url: rows[i][j].url });
    }
    inline_keyboard.push(btnRow);
  }
  return { inline_keyboard: inline_keyboard };
}

function formatMinutes(min) {
  if (min < 60) return `${min} minutes`;
  if (min < 1440) return `${min / 60} hour(s)`;
  return `${min / 1440} day(s)`;
}

function buildProcessingDots(frame) {
  const dots = ["●  ○  ○", "●  ●  ○", "●  ●  ●", "○  ●  ●", "○  ○  ●"];
  return dots[frame % dots.length];
}

function validateUPI(upi) {
  if (!upi) return false;
  let upiRegex = /^[a-zA-Z0-9._-]{2,}@[a-zA-Z0-9]{2,}$/;
  return upiRegex.test(String(upi).trim());
}

function validateWallet(wallet) {
  if (!wallet) return false;
  return /^\d{10,12}$/.test(String(wallet).trim());
}

function validateBankAcc(accNo) {
  if (!accNo) return false;
  return /^\d{9,18}$/.test(String(accNo).trim());
}

function validateIFSC(ifsc) {
  if (!ifsc) return false;
  return /^[A-Z]{4}0[A-Z0-9]{6}$/.test(String(ifsc).trim().toUpperCase());
}

function buildSuccessMessage(amount, destination, txnNumber, processTime, methodName) {
  return "🎁 Your Withdrawal of Rs.<code>" + Number(amount || 0).toFixed(2) + "</code> is Successfully Processed!🔥🔥\n\n" +
    "🏦 Destination ==> <code>" + escapeHtml(destination || "") + "</code>\n" +
    "🚀 Transaction ID ==> <code>" + escapeHtml(txnNumber || "") + "</code>\n" +
    "🗓️ Date and time ==> " + escapeHtml(formatDateTime(processTime)) + "\n\n" +
    "✅ Please Check Your " + escapeHtml(methodName || "payout") + " Account!";
}

function buildManualPendingMessage() {
  return (
    "\uD83C\uDF8A <b>Withdrawal Is Successfully Submitted!</b>\n\n" +
    "<blockquote>\u23F3 Now Just Chill While The Admin Gives The Green Light!</blockquote>"
  );
}

function buildPayoutChannelMessage(methodLabel, userWithdrawalCount, userId, amount, netAmount, payoutDetails, paymentRef, statusText, options) {
  options = options || {};
  var method = String(methodLabel || "Payout").toUpperCase();
  var status = String(options.status || "pending").toLowerCase();
  var isPending = status === "pending";
  var isTerminal = status === "approved" || status === "rejected" || status === "cancelled";
  var amountNumber = Number(amount) || 0;
  var netNumber = Number(netAmount);
  if (!Number.isFinite(netNumber)) netNumber = amountNumber;
  var taxNumber = Number(options.taxAmount);
  if (!Number.isFinite(taxNumber)) taxNumber = Math.max(0, amountNumber - netNumber);
  var requestNumber = Number(userWithdrawalCount);
  if (!Number.isFinite(requestNumber) || requestNumber < 1) requestNumber = 1;
  var rawAdminName = String(options.adminName || "Admin").trim();
  var adminName = rawAdminName.charAt(0) === "@" ? "@" + rawAdminName.replace(/^@+/, "") : rawAdminName;
  var timestamp = options.timestampStr || getIstTimestamp(options.processTime || new Date());
  var headerLine = "⚠️ <b>New " + escapeHtml(method) + " Payout Request! (#" + escapeHtml(requestNumber) + ")</b>";
  var userLink = '<a href="tg://user?id=' + escapeHtml(userId) + '"><b>' + escapeHtml(userId) + '</b></a>';
  var requestAmountLine = "Request Amount : <b><code>" + RUPEE + amountNumber.toFixed(2) + "</code></b>";
  var afterTaxLine = "Amount After Tax : <code>" + RUPEE + netNumber.toFixed(2) + "</code>" + (taxNumber > 0 ? " (-" + RUPEE + taxNumber.toFixed(2) + " tax)" : "");
  var isUpi = method === "UPI";
  var rawDetails = String(payoutDetails || "");
  var displayDetails = isUpi
    ? (isPending ? rawDetails : maskUpiHalf(rawDetails))
    : halfMaskDetails(method, rawDetails);
  var detailLabel = isUpi ? "UPI ID" : method + " Details";
  var detailsHtml = isUpi && !isPending
    ? "<tg-spoiler><code>" + escapeHtml(displayDetails) + "</code></tg-spoiler>"
    : "<code>" + escapeHtml(displayDetails) + "</code>";
  var responseText = "Pending";
  if (isTerminal) {
    responseText = status + " by " + adminName + " at " + timestamp;
  } else if (statusText && String(statusText).toLowerCase() !== "pending") {
    responseText = String(statusText);
  }
  var responseLabel = isUpi ? "Manual UPI Response" : "Manual " + method + " Response";
  return headerLine + "\n\n" +
    "User ID : " + userLink + "\n" +
    requestAmountLine + "\n" +
    afterTaxLine + "\n" +
    detailLabel + " : " + detailsHtml + "\n" +
    "Payment Ref : <code>" + escapeHtml(paymentRef || "-") + "</code>\n\n" +
    "<code>" + escapeHtml(responseLabel + " : " + responseText) + "</code>";
}

async function sendPayoutChannelRequest(channelId, withdrawal) {
  if (!channelId || !withdrawal) return null;
  var requestId = withdrawal.withdrawalId;
  var keyboard = { inline_keyboard: [[
    { text: "✅ Approve", callback_data: "wd_app_" + requestId, style: "success" },
    { text: "🚫 Reject", callback_data: "wd_rej_" + requestId, style: "danger" }
  ]] };
  var sent = await bot.api.sendMessage(channelId, buildPayoutChannelMessage(
    withdrawal.method, withdrawal.userWithdrawalCount, withdrawal.userId, withdrawal.amount,
    withdrawal.netAmount, withdrawal.details, withdrawal.paymentRef, "Pending",
    { requestId: requestId, status: "pending", taxAmount: withdrawal.taxAmount }
  ), { parse_mode: "HTML", reply_markup: keyboard, disable_web_page_preview: true });
  if (sent && sent.message_id) {
    await Withdrawal.updateOne({ withdrawalId: requestId }, { $set: {
      payoutChannelId: String(channelId), payoutMessageId: sent.message_id
    } }).catch(function(error) { console.error("Store payout message reference:", error.message); });
  }
  return sent;
}

async function notifyPayoutChannelFailure(withdrawalId, channelId, error) {
  try {
    var ownerId = Number(await getConfig("owner_id", MAIN_OWNER_ID));
    if (!ownerId) return;
    var notice = "⚠️ Withdrawal #" + String(withdrawalId) + " is still pending, but its payout-channel notification could not be sent to " + String(channelId) + ". Check the pending withdrawals in the bot admin panel. Error: " + String(error && error.message || error || "Unknown error").slice(0, 300);
    await bot.api.sendMessage(ownerId, notice);
  } catch (sendError) {
    console.error("Payout notification failure alert:", sendError && sendError.message || sendError);
  }
}

async function updatePayoutChannelMessage(withdrawal, status, adminName, processTime, fallbackCtx) {
  if (!withdrawal) return false;
  var netAmount = Number(withdrawal.netAmount);
  if (!Number.isFinite(netAmount)) netAmount = Number(withdrawal.amount || 0) - Number(withdrawal.taxAmount || 0);
  var text = buildPayoutChannelMessage(
    withdrawal.method, withdrawal.userWithdrawalCount, withdrawal.userId, withdrawal.amount,
    netAmount, withdrawal.details, withdrawal.paymentRef, status,
    { requestId: withdrawal.withdrawalId, status: status, adminName: adminName, processTime: processTime, timestampStr: getIstTimestamp(processTime), taxAmount: withdrawal.taxAmount }
  );
  var options = { parse_mode: "HTML", reply_markup: { inline_keyboard: [] }, link_preview_options: { is_disabled: true } };
  var updated = false;
  if (withdrawal.payoutChannelId && withdrawal.payoutMessageId) {
    try {
      await bot.api.editMessageText(withdrawal.payoutChannelId, withdrawal.payoutMessageId, text, options);
      updated = true;
    } catch (error) {
      console.error("Update payout channel message:", error && error.message || error);
    }
  }
  if (fallbackCtx && fallbackCtx.callbackQuery && fallbackCtx.callbackQuery.message) {
    var callbackMessage = fallbackCtx.callbackQuery.message;
    var sameMessage = withdrawal.payoutChannelId && withdrawal.payoutMessageId &&
      String(callbackMessage.chat && callbackMessage.chat.id) === String(withdrawal.payoutChannelId) &&
      Number(callbackMessage.message_id) === Number(withdrawal.payoutMessageId);
    if (!sameMessage) {
      try { await fallbackCtx.editMessageText(text, options); updated = true; }
      catch (error) { console.error("Update admin withdrawal view:", error && error.message || error); }
    }
  } else if (fallbackCtx && !withdrawal.payoutChannelId) {
    try { await fallbackCtx.editMessageText(text, options); updated = true; }
    catch (error) { console.error("Update admin withdrawal view:", error && error.message || error); }
  }
  return updated;
}

async function refundPendingWithdrawal(withdrawal, actionLabel) {
  var amount = Number(withdrawal.amount) || 0;
  var taxAmount = Number(withdrawal.taxAmount) || 0;
  var user = await User.findOneAndUpdate({ userId: withdrawal.userId }, {
    $inc: { balance: amount, withdrawnTotal: -amount }
  }, { new: true });
  if (!user) throw new Error("Withdrawal owner not found");
  if (Number(user.withdrawnTotal) < 0) {
    user.withdrawnTotal = 0;
    await user.save();
  }
  await logBalanceHistory(withdrawal.userId, "Withdrawal " + actionLabel + " Refund", amount);
  if (taxAmount > 0) {
    var ownerId = Number(await getConfig("owner_id", MAIN_OWNER_ID));
    var owner = await User.findOneAndUpdate({ userId: ownerId }, { $inc: { balance: -taxAmount } }, { new: true });
    if (owner) await logBalanceHistory(ownerId, "Withdrawal Tax Reversed (" + actionLabel + ")", -taxAmount);
  }
  return User.findOne({ userId: withdrawal.userId }).lean();
}

function buildWithdrawalConfirmMessage(amount, payoutAmount, taxAmount, walletOrUpi) {
  var bodyText = "Amount: <code>" + amount + "</code> INR\n" +
    "You receive: <code>" + payoutAmount.toFixed(2) + "</code> INR (Tax: <code>" + RUPEE + taxAmount.toFixed(2) + "</code>)\n\n" +
    "Wallet: <code>" + walletOrUpi + "</code>";
  return "<b>Withdrawal Confirmation</b>\n\n<blockquote>" + bodyText + "</blockquote>\n\nConfirm your transaction by clicking Confirm";
}

function buildWithdrawalSubmittedMessage() {
  return (
    "\uD83C\uDF8A <b>Withdrawal Is Successfully Submitted!</b>\n\n" +
    "<blockquote>\u23F3 Now Just Chill While The Admin Gives The Green Light!</blockquote>"
  );
}

const userSchema = new mongoose.Schema({
  userId: { type: Number, required: true, unique: true },
  firstName: { type: String, default: "" },
  lastName: { type: String, default: "" },
  username: { type: String, default: "" },
  balance: { type: Number, default: 0 },
  xp: { type: Number, default: 0 },
  lastDailyBonusAt: { type: Date, default: null },
  // Tracks successful claims in the current bonus flow; older claims without this marker don't lock users out.
  lastDailyBonusPaidAt: { type: Date, default: null },
  lastBonusStyle: { type: String, default: "" },
  walletId: { type: String, default: "" },
  walletAccount: { type: String, default: "Not Set" },
  upiId: { type: String, default: "Not Set" },
  bankAccNo: { type: String, default: "Not Set" },
  bankIfsc: { type: String, default: "Not Set" },
  amazonEmail: { type: String, default: "Not Set" },
  redeemCodeAddr: { type: String, default: "Not Set" },
  gatewayNumbers: { type: Map, of: String, default: {} },
  walletNumber: { type: String, default: "" },
  depositApiUrl: { type: String, default: "" },
  joinedChannels: { type: [String], default: [] },
  withdrawnTotal: { type: Number, default: 0 },
  isBanned: { type: Boolean, default: false },
  // Older user records stored the display label "Auto Started" here; keep legacy values readable while new referral IDs remain numeric.
  referredBy: { type: mongoose.Schema.Types.Mixed, default: null },
  createdAt: { type: Date, default: Date.now }
});
const User = mongoose.models.User || mongoose.model("User", userSchema);

const userPreferenceSchema = new mongoose.Schema({
  userId: { type: Number, required: true, unique: true },
  keyboardLayout: { type: Array, default: null },
  inlineMenus: { type: Object, default: {} },
  adminPanelLayout: { type: Array, default: null },
  fontPreference: { type: String, default: "normal" },
  updatedAt: { type: Date, default: Date.now }
});
const UserPreference = mongoose.models.UserPreference || mongoose.model("UserPreference", userPreferenceSchema);

const botAdminSchema = new mongoose.Schema({
  userId: { type: Number, required: true, unique: true },
  addedAt: { type: Date, default: Date.now },
  addedBy: { type: Number, default: null },
  isActive: { type: Boolean, default: true },
  disabledAt: { type: Date, default: null },
  disabledBy: { type: Number, default: null }
});
const BotAdmin = mongoose.models.BotAdmin || mongoose.model("BotAdmin", botAdminSchema);

const taskSchema = new mongoose.Schema({
  taskId: { type: String, required: true, unique: true },
  title: { type: String, default: "" },
  reward: { type: Number, default: 0 },
  bulkThreshold: { type: Number, default: 0 },
  bulkReward: { type: Number, default: 0 },
  link: { type: String, default: "" },
  description: { type: String, default: "" },
  taskType: { type: String, default: "photo" },
  verifyMode: { type: String, enum: ["screenshot", "auto_refer"], default: "screenshot" },
  targetBot: { type: String, default: "" },
  keywords: { type: [String], default: [] },
  telegramAccountId: { type: String, default: "" },
  telegramAccount: { type: String, default: "" },
  button: { type: mongoose.Schema.Types.Mixed, default: null },
  alertChannel: { type: String, default: "Not Set" },
  completedUsers: { type: [Number], default: [] },
  isActive: { type: Boolean, default: true },
  isComplete: { type: Boolean, default: false },
  expiryMinutes: { type: Number, default: 0 },
  expiresAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now }
});
const Task = mongoose.models.Task || mongoose.model("Task", taskSchema);

const giftCodeSchema = new mongoose.Schema({
  code: { type: String, required: true },
  amount: { type: Number, required: true, min: 0 },
  type: { type: String, default: "redeem" },
  minReferrals: { type: Number, default: 0, min: 0 },
  maxUses: { type: Number, default: 1, min: 1 },
  usedUsers: { type: [Number], default: [] },
  claimMessage: { type: String, default: "Code claimed successfully!" },
  isActive: { type: Boolean, default: true },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});
giftCodeSchema.index({ code: 1, type: 1 }, { unique: true });
const GiftCode = mongoose.models.GiftCode || mongoose.model("GiftCode", giftCodeSchema);

function normalizeGiftCode(value) {
  return String(value || "").trim().toUpperCase().replace(/\s+/g, "");
}

function isValidGiftCode(value) {
  return /^[A-Z0-9][A-Z0-9_-]{2,39}$/.test(normalizeGiftCode(value));
}

function generateGiftCode(length) {
  length = Number.isInteger(Number(length)) ? Math.max(6, Math.min(24, Number(length))) : 8;
  var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  var result = "GIFT-";
  for (var i = 0; i < length; i++) result += chars.charAt(crypto.randomInt(chars.length));
  return result;
}

async function getGiftSettings() {
  var values = await Promise.all([
    getConfig("gift_code_channel_id", ""),
    getConfig("gift_code_channel_title", "Not set"),
    getConfig("gift_code_notify_enabled", false)
  ]);
  return { channelId: String(values[0] || ""), channelTitle: String(values[1] || "Not set"), notifyEnabled: values[2] === true };
}

async function claimGiftCode(userId, rawCode, source) {
  var code = normalizeGiftCode(rawCode);
  if (!isValidGiftCode(code)) return { error: "Invalid gift code" };
  var candidate = await GiftCode.findOne({ code: code, type: "redeem" }).lean();
  if (!candidate) candidate = await GiftCode.findOne({ code: { $regex: "^" + code + "$", $options: "i" }, type: "redeem" }).lean();
  if (!candidate || candidate.isActive === false) return { error: "Invalid or expired gift code" };
  var referrals = await User.countDocuments({ referredBy: Number(userId) });
  var needed = Number(candidate.minReferrals || 0);
  if (referrals < needed) return { error: "This code requires " + needed + " referrals. You have " + referrals + "." };
  var gift = await GiftCode.findOneAndUpdate({
    _id: candidate._id, isActive: { $ne: false }, usedUsers: { $ne: Number(userId) },
    $expr: { $lt: [{ $size: "$usedUsers" }, "$maxUses"] }
  }, { $addToSet: { usedUsers: Number(userId) } }, { new: true }).lean();
  if (!gift) return { error: "This gift code was already claimed or has reached its claim limit" };
  var updatedUser;
  try {
    updatedUser = await User.findOneAndUpdate({ userId: Number(userId) }, { $inc: { balance: Number(gift.amount) || 0 } }, { new: true });
    if (!updatedUser) throw new Error("User account not found");
    await logBalanceHistory(Number(userId), "Gift Redeemed (" + gift.code + ")" + (source === "Mini App" ? " (Mini App)" : ""), Number(gift.amount) || 0);
  } catch (error) {
    await GiftCode.updateOne({ _id: gift._id }, { $pull: { usedUsers: Number(userId) } }).catch(function(rollbackError) { console.error("Gift claim rollback failed:", rollbackError.message); });
    throw error;
  }
  var settings = await getGiftSettings();
  if (settings.notifyEnabled && settings.channelId) {
    var label = escapeHtml(updatedUser.firstName || "User");
    var channelMessage = "🎁 <b>Gift Code Claimed</b>\n\nUser: <a href=\"tg://user?id=" + Number(userId) + "\">" + label + "</a>\nUser ID: <code>" + Number(userId) + "</code>\nCode: <code>" + escapeHtml(gift.code) + "</code>\nAmount: " + RUPEE + Number(gift.amount).toFixed(2) + "\nReferrals: " + referrals;
    await bot.api.sendMessage(settings.channelId, channelMessage, { parse_mode: "HTML" }).catch(function(error) { console.error("Gift code channel notification failed:", error.message); });
  }
  return { gift: gift, user: updatedUser, referrals: referrals, amount: Number(gift.amount) || 0 };
}

const taskSubmissionSchema = new mongoose.Schema({
  submissionId: { type: String, required: true, unique: true },
  userId: { type: Number, required: true },
  userName: { type: String, default: "" },
  username: { type: String, default: "" },
  verifiedTelegramUserId: { type: Number, default: null },
  taskId: { type: String, required: true },
  taskTitle: { type: String, required: true },
  reward: { type: Number, required: true },
  bulkThreshold: { type: Number, default: 0 },
  bulkReward: { type: Number, default: 0 },
  proofKey: { type: String, default: undefined },
  batchId: { type: String, default: "" },
  approvedCount: { type: Number, default: 0 },
  approvedBy: { type: String, default: "" },
  approvedAt: { type: Date, default: null },
  photoFileId: { type: String, required: true },
  status: { type: String, default: "Pending" },
  createdAt: { type: Date, default: Date.now }
});
taskSubmissionSchema.index({ taskId: 1, userId: 1, proofKey: 1 }, { unique: true, partialFilterExpression: { proofKey: { $type: "string" }, status: { $in: ["Pending", "Approved"] } } });
const TaskSubmission = mongoose.models.TaskSubmission || mongoose.model("TaskSubmission", taskSubmissionSchema);

async function createTaskSubmissionRecord(values, task, proofKey) {
  var key = proofKey || undefined;
  if (key) {
    var priorSubmissions = await TaskSubmission.find({ taskId: task.taskId, userId: values.userId, status: { $in: ["Pending", "Approved"] } }).select("proofKey photoFileId").lean();
    var duplicate = priorSubmissions.some(function(existing) {
      if (existing.proofKey === key) return true;
      var storedValue = String(existing.photoFileId || "");
      var isReferral = /^REFER:\s*/i.test(storedValue);
      if (isReferral) storedValue = storedValue.replace(/^REFER:\s*/i, "");
      return normalizeTaskProofKey(storedValue, isReferral ? "referral" : "photo") === key;
    });
    if (duplicate) return null;
  }
  try {
    return await TaskSubmission.create(Object.assign({}, values, taskSubmissionRewardSnapshot(task), key ? { proofKey: key } : {}));
  } catch (error) {
    if (error && error.code === 11000 && key) return null;
    throw error;
  }
}

const withdrawalSchema = new mongoose.Schema({
  withdrawalId: { type: String, required: true, unique: true },
  userId: { type: Number, required: true },
  userWithdrawalCount: { type: Number, default: 1 },
  amount: { type: Number, required: true, min: 1 },
  method: { type: String, required: true },
  details: { type: String, required: true },
  status: { type: String, default: "Pending" },
  isGateway: { type: Boolean, default: false },
  gatewayName: { type: String, default: "" },
  gatewayResponse: { type: String, default: "" },
  txnNumber: { type: String, default: "" },
  paymentRef: { type: String, default: "" },
  taxPercent: { type: Number, default: 0 },
  taxAmount: { type: Number, default: 0 },
  netAmount: { type: Number, default: 0 },
  oldBalance: { type: Number, default: 0 },
  newBalance: { type: Number, default: 0 },
  userMessageId: { type: Number, default: null },
  userChatId: { type: Number, default: null },
  payoutChannelId: { type: String, default: "" },
  payoutMessageId: { type: Number, default: null },
  approvedBy: { type: String, default: "" },
  approvedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now }
});
const Withdrawal = mongoose.models.Withdrawal || mongoose.model("Withdrawal", withdrawalSchema);

const balanceHistorySchema = new mongoose.Schema({
  userId: { type: Number, required: true },
  action: { type: String, required: true },
  amount: { type: Number, required: true },
  createdAt: { type: Date, default: Date.now }
});
const BalanceHistory = mongoose.models.BalanceHistory || mongoose.model("BalanceHistory", balanceHistorySchema);

const miniAppNotificationSchema = new mongoose.Schema({
  userId: { type: Number, required: true, index: true },
  type: { type: String, default: "balance" },
  title: { type: String, default: "Balance received" },
  message: { type: String, default: "" },
  amount: { type: Number, default: 0 },
  sourceId: { type: String, default: "" },
  createdAt: { type: Date, default: Date.now }
});
miniAppNotificationSchema.index({ userId: 1, createdAt: -1 });
const MiniAppNotification = mongoose.models.MiniAppNotification || mongoose.model("MiniAppNotification", miniAppNotificationSchema);

const miniAppNotificationStateSchema = new mongoose.Schema({
  userId: { type: Number, required: true, unique: true },
  readIds: { type: [String], default: [] },
  dismissedIds: { type: [String], default: [] },
  updatedAt: { type: Date, default: Date.now }
});
const MiniAppNotificationState = mongoose.models.MiniAppNotificationState || mongoose.model("MiniAppNotificationState", miniAppNotificationStateSchema);

async function storeMiniAppBroadcastNotifications(recipientIds, broadcastId, rawMessage, messageType) {
  try {
    var recipients = Array.from(new Set((recipientIds || []).map(Number).filter(function(id) { return Number.isSafeInteger(id) && id > 0; })));
    if (!recipients.length) return true;
    var cleanMessage = stripMiniAppNotificationMarkup(rawMessage || "");
    if (!cleanMessage) cleanMessage = messageType === "forward" ? "A new message was shared from the bot." : "A new " + String(messageType || "") + " announcement was sent by the bot.";
    var createdAt = new Date();
    for (var i = 0; i < recipients.length; i += 400) {
      var batch = recipients.slice(i, i + 400).map(function(uid) {
        return { userId: uid, type: "broadcast", title: "Bot announcement", message: cleanMessage.slice(0, 4000), amount: 0, sourceId: String(broadcastId), createdAt: createdAt };
      });
      await MiniAppNotification.insertMany(batch, { ordered: false });
    }
    return true;
  } catch (e) {
    console.error("Store Mini App broadcast notifications:", e.message);
    return false;
  }
}

const adminLogSchema = new mongoose.Schema({
  adminId: { type: Number, required: true },
  adminName: { type: String, default: "" },
  action: { type: String, required: true },
  details: { type: String, default: "" },
  amount: { type: Number, default: 0 },
  targetUserId: { type: Number, default: null },
  createdAt: { type: Date, default: Date.now }
});
const AdminLog = mongoose.models.AdminLog || mongoose.model("AdminLog", adminLogSchema);

const upiPaymentSchema = new mongoose.Schema({
  orderId: { type: String, required: true, unique: true },
  userId: { type: Number, required: true },
  amount: { type: Number, required: true },
  utr: { type: String, default: "" },
  proofFileId: { type: String, default: "" },
  upiId: { type: String, required: true },
  status: { type: String, default: "Pending" },
  source: { type: String, default: "bot" },
  verifiedAt: { type: Date, default: null },
  approvedBy: { type: String, default: "" },
  rejectionReason: { type: String, default: "" },
  createdAt: { type: Date, default: Date.now }
});
const UPIPayment = mongoose.models.UPIPayment || mongoose.model("UPIPayment", upiPaymentSchema);

// Mini App "Add Fund" requests (linked 1:1 with UPIPayment via requestId === orderId)
const addFundSchema = new mongoose.Schema({
  requestId: { type: String, required: true, unique: true },
  orderId: { type: String, default: "" },
  userId: { type: Number, required: true },
  userName: { type: String, default: "" },
  amount: { type: Number, required: true },
  method: { type: String, default: "UPI" },
  methodKey: { type: String, default: "" },
  proofFileId: { type: String, default: "" },
  utr: { type: String, default: "" },
  status: { type: String, default: "Pending" },
  approvedBy: { type: String, default: "" },
  rejectionReason: { type: String, default: "" },
  approvedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now }
});
const AddFund = mongoose.models.AddFund || mongoose.model("AddFund", addFundSchema);

// Mini App device verification (see /miniapp/api/verify/*)
const verificationSchema = new mongoose.Schema({
  userId: { type: Number, required: true, unique: true },
  deviceHash: { type: String, default: "" },
  verified: { type: Boolean, default: false },
  reason: { type: String, default: "" },
  verifiedAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now }
});
const Verification = mongoose.models.Verification || mongoose.model("Verification", verificationSchema);

const channelSchema = new mongoose.Schema({
  channelId: { type: String, required: true, unique: true },
  inviteLink: { type: String, required: true },
  displayName: { type: String, default: "" },
  isActive: { type: Boolean, default: true },
  isHidden: { type: Boolean, default: false },
  order: { type: Number, default: 0 },
  addedAt: { type: Date, default: Date.now }
});
const Channel = mongoose.models.Channel || mongoose.model("Channel", channelSchema);

const socialLinkSchema = new mongoose.Schema({
  name: { type: String, required: true },
  link: { type: String, required: true },
  addedAt: { type: Date, default: Date.now }
});
const SocialLink = mongoose.models.SocialLink || mongoose.model("SocialLink", socialLinkSchema);

const configSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  value: { type: mongoose.Schema.Types.Mixed }
});
const Config = mongoose.models.Config || mongoose.model("Config", configSchema);

// Owner-only Telegram MTProto account manager data. Sensitive values are
// encrypted before they are written to MongoDB (see encryptTgSecret below).
const tgApiConfigSchema = new mongoose.Schema({
  adminId: { type: Number, required: true, unique: true },
  apiId: { type: Number, required: true },
  apiHashEncrypted: { type: String, required: true },
  updatedAt: { type: Date, default: Date.now }
});
const TgApiConfig = mongoose.models.TgApiConfig || mongoose.model("TgApiConfig", tgApiConfigSchema);

const linkedTelegramAccountSchema = new mongoose.Schema({
  adminId: { type: Number, required: true, index: true },
  telegramUserId: { type: String, required: true },
  phone: { type: String, default: "" },
  username: { type: String, default: "" },
  firstName: { type: String, default: "" },
  sessionEncrypted: { type: String, required: true },
  isHidden: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});
linkedTelegramAccountSchema.index({ adminId: 1, telegramUserId: 1 }, { unique: true });
const LinkedTelegramAccount = mongoose.models.LinkedTelegramAccount || mongoose.model("LinkedTelegramAccount", linkedTelegramAccountSchema);

const gatewaySchema = new mongoose.Schema({
  name: { type: String, required: true, unique: true },
  url: { type: String, required: true },
  url_template: { type: String, default: "" },
  isActive: { type: Boolean, default: true },
  minAmount: { type: Number, default: 0 },
  maxAmount: { type: Number, default: 0 },
  taxPercent: { type: Number, default: 0 },
  taxSlabs: { type: Array, default: [] },
  payoutChannel: { type: String, default: "" },
  createdBy: { type: Number, default: null },
  updatedAt: { type: Date, default: Date.now },
  createdAt: { type: Date, default: Date.now }
});
const Gateway = mongoose.models.Gateway || mongoose.model("Gateway", gatewaySchema);

const autoUpiSchema = new mongoose.Schema({
  gatewayId: { type: String, required: true, unique: true },
  name: { type: String, required: true },
  apiUrl: { type: String, required: true },
  apiKey: { type: String, default: "" },
  method: { type: String, default: "GET" },
  status: { type: String, default: "active" },
  minAmount: { type: Number, default: 0 },
  maxAmount: { type: Number, default: 0 },
  taxPercent: { type: Number, default: 0 },
  taxSlabs: { type: Array, default: [] },
  payoutChannel: { type: String, default: "" },
  order: { type: Number, default: 0 },
  createdBy: { type: Number, default: null },
  createdAt: { type: Date, default: Date.now }
});
const AutoUpi = mongoose.models.AutoUpi || mongoose.model("AutoUpi", autoUpiSchema);

const autoBankSchema = new mongoose.Schema({
  gatewayId: { type: String, required: true, unique: true },
  name: { type: String, required: true },
  apiUrl: { type: String, required: true },
  method: { type: String, default: "GET" },
  status: { type: String, default: "active" },
  minAmount: { type: Number, default: 0 },
  maxAmount: { type: Number, default: 0 },
  taxPercent: { type: Number, default: 0 },
  taxSlabs: { type: Array, default: [] },
  payoutChannel: { type: String, default: "" },
  createdAt: { type: Date, default: Date.now }
});
const AutoBank = mongoose.models.AutoBank || mongoose.model("AutoBank", autoBankSchema);

const withdrawSettingsSchema = new mongoose.Schema({
  method: { type: String, required: true, unique: true },
  isActive: { type: Boolean, default: true },
  minAmount: { type: Number, default: 0 },
  maxAmount: { type: Number, default: 0 },
  taxPercent: { type: Number, default: 0 },
  taxSlabs: { type: Array, default: [] },
  dailyWithdrawalLimit: { type: Number, default: 0 },
  withdrawalCooldownMinutes: { type: Number, default: 0 },
  updatedAt: { type: Date, default: Date.now }
});
const WithdrawSettings = mongoose.models.WithdrawSettings || mongoose.model("WithdrawSettings", withdrawSettingsSchema);

const liveFundSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true, default: "main_fund" },
  totalFund: { type: Number, default: 0 },
  usedFund: { type: Number, default: 0 },
  isActive: { type: Boolean, default: false },
  updatedAt: { type: Date, default: Date.now }
});
const LiveFund = mongoose.models.LiveFund || mongoose.model("LiveFund", liveFundSchema);

const broadcastSchema = new mongoose.Schema({
  broadcastId: { type: String, required: true, unique: true },
  adminId: { type: Number, required: true },
  adminName: { type: String, default: "" },
  messageType: { type: String, default: "text" },
  content: { type: String, default: "" },
  fileId: { type: String, default: "" },
  sentCount: { type: Number, default: 0 },
  failedCount: { type: Number, default: 0 },
  totalCount: { type: Number, default: 0 },
  timeTaken: { type: Number, default: 0 },
  status: { type: String, default: "Pending" },
  notificationsStored: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now }
});
const Broadcast = mongoose.models.Broadcast || mongoose.model("Broadcast", broadcastSchema);

const newUserLogSchema = new mongoose.Schema({
  userId: { type: Number, required: true, unique: true },
  firstName: { type: String, default: "" },
  username: { type: String, default: "" },
  startTime: { type: Date, default: Date.now }
});
const NewUserLog = mongoose.models.NewUserLog || mongoose.model("NewUserLog", newUserLogSchema);

function canonicalTaskKeyboardLabel(label) {
  var text = String(label || "").trim();
  var standardTaskLabels = ["Task", "TASK", "BOT TASK", "📋 Task", "📋 TASK", "📋 BOT TASK", "Bot Task", "📋 Bot Task", toSmallCaps("Task"), toSmallCaps("Bot Task"), "📋 " + toSmallCaps("Task"), "📋 " + toSmallCaps("Bot Task")];
  return standardTaskLabels.indexOf(text) >= 0 ? "📋 " + toSmallCaps("Bot Task") : text;
}

function normalizeKeyboardButtonText(value) {
  return String(value || "").normalize("NFKC").replace(/[\u200B-\u200F\uFE0E\uFE0F]/g, "").replace(/\s+/g, " ").trim().toLocaleLowerCase();
}

function mainKeyboardButtonMatches(button, value) {
  if (!button || button.hidden) return false;
  var labels = [button.name, toSmallCapsDisplay(button.name)];
  if (button.key === "btn_tasks") {
    var taskLabel = canonicalTaskKeyboardLabel(button.name);
    labels.push(taskLabel, toSmallCapsDisplay(taskLabel));
  }
  var target = normalizeKeyboardButtonText(value);
  return labels.some(function(label) { return normalizeKeyboardButtonText(label) === target; });
}

const DEFAULT_KEYBOARD_LAYOUT = [
  { name: "📋 ʙᴏᴛ ᴛᴀꜱᴋ", key: "btn_tasks", row: 0, hidden: false, style: "" },
  { name: `💸 ${toSmallCaps("My Balance")}`, key: "btn_balance", row: 0, hidden: false, style: "" },
  { name: `🎁 ${toSmallCaps("Gift Code")}`, key: "btn_gift", row: 1, hidden: false, style: "" },
  { name: `⚡ ${toSmallCaps("Quick Pay")}`, key: "btn_quickpay", row: 1, hidden: false, style: "" },
  { name: `💳 ${toSmallCaps("Payout Method")}`, key: "btn_payout", row: 2, hidden: false, style: "" },
  { name: `🚀 ${toSmallCaps("Withdraw")}`, key: "btn_withdraw", row: 2, hidden: false, style: "" }
];

const DEFAULT_ADMIN_PANEL_LAYOUT = [
  { name: `👮 Add/Remove Admins Permission`, key: "adm_permissions", row: 0, hidden: false, style: "" },
  { name: `👑 Transfer Ownership`, key: "adm_transfer", row: 1, hidden: false, style: "" },
  { name: `💰 Set Tax Slabs`, key: "adm_tax_menu", row: 1, hidden: false, style: "" },
  { name: `👮 Manage Admins`, key: "adm_admins", row: 2, hidden: false, style: "" },
  { name: `🚫 Manage Ban Users`, key: "adm_manage_ban", row: 2, hidden: false, style: "" },
  { name: `🤖 Bot Status`, key: "adm_bot_status", row: 3, hidden: false, style: "" },
  { name: `🚫 Manage Ban Wallet`, key: "adm_manage_ban_wallet", row: 3, hidden: false, style: "" },
  { name: `💸 Withdraw Status`, key: "adm_wd_status", row: 4, hidden: false, style: "" },
  { name: `💳 Deposit`, key: "adm_deposit", row: 4, hidden: false, style: "" },
  { name: `➕ Add Balance`, key: "adm_add_bal", row: 4, hidden: false, style: "" },
  { name: `➖ Remove Balance`, key: "adm_rem_bal", row: 5, hidden: false, style: "" },
  { name: `⚡ Manage Your Channels`, key: "adm_manage_channels", row: 5, hidden: false, style: "" },
  { name: `⚠️ Reset Balance`, key: "adm_reset_all_bal", row: 6, hidden: false, style: "" },
  { name: `🎨 Customize Your Theme`, key: "adm_customize_theme", row: 6, hidden: false, style: "" },
  { name: `💬 Talk With User`, key: "adm_talk_user", row: 7, hidden: false, style: "" },
  { name: `📢 Broadcast`, key: "adm_broadcast", row: 7, hidden: false, style: "" },
  { name: `🔍 Find User Details`, key: "adm_find_user", row: 8, hidden: false, style: "" },
  { name: `📊 Status`, key: "adm_status", row: 8, hidden: false, style: "" },
  { name: `⚡ Quick Pay`, key: "adm_quick_pay", row: 9, hidden: false, style: "" },
  { name: `🚀 Withdrawal Step`, key: "adm_gateway_menu", row: 9, hidden: false, style: "" },
  { name: `🎁 Gift Codes`, key: "adm_create_gift", row: 10, hidden: false, style: "" },
  { name: `🔔 New User Notification`, key: "adm_user_notif", row: 11, hidden: false, style: "" },
  { name: `🎁 Manage Redeem Codes`, key: "adm_redeem", row: 11, hidden: false, style: "" },
  { name: `📧 Manage Amazon Codes`, key: "adm_amazon", row: 12, hidden: false, style: "" },
  { name: `📋 Manage Tasks`, key: "adm_tasks_manager", row: 12, hidden: false, style: "" },
  { name: `📢 User Update`, key: "adm_user_update", row: 13, hidden: false, style: "" },
  { name: `🚀 Recent Admin Actions`, key: "adm_recent_actions", row: 13, hidden: false, style: "" },
  { name: `🔄 Refresh Panel`, key: "admin", row: 14, hidden: false, style: "" }
];

const DEFAULT_BALANCE_TEXT = {
  welcome: `⭐ ${toSmallCaps("Welcome To Bot!")}`,
  footer: `❝ ${toSmallCaps("Built with security you can Trust.")}\n${toSmallCaps("Support that responds promptly")} ❞`
};

const DEFAULT_START_TEXT = {
  title: `💫 ${toSmallCaps("Welcome To Task Payment Bot!")}`,
  linkPrefix: `${toSmallCaps("How To Earn")} → `,
  linkClickable: `${toSmallCaps("Click Here")}`
};

const FONT_OPTIONS = [
  { key: "normal", name: "Normal", preview: "Admin Panel" },
  { key: "smallcaps", name: "Small Caps", preview: "ᴀᴅᴍɪɴ ᴘᴀɴᴇʟ" },
  { key: "capital_smallcaps", name: "Capital Small Caps", preview: "Aᴅᴍɪɴ Pᴀɴᴇʟ" },
  { key: "bold", name: "Bold", preview: "Admin Panel" },
  { key: "italic", name: "Italic", preview: "Admin Panel" },
  { key: "bold_italic", name: "Bold Italic", preview: "Admin Panel" },
  { key: "monospace", name: "Monospace", preview: "Admin Panel" },
  { key: "underline", name: "Underline", preview: "Admin Panel" },
  { key: "strike", name: "Strike", preview: "Admin Panel" },
  { key: "spoiler", name: "Spoiler", preview: "Admin Panel" }
];

async function preloadAllConfigs() {
  try {
    let allConfigs = await Config.find({}).lean();
    let newData = {};
    for (let conf of allConfigs) {
      newData[conf.key] = conf.value;
    }
    configCache.data = newData;
    configCache.loaded = true;
    configCache.lastLoad = Date.now();
    console.log(`Configs preloaded: ${allConfigs.length} keys`);
  } catch (e) {
    console.error("Config preload error:", e.message);
  }
}

async function getConfig(key, defaultValue) {
  if (configCache.data[key] !== undefined) {
    return configCache.data[key];
  }
  let conf = await Config.findOne({ key }).lean();
  let value = conf ? conf.value : defaultValue;
  configCache.data[key] = value;
  return value;
}

async function setConfig(key, value) {
  configCache.data[key] = value;
  await Config.findOneAndUpdate({ key }, { value }, { upsert: true });
}

async function isAdmin(userId) {
  try {
    if (Number(userId) === Number(MAIN_OWNER_ID)) return true;
    let ownerId = configCache.data["owner_id"] ?? await getConfig("owner_id", MAIN_OWNER_ID);
    if (Number(userId) === Number(ownerId)) return true;
    let botAdmin = await BotAdmin.findOne({ userId, isActive: true }).lean();
    if (botAdmin) return true;
    return false;
  } catch (e) { return false; }
}

async function isAdminDisabled(userId) {
  try {
    let botAdmin = await BotAdmin.findOne({ userId, isActive: false }).lean();
    return !!botAdmin;
  } catch (e) { return false; }
}

async function isOwner(userId) {
  let ownerId = configCache.data["owner_id"] ?? await getConfig("owner_id", MAIN_OWNER_ID);
  return Number(userId) === Number(ownerId) || Number(userId) === Number(MAIN_OWNER_ID);
}

async function isWhitelisted(userId) {
  try {
    let whitelist = await getConfig("quick_pay_whitelist", []);
    if (!Array.isArray(whitelist)) return false;
    return whitelist.map(Number).includes(Number(userId));
  } catch (e) { return false; }
}

async function getUser(userId) {
  return await User.findOneAndUpdate(
    { userId },
    { $setOnInsert: { walletId: userId.toString() } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
}

async function checkForceJoin(ctx) {
  let forceJoinEnabled = await getConfig("force_join_enabled", true);
  if (!forceJoinEnabled) return true;
  let userId = ctx.from.id;
  let isOwnerUser = await isOwner(userId);
  let isAdminUser = await isAdmin(userId);
  if (isOwnerUser || isAdminUser) return true;
  let channels = await Channel.find({ isActive: true, isHidden: { $ne: true } }).lean();
  if (!channels || channels.length === 0) return true;
  let bannedAllowed = await getConfig("banned_in_channel_allowed", true);
  let joinedChannels = [];
  let results = await Promise.allSettled(
    channels.map(ch =>
      ctx.api.getChatMember(ch.channelId, userId)
        .then(m => ({ ch, status: m.status }))
        .catch(() => ({ ch, status: "error" }))
    )
  );
  for (let r of results) {
    if (r.status !== "fulfilled") continue;
    let { ch, status } = r.value;
    if (status === "kicked") {
      if (bannedAllowed) continue;
      return false;
    }
    if (["left", "restricted"].includes(status)) {
      return false;
    }
    if (["member", "administrator", "creator"].includes(status)) {
      joinedChannels.push(ch.channelId);
    }
  }
  if (joinedChannels.length > 0) {
    await User.updateOne({ userId }, { joinedChannels });
  }
  return true;
}

async function getPayoutChannel(method = null) {
  let newCh = await getConfig("payout_channel", null);
  if (newCh && newCh !== "Not Set") return newCh;
  if (method) {
    let oldCh = await getConfig("payout_channel_" + method.toLowerCase(), null);
    if (oldCh && oldCh !== "Not Set") return oldCh;
  }
  for (let m of ["upi", "bank", "wallet", "amazon", "redeem"]) {
    let oldCh = await getConfig("payout_channel_" + m, null);
    if (oldCh && oldCh !== "Not Set") return oldCh;
  }
  return "Not Set";
}

async function getMethodPayoutChannel(method, methodObj) {
  if (methodObj && methodObj.payoutChannel && methodObj.payoutChannel !== "") return methodObj.payoutChannel;
  var specific = await getConfig("payout_channel_" + method.toLowerCase(), null);
  if (specific && specific !== "Not Set") return specific;
  return await getPayoutChannel(method);
}

async function logBalanceHistory(userId, action, amount) {
  try {
    var entry = await BalanceHistory.create({ userId, action, amount });
    if (Number(amount) > 0) {
      var cleanAction = String(action || "Balance updated").slice(0, 1000);
      var isAdminCredit = /admin.*(add|balance)|balance.*admin/i.test(cleanAction);
      await MiniAppNotification.create({
        userId: Number(userId), type: "balance",
        title: isAdminCredit ? "Balance added by Admin" : "Balance received",
        message: cleanAction, amount: Number(amount), createdAt: entry.createdAt || new Date()
      }).catch(function(err) { console.error("Mini App balance notification:", err.message); });
    }
  } catch (e) {
    console.error("logBalanceHistory:", e.message);
  }
}

async function logAdminAction(adminId, adminName, action, details = "", amount = 0, targetUserId = null) {
  try {
    await AdminLog.create({ adminId, adminName, action, details, amount, targetUserId });
  } catch (e) {
    console.error("logAdminAction:", e.message);
  }
}

async function buildKeyboardFromLayout(userId) {
  var userPref = await UserPreference.findOne({ userId: userId }).lean();
  var layout;
  if (userPref && userPref.keyboardLayout && userPref.keyboardLayout.length > 0) layout = userPref.keyboardLayout;
  else {
    var freshConfig = await Config.findOne({ key: "keyboard_layout" }).lean();
    layout = (freshConfig && freshConfig.value) ? freshConfig.value : DEFAULT_KEYBOARD_LAYOUT;
    configCache.data["keyboard_layout"] = layout;
  }
  var keyboardRows = [];
  var maxRow = layout.length > 0 ? Math.max.apply(null, layout.map(function(b) { return b.row; })) : 0;
  for (var r = 0; r <= maxRow; r++) {
    var rowButtons = layout.filter(function(b) { return b.row === r && !b.hidden; });
    if (rowButtons.length > 0) {
      var row = rowButtons.map(function(btn) {
        var label = btn.key === "btn_tasks" ? canonicalTaskKeyboardLabel(btn.name) : btn.name;
        var b = { text: label };
        if (btn.style && ["primary", "success", "danger"].indexOf(btn.style) >= 0) b.style = btn.style;
        return b;
      });
      keyboardRows.push(row);
    }
  }
  if (keyboardRows.length === 0) keyboardRows = [[{ text: `💸 ${toSmallCaps("My Balance")}` }]];
  return { keyboard: keyboardRows, resize_keyboard: true, is_persistent: false, one_time_keyboard: false };
}

async function restoreMainKeyboard(ctx, userId) {
  try {
    var keyboard = await buildKeyboardFromLayout(userId);
    await ctx.reply("\u2063", { reply_markup: keyboard });
  } catch (e) {
    console.error("restoreMainKeyboard:", e.message);
  }
}

async function getCurrentKeyboardLayoutForUser(userId) {
  let userPref = await UserPreference.findOne({ userId }).lean();
  if (userPref && userPref.keyboardLayout && userPref.keyboardLayout.length > 0) {
    return userPref.keyboardLayout;
  }
  return configCache.data["keyboard_layout"] || DEFAULT_KEYBOARD_LAYOUT;
}

async function saveUserKeyboard(userId, layout) {
  await UserPreference.findOneAndUpdate(
    { userId },
    { keyboardLayout: layout, updatedAt: new Date() },
    { upsert: true }
  );
}

async function buildStyledKb(buttons) {
  return { inline_keyboard: buttons };
}

async function getActiveKeyboardLayout() {
  let layout = configCache.data["keyboard_layout"] || DEFAULT_KEYBOARD_LAYOUT;
  return layout.filter(b => !b.hidden);
}

async function getActiveAdminPanelLayout() {
  let layout = stripTestStyleAdminButton(configCache.data["admin_panel_layout"] || DEFAULT_ADMIN_PANEL_LAYOUT);
  return layout.filter(b => !b.hidden);
}

async function getUserFont(userId) {
  let pref = await UserPreference.findOne({ userId }).lean();
  return (pref && pref.fontPreference) ? pref.fontPreference : "normal";
}

async function sendUnknownCommand(ctx) {
  try {
    let active = await getConfig("unknown_command_active", false);
    if (!active) return;
    let text = await getConfig("unknown_command_text", "I didn't understand that.\n\nPlease /start the bot again.");
    let plainText = String(text).replace(/<[^>]*>/g, "");
    return ctx.reply(plainText, {
      link_preview_options: { is_disabled: true }
    }).catch(() => { });
  } catch (e) { }
}

async function animateProcessing(ctx, messageId, chatId, durationMs = 30000) {
  let frame = 0;
  const startTime = Date.now();
  const interval = setInterval(async () => {
    if (Date.now() - startTime > durationMs) {
      clearInterval(interval);
      return;
    }
    try {
      await bot.api.editMessageText(chatId, messageId,
        `⏳ ${toSmallCaps("Processing")} ${buildProcessingDots(frame)}`,
        { parse_mode: "HTML" }
      );
    } catch (e) { }
    frame++;
  }, 400);
  return interval;
}

async function notifyPayoutFailure(bot, channels, userId, amount, payoutAmount, method, gatewayName, reason) {
  var channelIds = Array.isArray(channels) ? channels : [channels];
  var cleanChannels = Array.from(new Set(channelIds.filter(function(id) { return id && id !== "Not Set"; }).map(String)));
  if (!cleanChannels.length) return;
  var errorText = String(reason || "Payout failed").replace(/[\r\n]+/g, " ").slice(0, 400);
  var message = "❌ <b>Withdrawal Payout Failed</b> ❌\n\n" +
    "👤 User: <code>" + escapeHtml(userId) + "</code>\n" +
    "💸 Amount: " + RUPEE + Number(amount || 0).toFixed(2) + " INR" +
    (payoutAmount == null ? "" : " (Net: " + RUPEE + Number(payoutAmount || 0).toFixed(2) + ")") + "\n" +
    "🏦 Method: " + escapeHtml(method || "Gateway") + "\n" +
    "⚙️ Gateway: " + escapeHtml(gatewayName || "Unknown") + "\n" +
    "🕒 Time: " + escapeHtml(formatDateTime(new Date())) + "\n" +
    "📝 Reason: " + escapeHtml(errorText);
  for (var i = 0; i < cleanChannels.length; i++) {
    try { await bot.api.sendMessage(cleanChannels[i], message, { parse_mode: "HTML" }); }
    catch (err) { console.error("Payout failure channel notification:", err && err.message || err); }
  }
}

async function processGatewayPayout(opts) {
  try {
    var bot = opts.bot;
    var userId = opts.userId;
    var amount = opts.amount;
    var payoutAmount = opts.payoutAmount;
    var gatewayInfo = opts.gatewayInfo;
    var wallet = opts.wallet;
    var channelList = opts.channelList || [];
    var urlTemplate = gatewayInfo.url_template || gatewayInfo.url || "";
    var finalUrl = urlTemplate
      .replace(/{wallet}/g, encodeURIComponent(wallet))
      .replace(/{number}/g, encodeURIComponent(wallet))
      .replace(/{amount}/g, encodeURIComponent(payoutAmount))
      .replace(/{userId}/g, encodeURIComponent(userId))
      .replace(/{orderId}/g, encodeURIComponent("WD" + Date.now()))
      .replace(/{txnId}/g, encodeURIComponent("TXN" + Date.now()))
      .replace(/{timestamp}/g, encodeURIComponent(Date.now()));
    var response, resData;
    try {
      response = await axios.get(finalUrl, { timeout: 30000 });
      try { resData = JSON.stringify(response.data); } catch (e) { resData = String(response.data); }
    } catch (apiErr) {
      var apiMsg = (apiErr.response && apiErr.response.data && apiErr.response.data.message) || apiErr.message || 'Gateway request failed';
      await notifyPayoutFailure(bot, channelList, userId, amount, payoutAmount, "Gateway", gatewayInfo.name, apiMsg);
      return { status: 'error', message: apiMsg };
    }
    var isSuccess = false;
    var txnNumber = null;
    try {
      var data = response.data;
      var jsonData = null;
      if (typeof data === 'string') { try { jsonData = JSON.parse(data); } catch (e) { } }
      else if (data && typeof data === 'object') jsonData = data;
      if (jsonData) {
        isSuccess = jsonData.status === 'success' || jsonData.status === 'Success' || jsonData.success === true || jsonData.code === 200 || jsonData.status === 'ok';
        txnNumber = jsonData.txn_id || jsonData.txnNumber || jsonData.transaction_id || jsonData.txnId || jsonData.orderId || null;
      }
      if (!isSuccess && resData) {
        if (/failed|error|declined|invalid|insufficient/i.test(resData)) isSuccess = false;
        else if (/success|completed|done|paid|processed|ok/i.test(resData)) isSuccess = true;
      }
    } catch (parseErr) { }
    if (!isSuccess) {
      var errMsg = 'Gateway declined';
      if (response.data && response.data.message) errMsg = response.data.message;
      else if (resData && resData.length < 100) errMsg = resData;
      await notifyPayoutFailure(bot, channelList, userId, amount, payoutAmount, "Gateway", gatewayInfo.name, errMsg);
      return { status: 'failed', message: errMsg, rawResponse: resData ? resData.substring(0, 300) : '' };
    }
    var user = await User.findOne({ userId: userId });
    if (!user) {
      await notifyPayoutFailure(bot, channelList, userId, amount, payoutAmount, "Gateway", gatewayInfo.name, "User not found after gateway success");
      return { status: 'error', message: 'User not found' };
    }
    var maskedWallet = halfMaskWallet(wallet);
    var cleanResponse = removeUPIFieldsFromResponse(resData);
    var now = new Date();
    var msg = "\u2705 New Withdrawal Processed \u2705\n\n" +
      "\uD83D\uDFE2 User : " + userId + "\n" +
      "\u270C\uFE0FOld Balance :- " + RUPEE + (user.balance + amount).toFixed(2) + "\n" +
      "\u270C\uFE0FRemaining Balance :- " + RUPEE + user.balance.toFixed(2) + "\n\n" +
      "\uD83D\uDE80Amount : " + RUPEE + payoutAmount.toFixed(2) + " INR ( " + RUPEE + (amount - payoutAmount).toFixed(2) + " Tax )\n" +
      "\u26D4 Address : " + maskedWallet + "\n" +
      "\uD83D\uDCB3 Payment Ref : " + (txnNumber || generateTxnNumber()) + "\n\n" +
      "\uD83D\uDD52 Time : " + formatDateTime(now) + "\n\n" +
      "\uD83D\uDCA1 Bot : @" + (bot.botInfo ? bot.botInfo.username : "Bot") + "\n\n" +
      "\u26A0\uFE0FGateway Response :- " + cleanResponse;
    for (var i = 0; i < channelList.length; i++) {
      if (channelList[i]) try { await bot.api.sendMessage(channelList[i], msg, { parse_mode: "HTML" }).catch(function() { }); } catch (e) { }
    }
    return { status: 'success', txnNumber: txnNumber || generateTxnNumber(), rawResponse: resData };
  } catch (e) {
    await notifyPayoutFailure(opts.bot, opts.channelList || [], opts.userId, opts.amount, opts.payoutAmount, "Gateway", opts.gatewayInfo && opts.gatewayInfo.name, e.message);
    return { status: 'error', message: e.message };
  }
}

async function processAutoUpiPayout(opts) {
  try {
    var bot = opts.bot;
    var userId = opts.userId;
    var amount = opts.amount;
    var payoutAmount = opts.payoutAmount;
    var gateway = opts.gateway;
    var upiId = opts.upiId;
    var apiUrl = gateway.apiUrl || "";
    var method = (gateway.method || "GET").toUpperCase();
    var token = gateway.apiKey || "";
    var finalUrl = apiUrl;
    if (finalUrl.indexOf("{upi_id}") >= 0 || finalUrl.indexOf("{upi}") >= 0 || finalUrl.indexOf("{amount}") >= 0) {
      finalUrl = finalUrl.replace(/{upi_id}/g, encodeURIComponent(upiId)).replace(/{upi}/g, encodeURIComponent(upiId)).replace(/{amount}/g, payoutAmount).replace(/{token}/g, token);
      if (token && finalUrl.indexOf("token=") < 0 && finalUrl.indexOf(token) < 0) finalUrl += (finalUrl.indexOf("?") >= 0 ? "&" : "?") + "token=" + encodeURIComponent(token);
    } else {
      finalUrl = apiUrl + (apiUrl.indexOf("?") >= 0 ? "&" : "?") + (token ? "token=" + encodeURIComponent(token) + "&" : "") + "upi=" + encodeURIComponent(upiId) + "&amount=" + payoutAmount + "&order_id=AUTO" + Date.now();
    }
    var response, resData;
    try {
      response = await axios({ method: method, url: finalUrl, timeout: 30000 });
      try { resData = JSON.stringify(response.data); } catch (e) { resData = String(response.data); }
    } catch (apiErr) {
      var apiMsg2 = (apiErr.response && apiErr.response.data && apiErr.response.data.message) || apiErr.message;
      var failChannel = await getMethodPayoutChannel("auto_upi", gateway);
      await notifyPayoutFailure(bot, failChannel, userId, amount, payoutAmount, "Auto UPI", gateway.name, apiMsg2);
      return { status: 'error', message: apiMsg2 };
    }
    var isSuccess = false, txnId = null;
    try {
      var data = response.data;
      if (typeof data === 'string') { try { data = JSON.parse(data); } catch (e) { } }
      if (data && typeof data === 'object') {
        isSuccess = data.status === 'success' || data.status === 'Success' || data.success === true;
        txnId = data.txn_id || data.transaction_id || data.order_id || null;
      }
      if (!isSuccess && resData && /success|completed|done|paid/i.test(resData)) isSuccess = true;
    } catch (e) { }
    if (!isSuccess) {
      var declineMessage = (response.data && response.data.message) || 'Gateway declined';
      var failChannel = await getMethodPayoutChannel("auto_upi", gateway);
      await notifyPayoutFailure(bot, failChannel, userId, amount, payoutAmount, "Auto UPI", gateway.name, declineMessage);
      return { status: 'failed', message: declineMessage, rawResponse: resData ? resData.substring(0, 300) : '' };
    }
    var user = await User.findOne({ userId: userId });
    if (!user) {
      var failChannel = await getMethodPayoutChannel("auto_upi", gateway);
      await notifyPayoutFailure(bot, failChannel, userId, amount, payoutAmount, "Auto UPI", gateway.name, "User not found after gateway success");
      return { status: 'error', message: 'User not found' };
    }
    var maskedUPI = halfMaskUPI(upiId);
    var cleanResponse = removeUPIFieldsFromResponse(resData);
    var now = new Date();
    var msg = "\u2705 New Auto UPI Withdrawal \u2705\n\n" +
      "\uD83D\uDFE2 User : " + userId + "\n" +
      "\u270C\uFE0FOld Balance :- " + RUPEE + (user.balance + amount).toFixed(2) + "\n" +
      "\u270C\uFE0FRemaining Balance :- " + RUPEE + user.balance.toFixed(2) + "\n\n" +
      "\uD83D\uDE80Amount : " + RUPEE + payoutAmount.toFixed(2) + " INR ( " + RUPEE + (amount - payoutAmount).toFixed(2) + " Tax )\n" +
      "\u26D4 Address : " + maskedUPI + "\n" +
      "\uD83D\uDCB3 Payment Ref : " + (txnId || generateTxnNumber()) + "\n\n" +
      "\uD83D\uDD52 Time : " + formatDateTime(now) + "\n\n" +
      "\uD83D\uDCA1 Bot : @" + (bot.botInfo ? bot.botInfo.username : "Bot") + "\n\n" +
      "\u26A0\uFE0FGateway Response :- " + cleanResponse;
    var payoutChannel = await getMethodPayoutChannel("auto_upi", gateway);
    if (payoutChannel && payoutChannel !== "Not Set") {
      try { await bot.api.sendMessage(payoutChannel, msg, { parse_mode: "HTML" }).catch(function() { }); } catch (e) { }
    }
    return { status: 'success', txnNumber: txnId || generateTxnNumber(), rawResponse: resData };
  } catch (e) {
    var failChannel = await getMethodPayoutChannel("auto_upi", opts.gateway || {});
    await notifyPayoutFailure(opts.bot, failChannel, opts.userId, opts.amount, opts.payoutAmount, "Auto UPI", opts.gateway && opts.gateway.name, e.message);
    return { status: 'error', message: e.message };
  }
}

async function processAutoBankPayout(opts) {
  try {
    var bot = opts.bot;
    var userId = opts.userId;
    var amount = opts.amount;
    var payoutAmount = opts.payoutAmount;
    var gateway = opts.gateway;
    var bankAccNo = opts.bankAccNo;
    var bankIfsc = opts.bankIfsc;
    var finalUrl = gateway.apiUrl
      .replace(/{account}/g, encodeURIComponent(bankAccNo))
      .replace(/{acc_no}/g, encodeURIComponent(bankAccNo))
      .replace(/{ifsc}/g, encodeURIComponent(bankIfsc))
      .replace(/{amount}/g, payoutAmount)
      .replace(/{comment}/g, encodeURIComponent("WD" + Date.now()))
      .replace(/{userId}/g, userId);
    var response, resData;
    try {
      response = await axios({ method: (gateway.method || "GET").toUpperCase(), url: finalUrl, timeout: 30000 });
      try { resData = JSON.stringify(response.data); } catch (e) { resData = String(response.data); }
    } catch (apiErr) {
      var apiMsg3 = (apiErr.response && apiErr.response.data && apiErr.response.data.message) || apiErr.message;
      var failChannel = await getMethodPayoutChannel("auto_bank", gateway);
      await notifyPayoutFailure(bot, failChannel, userId, amount, payoutAmount, "Auto Bank", gateway.name, apiMsg3);
      return { status: 'error', message: apiMsg3 };
    }
    var isSuccess = false, txnId = null;
    try {
      var data = response.data;
      if (typeof data === 'string') { try { data = JSON.parse(data); } catch (e) { } }
      if (data && typeof data === 'object') {
        isSuccess = data.status === 'success' || data.status === 'Success' || data.success === true;
        txnId = data.txn_id || data.transaction_id || data.order_id || null;
      }
      if (!isSuccess && resData && /success|completed|done|paid/i.test(resData)) isSuccess = true;
    } catch (e) { }
    if (!isSuccess) {
      var declineMessage = (response.data && response.data.message) || 'Gateway declined';
      var failChannel = await getMethodPayoutChannel("auto_bank", gateway);
      await notifyPayoutFailure(bot, failChannel, userId, amount, payoutAmount, "Auto Bank", gateway.name, declineMessage);
      return { status: 'failed', message: declineMessage, rawResponse: resData ? resData.substring(0, 300) : '' };
    }
    var user = await User.findOne({ userId: userId });
    if (!user) {
      var failChannel = await getMethodPayoutChannel("auto_bank", gateway);
      await notifyPayoutFailure(bot, failChannel, userId, amount, payoutAmount, "Auto Bank", gateway.name, "User not found after gateway success");
      return { status: 'error', message: 'User not found' };
    }
    var maskedBank = halfMaskBank(bankAccNo);
    var cleanResponse = removeUPIFieldsFromResponse(resData);
    var now = new Date();
    var msg = "\u2705 New Auto Bank Withdrawal \u2705\n\n" +
      "\uD83D\uDFE2 User : " + userId + "\n" +
      "\u270C\uFE0FOld Balance :- " + RUPEE + (user.balance + amount).toFixed(2) + "\n" +
      "\u270C\uFE0FRemaining Balance :- " + RUPEE + user.balance.toFixed(2) + "\n\n" +
      "\uD83D\uDE80Amount : " + RUPEE + payoutAmount.toFixed(2) + " INR ( " + RUPEE + (amount - payoutAmount).toFixed(2) + " Tax )\n" +
      "\u26D4 Address : " + maskedBank + "\n" +
      "\uD83D\uDCB3 Payment Ref : " + (txnId || generateTxnNumber()) + "\n\n" +
      "\uD83D\uDD52 Time : " + formatDateTime(now) + "\n\n" +
      "\uD83D\uDCA1 Bot : @" + (bot.botInfo ? bot.botInfo.username : "Bot") + "\n\n" +
      "\u26A0\uFE0FGateway Response :- " + cleanResponse;
    var payoutChannel = await getMethodPayoutChannel("auto_bank", gateway);
    if (payoutChannel && payoutChannel !== "Not Set") {
      try { await bot.api.sendMessage(payoutChannel, msg, { parse_mode: "HTML" }).catch(function() { }); } catch (e) { }
    }
    return { status: 'success', txnNumber: txnId || generateTxnNumber(), rawResponse: resData };
  } catch (e) {
    var failChannel = await getMethodPayoutChannel("auto_bank", opts.gateway || {});
    await notifyPayoutFailure(opts.bot, failChannel, opts.userId, opts.amount, opts.payoutAmount, "Auto Bank", opts.gateway && opts.gateway.name, e.message);
    return { status: 'error', message: e.message };
  }
}

function encodeWithdrawalPolicyKey(policyKey) {
  return Buffer.from(String(policyKey || ""), "utf8").toString("base64url");
}

function decodeWithdrawalPolicyKey(token) {
  try { return Buffer.from(String(token || ""), "base64url").toString("utf8"); }
  catch (e) { return ""; }
}

function getIstDayBounds(date) {
  var parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(date || new Date());
  var values = {};
  parts.forEach(function(part) { values[part.type] = part.value; });
  var start = new Date(Date.UTC(Number(values.year), Number(values.month) - 1, Number(values.day)) - (330 * 60 * 1000));
  return { start: start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
}

function formatWithdrawalWait(minutes) {
  minutes = Math.max(1, Math.ceil(minutes));
  var days = Math.floor(minutes / 1440);
  var hours = Math.floor((minutes % 1440) / 60);
  var mins = minutes % 60;
  var pieces = [];
  if (days) pieces.push(days + "d");
  if (hours) pieces.push(hours + "h");
  if (mins || pieces.length === 0) pieces.push(mins + "m");
  return pieces.join(" ");
}

async function checkWithdrawalPolicy(userId, policyKey, recordMethod, displayMethod, now) {
  now = now || new Date();
  var settings = await WithdrawSettings.findOne({ method: policyKey }).lean();
  var dailyLimit = Math.floor(Number(settings && settings.dailyWithdrawalLimit) || 0);
  var cooldownMinutes = Math.max(0, Number(settings && settings.withdrawalCooldownMinutes) || 0);
  if (dailyLimit <= 0 && cooldownMinutes <= 0) return { allowed: true };
  var query = { userId: Number(userId), method: String(recordMethod) };
  if (dailyLimit > 0) {
    var bounds = getIstDayBounds(now);
    var todayCount = await Withdrawal.countDocuments(Object.assign({}, query, { createdAt: { $gte: bounds.start, $lt: bounds.end } }));
    if (todayCount >= dailyLimit) {
      return {
        allowed: false,
        message: "⛔ Daily " + displayMethod + " withdrawal limit reached (" + todayCount + "/" + dailyLimit + " used today). Try again after midnight IST."
      };
    }
  }
  if (cooldownMinutes > 0) {
    var previous = await Withdrawal.findOne(query).sort({ createdAt: -1 }).select({ createdAt: 1 }).lean();
    if (previous && previous.createdAt) {
      var remainingMinutes = cooldownMinutes - ((now.getTime() - new Date(previous.createdAt).getTime()) / 60000);
      if (remainingMinutes > 0) {
        return {
          allowed: false,
          message: "⏳ Please wait " + formatWithdrawalWait(remainingMinutes) + " before your next " + displayMethod + " withdrawal."
        };
      }
    }
  }
  return { allowed: true };
}

async function getWithdrawalPolicySettings(policyKey) {
  var settings = await WithdrawSettings.findOne({ method: policyKey }).lean();
  return settings || { method: policyKey, dailyWithdrawalLimit: 0, withdrawalCooldownMinutes: 0 };
}

function getWithdrawalPolicyBackTarget(policyKey) {
  if (["upi", "bank", "amazon", "redeem"].indexOf(policyKey) >= 0) return { text: "Back to " + policyKey.toUpperCase(), callback_data: "admwd_edit_" + policyKey, style: "primary" };
  if (policyKey.indexOf("gateway:") === 0) {
    var gatewayName = policyKey.slice("gateway:".length);
    return { text: "Back to Gateway", callback_data: "gw_edit_" + gatewayName, style: "primary" };
  }
  if (policyKey.indexOf("auto_upi:") === 0) return { text: "Back to Auto UPI", callback_data: "auto_upi_edit_" + policyKey.slice("auto_upi:".length), style: "primary" };
  if (policyKey.indexOf("auto_bank:") === 0) return { text: "Back to Auto Bank", callback_data: "auto_bank_view_" + policyKey.slice("auto_bank:".length), style: "primary" };
  return { text: "Back to Manage Withdraw", callback_data: "adm_manage_withdraw", style: "primary" };
}

async function getWithdrawalPolicySummary(policyKey) {
  var settings = await getWithdrawalPolicySettings(policyKey);
  var daily = Math.floor(Number(settings.dailyWithdrawalLimit) || 0);
  var gapHours = (Number(settings.withdrawalCooldownMinutes) || 0) / 60;
  return "Daily withdrawals: " + (daily > 0 ? daily + " per user (ON)" : "OFF") +
    "\nMinimum gap: " + (gapHours > 0 ? Number(gapHours.toFixed(2)) + " hour(s) (ON)" : "OFF");
}

function getWithdrawalPolicyButtons(policyKey, settings) {
  var token = encodeWithdrawalPolicyKey(policyKey);
  var daily = Math.floor(Number(settings && settings.dailyWithdrawalLimit) || 0);
  var gap = Number(settings && settings.withdrawalCooldownMinutes) || 0;
  var kb = new InlineKeyboard()
    .row({ text: daily > 0 ? "Set Daily Count (" + daily + ")" : "Set Daily Count", callback_data: "wdpol_daily_" + token, style: "primary" });
  if (daily > 0) kb.row({ text: "Turn Daily Limit OFF", callback_data: "wdpol_daily_off_" + token, style: "danger" });
  kb.row({ text: gap > 0 ? "Set Withdrawal Gap (" + Number((gap / 60).toFixed(2)) + "h)" : "Set Withdrawal Gap (hours)", callback_data: "wdpol_gap_" + token, style: "primary" });
  if (gap > 0) kb.row({ text: "Turn Withdrawal Gap OFF", callback_data: "wdpol_gap_off_" + token, style: "danger" });
  kb.row(getWithdrawalPolicyBackTarget(policyKey));
  return kb;
}

bot.callbackQuery(/^wdpol_daily_(?!off_)/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var token = ctx.callbackQuery.data.replace("wdpol_daily_", "");
  var policyKey = decodeWithdrawalPolicyKey(token);
  if (!policyKey) return ctx.answerCallbackQuery({ text: "Invalid policy", show_alert: true }).catch(() => { });
  userState[ctx.from.id] = "WDPOL_DAILY_" + token;
  await ctx.answerCallbackQuery().catch(() => { });
  await ctx.editMessageText("Set daily withdrawal count for this method.\n\nSend a whole number of withdrawals per user per IST day. Send 0 to turn it OFF.", {
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "wdpol_cancel_" + token, style: "danger" }]] }
  }).catch(() => { });
});

bot.callbackQuery(/^wdpol_gap_(?!off_)/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var token = ctx.callbackQuery.data.replace("wdpol_gap_", "");
  var policyKey = decodeWithdrawalPolicyKey(token);
  if (!policyKey) return ctx.answerCallbackQuery({ text: "Invalid policy", show_alert: true }).catch(() => { });
  userState[ctx.from.id] = "WDPOL_GAP_" + token;
  await ctx.answerCallbackQuery().catch(() => { });
  await ctx.editMessageText("Set the minimum time between withdrawals for this method.\n\nSend hours (decimals allowed; for example 1.5 = 1 hour 30 minutes). Send 0 to turn it OFF.", {
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "wdpol_cancel_" + token, style: "danger" }]] }
  }).catch(() => { });
});

bot.callbackQuery(/^wdpol_daily_off_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var key = decodeWithdrawalPolicyKey(ctx.callbackQuery.data.replace("wdpol_daily_off_", ""));
  if (!key) return ctx.answerCallbackQuery({ text: "Invalid policy", show_alert: true }).catch(() => { });
  await WithdrawSettings.updateOne({ method: key }, { $set: { dailyWithdrawalLimit: 0, updatedAt: new Date() } }, { upsert: true, setDefaultsOnInsert: true });
  await ctx.answerCallbackQuery({ text: "Daily limit OFF" }).catch(() => { });
  await ctx.editMessageText("<b>Withdrawal limits updated</b>\n\n" + escapeHtml(await getWithdrawalPolicySummary(key)), { parse_mode: "HTML", reply_markup: getWithdrawalPolicyButtons(key, await getWithdrawalPolicySettings(key)) }).catch(() => { });
});

bot.callbackQuery(/^wdpol_gap_off_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var key = decodeWithdrawalPolicyKey(ctx.callbackQuery.data.replace("wdpol_gap_off_", ""));
  if (!key) return ctx.answerCallbackQuery({ text: "Invalid policy", show_alert: true }).catch(() => { });
  await WithdrawSettings.updateOne({ method: key }, { $set: { withdrawalCooldownMinutes: 0, updatedAt: new Date() } }, { upsert: true, setDefaultsOnInsert: true });
  await ctx.answerCallbackQuery({ text: "Withdrawal gap OFF" }).catch(() => { });
  await ctx.editMessageText("<b>Withdrawal limits updated</b>\n\n" + escapeHtml(await getWithdrawalPolicySummary(key)), { parse_mode: "HTML", reply_markup: getWithdrawalPolicyButtons(key, await getWithdrawalPolicySettings(key)) }).catch(() => { });
});

bot.callbackQuery(/^wdpol_cancel_/, async (ctx) => {
  var token = ctx.callbackQuery.data.replace("wdpol_cancel_", "");
  var key = decodeWithdrawalPolicyKey(token);
  delete userState[ctx.from.id];
  await ctx.answerCallbackQuery({ text: "Cancelled" }).catch(() => { });
  if (!key) return;
  var summary = await getWithdrawalPolicySummary(key);
  await ctx.editMessageText("<b>Withdrawal policy setup cancelled</b>\n\n" + escapeHtml(summary), {
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: [[getWithdrawalPolicyBackTarget(key)]] }
  }).catch(() => { });
});

async function atomicWithdraw(userId, amount, taxAmount, method, details, txnNumber, paymentRef, isGateway, gatewayName, gatewayResponse) {
  var user = await User.findOne({ userId: userId });
  if (!user) return null;
  var oldBalance = user.balance;
  if (oldBalance < amount) return null;
  user.balance -= amount;
  user.withdrawnTotal = (user.withdrawnTotal || 0) + amount;
  await user.save();
  var newBalance = user.balance;
  var approvedCount = await Withdrawal.countDocuments({ userId: userId, status: "Approved" });
  var userWithdrawalCount = approvedCount + 1;
  var withdrawalId = Math.floor(100000 + Math.random() * 900000).toString();
  await Withdrawal.create({
    withdrawalId: withdrawalId,
    userId: userId,
    userWithdrawalCount: userWithdrawalCount,
    amount: amount,
    method: method,
    details: details,
    status: isGateway ? "Approved" : "Pending",
    isGateway: isGateway,
    gatewayName: gatewayName || "",
    gatewayResponse: gatewayResponse || "",
    txnNumber: txnNumber || "",
    paymentRef: paymentRef || "",
    taxAmount: taxAmount,
    netAmount: amount - taxAmount,
    oldBalance: oldBalance,
    newBalance: newBalance,
    approvedBy: isGateway ? "Auto" : "",
    approvedAt: isGateway ? new Date() : null
  });
  if (taxAmount > 0) {
    var ownerId = await getConfig("owner_id", MAIN_OWNER_ID);
    await User.findOneAndUpdate({ userId: ownerId }, { $inc: { balance: taxAmount } });
    await logBalanceHistory(ownerId, "Withdrawal Tax (" + method + ")", taxAmount);
  }
  await logBalanceHistory(userId, "Withdrawn via " + method, -amount);
  return { withdrawalId: withdrawalId, userWithdrawalCount: userWithdrawalCount, oldBalance: oldBalance, newBalance: newBalance };
}

bot.callbackQuery("adm_tax_menu", async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var text = "<b>\uD83D\uDCB0 Set Tax Slabs</b>\n\nSelect method to configure tax:";
  var kb = new InlineKeyboard();
  var gateways = await Gateway.find({}).lean();
  for (var i = 0; i < gateways.length; i++) kb.row({ text: "\uD83C\uDF10 " + gateways[i].name, callback_data: "tax_edit_gw_" + gateways[i].name, style: "primary" });
  var autoUpis = await AutoUpi.find({}).lean();
  for (var j = 0; j < autoUpis.length; j++) kb.row({ text: "\u26A1 " + autoUpis[j].name, callback_data: "tax_edit_upi_" + autoUpis[j].gatewayId, style: "primary" });
  var autoBanks = await AutoBank.find({}).lean();
  for (var k = 0; k < autoBanks.length; k++) kb.row({ text: "\uD83C\uDFE6 " + autoBanks[k].name, callback_data: "tax_edit_bank_" + autoBanks[k].gatewayId, style: "primary" });
  var methods = ["upi", "bank", "amazon", "redeem"];
  for (var m = 0; m < methods.length; m++) kb.row({ text: methods[m].toUpperCase(), callback_data: "tax_edit_manual_" + methods[m], style: "primary" });
  kb.row({ text: "Back to Admin", callback_data: "admin", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(function() { });
});

async function renderTaxSlabPage(ctx, slabs, type, identifier) {
  var bodyText = "";
  if (slabs.length === 0) bodyText = "\u274C No tax slabs added";
  else slabs.forEach(function(s, i) { bodyText += (i + 1) + ". " + RUPEE + s.min + " \u2192 " + RUPEE + s.max + " = " + RUPEE + s.tax + "\n"; });
  var text = "<b>\uD83D\uDCB0 Tax</b>\n\n<blockquote>" + bodyText + "</blockquote>";
  var kb = new InlineKeyboard();
  for (var i = 0; i < slabs.length; i++) {
    var s = slabs[i];
    kb.row(
      { text: RUPEE + s.min + "-" + RUPEE + s.max + " = " + RUPEE + s.tax, callback_data: "tax_view_" + type + "_" + identifier + "_" + i, style: "success" },
      { text: "\u270F\uFE0F", callback_data: "tax_edit_" + type + "_" + identifier + "_" + i, style: "primary" },
      { text: "\u274C", callback_data: "tax_del_" + type + "_" + identifier + "_" + i, style: "danger" }
    );
  }
  kb.row({ text: "\u2795 Add Tax", callback_data: "tax_add_" + type + "_" + identifier, style: "success" });
  kb.row({ text: "Back", callback_data: "adm_tax_menu", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(function() { });
}

async function getSlabsForType(type, identifier) {
  if (type === "gw") { var gw = await Gateway.findOne({ name: identifier }).lean(); return gw ? (gw.taxSlabs || []) : []; }
  if (type === "upi") { var gw2 = await AutoUpi.findOne({ gatewayId: identifier }).lean(); return gw2 ? (gw2.taxSlabs || []) : []; }
  if (type === "bank") { var gw3 = await AutoBank.findOne({ gatewayId: identifier }).lean(); return gw3 ? (gw3.taxSlabs || []) : []; }
  if (type === "manual") { var s = await WithdrawSettings.findOne({ method: identifier }).lean(); return s ? (s.taxSlabs || []) : []; }
  return [];
}

async function saveSlabsForType(type, identifier, slabs) {
  if (type === "gw") await Gateway.updateOne({ name: identifier }, { taxSlabs: slabs, updatedAt: new Date() });
  else if (type === "upi") await AutoUpi.updateOne({ gatewayId: identifier }, { taxSlabs: slabs });
  else if (type === "bank") await AutoBank.updateOne({ gatewayId: identifier }, { taxSlabs: slabs });
  else if (type === "manual") { var s = await WithdrawSettings.findOne({ method: identifier }); if (!s) await WithdrawSettings.create({ method: identifier, taxSlabs: slabs }); else { s.taxSlabs = slabs; s.updatedAt = new Date(); await s.save(); } }
}

bot.callbackQuery(/^tax_edit_gw_/, async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var name = ctx.callbackQuery.data.replace("tax_edit_gw_", "");
  var gw = await Gateway.findOne({ name: name }).lean();
  if (!gw) return;
  await renderTaxSlabPage(ctx, gw.taxSlabs || [], "gw", name);
});

bot.callbackQuery(/^tax_edit_upi_/, async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var gwId = ctx.callbackQuery.data.replace("tax_edit_upi_", "");
  var gw = await AutoUpi.findOne({ gatewayId: gwId }).lean();
  if (!gw) return;
  await renderTaxSlabPage(ctx, gw.taxSlabs || [], "upi", gwId);
});

bot.callbackQuery(/^tax_edit_bank_/, async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var gwId = ctx.callbackQuery.data.replace("tax_edit_bank_", "");
  var gw = await AutoBank.findOne({ gatewayId: gwId }).lean();
  if (!gw) return;
  await renderTaxSlabPage(ctx, gw.taxSlabs || [], "bank", gwId);
});

bot.callbackQuery(/^tax_edit_manual_/, async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var method = ctx.callbackQuery.data.replace("tax_edit_manual_", "");
  var s = await WithdrawSettings.findOne({ method: method }).lean();
  await renderTaxSlabPage(ctx, (s && s.taxSlabs) || [], "manual", method);
});

bot.callbackQuery(/^tax_add_/, async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var data = ctx.callbackQuery.data.replace("tax_add_", "");
  var parts = data.split("_");
  var type = parts[0];
  var identifier = parts.slice(1).join("_");
  userState[ctx.from.id] = "TAX_ADD_" + type + "_" + identifier;
  await ctx.editMessageText("<b>\uD83D\uDCB0 Add Tax</b>\n\nSend Your Tax:\n\nFormat: <code>min max tax</code>\nExample: <code>10 20 4</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "tax_edit_" + type + "_" + identifier, style: "danger" }]] } }).catch(function() { });
});

bot.callbackQuery(/^tax_edit_/, async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var data = ctx.callbackQuery.data.replace("tax_edit_", "");
  var parts = data.split("_");
  var type = parts[0];
  var idx = parseInt(parts[parts.length - 1], 10);
  var identifier = parts.slice(1, -1).join("_");
  var slabs = await getSlabsForType(type, identifier);
  if (!slabs[idx]) return;
  userState[ctx.from.id] = "TAX_EDIT_" + type + "_" + identifier + "_" + idx;
  await ctx.editMessageText("<b>\uD83D\uDCB0 Edit Tax</b>\n\nCurrent: " + RUPEE + slabs[idx].min + " \u2192 " + RUPEE + slabs[idx].max + " = " + RUPEE + slabs[idx].tax + "\n\nSend Your Tax:\n\nFormat: <code>min max tax</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "tax_edit_" + type + "_" + identifier, style: "danger" }]] } }).catch(function() { });
});

bot.callbackQuery(/^tax_del_/, async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var data = ctx.callbackQuery.data.replace("tax_del_", "");
  var parts = data.split("_");
  var type = parts[0];
  var idx = parseInt(parts[parts.length - 1], 10);
  var identifier = parts.slice(1, -1).join("_");
  var slabs = await getSlabsForType(type, identifier);
  if (!slabs[idx]) return;
  slabs.splice(idx, 1);
  await saveSlabsForType(type, identifier, slabs);
  await renderTaxSlabPage(ctx, slabs, type, identifier);
});

const STYLE_OPTIONS = [
  { key: "success", name: "\uD83D\uDFE2 Green", emoji: "\uD83D\uDFE2" },
  { key: "danger", name: "\uD83D\uDD34 Red", emoji: "\uD83D\uDD34" },
  { key: "primary", name: "\uD83D\uDD35 Blue", emoji: "\uD83D\uDD35" },
  { key: "", name: "\u26AA No Color", emoji: "\u26AA" }
];

bot.callbackQuery("adm_keyboard_custom", async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var layout = configCache.data["keyboard_layout"] || DEFAULT_KEYBOARD_LAYOUT;
  var text = "<b>\u2328\uFE0F Keyboard Buttons Customizing</b>\n\nManage reply-keyboard names, visibility, order, and Telegram-supported colors (blue, green, red, or no color). Inline buttons can be customized in the Inline Button Colors menu.";
  var kb = new InlineKeyboard();
  for (var i = 0; i < layout.length; i++) {
    var btn = layout[i];
    var icon = btn.hidden ? "\uD83D\uDE48" : "\uD83D\uDC41\uFE0F";
    var styleIcon = btn.style === "success" ? "\uD83D\uDFE2" : btn.style === "danger" ? "\uD83D\uDD34" : btn.style === "primary" ? "\uD83D\uDD35" : "\u26AA";
    var label = btn.name.substring(0, 20);
    kb.row(
      { text: label, callback_data: "kbc_view_" + btn.key, style: "primary" },
      { text: "\u270F\uFE0F", callback_data: "kbc_edit_" + btn.key, style: "primary" },
      { text: styleIcon, callback_data: "kbc_style_" + btn.key, style: btn.style === "success" ? "success" : btn.style === "danger" ? "danger" : "primary" },
      { text: icon, callback_data: "kbc_toggle_" + btn.key, style: btn.hidden ? "danger" : "success" }
    );
  }
  kb.row({ text: "Reset to Default", callback_data: "kbc_reset", style: "danger" });
  kb.row({ text: "Clear Colors on All Keyboard Buttons", callback_data: "kbc_clear_colors", style: "primary" });
  kb.row({ text: "Update All Users (No Message)", callback_data: "kbc_update_all", style: "success" });
  kb.row({ text: "Back to Theme", callback_data: "adm_customize_theme", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(function() { });
});

bot.callbackQuery(/^kbc_view_/, async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var btnKey = ctx.callbackQuery.data.replace("kbc_view_", "");
  var layout = configCache.data["keyboard_layout"] || DEFAULT_KEYBOARD_LAYOUT;
  var btn = layout.find(function(b) { return b.key === btnKey; });
  if (!btn) return ctx.answerCallbackQuery({ text: "Not found", show_alert: true }).catch(function() { });
  var text = "<b>Button Info</b>\n\n\uD83D\uDCDD Name: " + btn.name + "\n\uD83D\uDD11 Key: <code>" + btn.key + "</code>\n\uD83D\uDCCA Row: " + btn.row + "\n\uD83C\uDFA8 Style: " + (btn.style || "No Color") + "\n\uD83D\uDC41\uFE0F Status: " + (btn.hidden ? "\uD83D\uDD34 Hidden" : "\uD83D\uDFE2 Visible");
  var kb = new InlineKeyboard()
    .row({ text: "\u270F\uFE0F Edit Name", callback_data: "kbc_edit_" + btnKey, style: "primary" })
    .row({ text: "\uD83C\uDFA8 Change Color", callback_data: "kbc_style_" + btnKey, style: "primary" })
    .row({ text: btn.hidden ? "Show" : "Hide", callback_data: "kbc_toggle_" + btnKey, style: btn.hidden ? "success" : "danger" })
    .row({ text: "Move Up", callback_data: "kbc_up_" + btnKey, style: "primary" }, { text: "Move Down", callback_data: "kbc_down_" + btnKey, style: "primary" })
    .row({ text: "Back", callback_data: "adm_keyboard_custom", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(function() { });
});

bot.callbackQuery(/^kbc_edit_/, async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var btnKey = ctx.callbackQuery.data.replace("kbc_edit_", "");
  userState[ctx.from.id] = "KBC_EDIT_NAME_" + btnKey;
  var layout = configCache.data["keyboard_layout"] || DEFAULT_KEYBOARD_LAYOUT;
  var btn = layout.find(function(b) { return b.key === btnKey; });
  await ctx.editMessageText("\u270F\uFE0F <b>Edit Button Name</b>\n\n\uD83D\uDCCC Current: " + (btn ? btn.name : "") + "\n\n\uD83D\uDCDD Send new name:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_keyboard_custom", style: "danger" }]] } }).catch(function() { });
});

bot.callbackQuery(/^kbc_style_/, async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var btnKey = ctx.callbackQuery.data.replace("kbc_style_", "");
  var layout = configCache.data["keyboard_layout"] || DEFAULT_KEYBOARD_LAYOUT;
  var btn = layout.find(function(b) { return b.key === btnKey; });
  if (!btn) return;
  var kb = new InlineKeyboard();
  for (var i = 0; i < STYLE_OPTIONS.length; i++) {
    var opt = STYLE_OPTIONS[i];
    var check = btn.style === opt.key ? "\u2705 " : "";
    var style = opt.key === "success" ? "success" : opt.key === "danger" ? "danger" : "primary";
    kb.row({ text: check + opt.name, callback_data: "kbc_setstyle_" + btnKey + "_" + (opt.key || "none"), style: style });
  }
  kb.row({ text: "Back", callback_data: "adm_keyboard_custom", style: "primary" });
  await ctx.editMessageText("\uD83C\uDFA8 <b>Select Color for " + btn.name + "</b>", { reply_markup: kb, parse_mode: "HTML" }).catch(function() { });
});

bot.callbackQuery(/^kbc_setstyle_/, async function(ctx) {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(function() { });
  var data = ctx.callbackQuery.data.replace("kbc_setstyle_", "");
  var parts = data.split("_");
  var style = parts.pop();
  var btnKey = parts.join("_");
  var layout = configCache.data["keyboard_layout"] || DEFAULT_KEYBOARD_LAYOUT;
  var btn = layout.find(function(b) { return b.key === btnKey; });
  if (btn) {
    btn.style = style === "none" ? "" : style;
    configCache.data["keyboard_layout"] = layout;
    await setConfig("keyboard_layout", layout);
  }
  await ctx.answerCallbackQuery({ text: "\u2705 Color updated!" }).catch(function() { });
  await ctx.editMessageText("\u2705 Color updated! Use back to continue.", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_keyboard_custom", style: "primary" }]] } }).catch(function() { });
});

bot.callbackQuery(/^kbc_toggle_/, async function(ctx) {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(function() { });
  var btnKey = ctx.callbackQuery.data.replace("kbc_toggle_", "");
  var layout = configCache.data["keyboard_layout"] || DEFAULT_KEYBOARD_LAYOUT;
  var btn = layout.find(function(b) { return b.key === btnKey; });
  if (!btn) return;
  btn.hidden = !btn.hidden;
  configCache.data["keyboard_layout"] = layout;
  await setConfig("keyboard_layout", layout);
  await ctx.answerCallbackQuery({ text: btn.hidden ? "\uD83D\uDE48 Hidden" : "\uD83D\uDC41\uFE0F Visible" }).catch(function() { });
});

bot.callbackQuery(/^kbc_up_/, async function(ctx) {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(function() { });
  var btnKey = ctx.callbackQuery.data.replace("kbc_up_", "");
  var layout = configCache.data["keyboard_layout"] || DEFAULT_KEYBOARD_LAYOUT;
  var idx = layout.findIndex(function(b) { return b.key === btnKey; });
  if (idx > 0) { var temp = layout[idx].row; layout[idx].row = layout[idx - 1].row; layout[idx - 1].row = temp; configCache.data["keyboard_layout"] = layout; await setConfig("keyboard_layout", layout); }
  await ctx.answerCallbackQuery({ text: "\u2B06\uFE0F" }).catch(function() { });
});

bot.callbackQuery(/^kbc_down_/, async function(ctx) {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(function() { });
  var btnKey = ctx.callbackQuery.data.replace("kbc_down_", "");
  var layout = configCache.data["keyboard_layout"] || DEFAULT_KEYBOARD_LAYOUT;
  var idx = layout.findIndex(function(b) { return b.key === btnKey; });
  if (idx < layout.length - 1) { var temp = layout[idx].row; layout[idx].row = layout[idx + 1].row; layout[idx + 1].row = temp; configCache.data["keyboard_layout"] = layout; await setConfig("keyboard_layout", layout); }
  await ctx.answerCallbackQuery({ text: "\u2B07\uFE0F" }).catch(function() { });
});

bot.callbackQuery("kbc_reset", async function(ctx) {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(function() { });
  configCache.data["keyboard_layout"] = DEFAULT_KEYBOARD_LAYOUT;
  await setConfig("keyboard_layout", DEFAULT_KEYBOARD_LAYOUT);
  await setConfig("inline_button_styles", {});
  await setConfig("inline_button_colors_enabled", true);
  await UserPreference.updateMany({}, { $unset: { keyboardLayout: "" } });
  await ctx.answerCallbackQuery({ text: "Default keyboard restored for all users" }).catch(function() { });
  await ctx.editMessageText("✅ Default keyboard restored. Users see it on their next bot reply; no broadcast message was sent.", { reply_markup: { inline_keyboard: [[{ text: "Back to Keyboard Customization", callback_data: "adm_keyboard_custom", style: "primary" }]] } }).catch(function() { });
});
bot.callbackQuery("kbc_clear_colors", async function(ctx) {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(function() { });
  var layout = configCache.data["keyboard_layout"] || DEFAULT_KEYBOARD_LAYOUT;
  layout.forEach(function(button) { button.style = ""; });
  configCache.data["keyboard_layout"] = layout;
  await setConfig("keyboard_layout", layout);
  await UserPreference.updateMany({}, { $unset: { keyboardLayout: "" } });
  await ctx.answerCallbackQuery({ text: "All reply-keyboard colors cleared" }).catch(function() { });
  await ctx.editMessageText("⚪ All main keyboard button colors are cleared. The change applies on users' next bot reply without a broadcast.", { reply_markup: { inline_keyboard: [[{ text: "Back to Keyboard Customization", callback_data: "adm_keyboard_custom", style: "primary" }]] } }).catch(function() { });
});
bot.callbackQuery("kbc_update_all", async function(ctx) {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(function() { });
  await ctx.answerCallbackQuery().catch(function() { });
  await ctx.editMessageText("<b>Apply the current keyboard to all users?</b>\n\nThis clears per-user keyboard overrides. The new keyboard appears on each user's next bot reply. No broadcast or notification is sent.", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "✅ Confirm Update All", callback_data: "kbc_update_all_confirm", style: "success" }], [{ text: "Cancel", callback_data: "adm_keyboard_custom", style: "danger" }]] } }).catch(function() { });
});
bot.callbackQuery("kbc_update_all_confirm", async function(ctx) {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(function() { });
  var layout = configCache.data["keyboard_layout"] || DEFAULT_KEYBOARD_LAYOUT;
  await setConfig("keyboard_layout", layout);
  await UserPreference.updateMany({}, { $unset: { keyboardLayout: "" } });
  await ctx.answerCallbackQuery({ text: "Keyboard updated for all users" }).catch(function() { });
  await ctx.editMessageText("✅ Current keyboard saved for all users. It will appear on their next bot reply; no notification was sent.", { reply_markup: { inline_keyboard: [[{ text: "Back to Keyboard Customization", callback_data: "adm_keyboard_custom", style: "primary" }]] } }).catch(function() { });
});

function renderInlineColorIcon(style) {
  return style === "success" ? "🟢" : style === "danger" ? "🔴" : style === "primary" ? "🔵" : "⚪";
}

function getInlineColorSelection(styles, callbackData, buttonKey) {
  if (Object.prototype.hasOwnProperty.call(styles, buttonKey)) return styles[buttonKey];
  var legacy = {
    balance_statement: "balance_statement",
    wallet_statement: "balance_statement",
    live_fund: "live_fund",
    refresh_balance_only: "refresh_balance_only",
    wallet_refresh: "refresh_balance_only",
    check_join: "check_join",
    user_deposit: "deposit"
  }[callbackData];
  if (!legacy) {
    var legacyByButtonKey = {};
    legacyByButtonKey[inlineButtonColorKey("📊 " + toSmallCaps("Balance Statement"))] = "balance_statement";
    legacyByButtonKey[inlineButtonColorKey("💰 " + toSmallCaps("Live Fund"))] = "live_fund";
    legacyByButtonKey[inlineButtonColorKey("🔄 " + toSmallCaps("Refresh"))] = "refresh_balance_only";
    legacyByButtonKey[inlineButtonColorKey("💰 " + toSmallCaps("Deposit"))] = "deposit";
    legacyByButtonKey[inlineButtonColorKey("✅ Claim")] = "check_join";
    legacy = legacyByButtonKey[buttonKey];
  }
  return legacy && Object.prototype.hasOwnProperty.call(styles, legacy) ? styles[legacy] : "none";
}

async function renderInlineColorPage(ctx, page) {
  page = Math.max(0, Number.isInteger(Number(page)) ? Number(page) : 0);
  var catalog = await getConfig("inline_button_catalog", {});
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) catalog = {};
  var seedLabels = ["📊 " + toSmallCaps("Balance Statement"), "💰 " + toSmallCaps("Live Fund"), "🔄 " + toSmallCaps("Refresh"), "💰 " + toSmallCaps("Deposit"), "✅ Claim"];
  seedLabels.forEach(function(label) {
    var key = inlineButtonColorKey(label);
    if (!catalog[key]) catalog[key] = { label: label };
  });
  configCache.data["inline_button_catalog"] = catalog;
  await setConfig("inline_button_catalog", catalog);
  var styles = await getConfig("inline_button_styles", {});
  if (!styles || typeof styles !== "object" || Array.isArray(styles)) styles = {};
  var colorsEnabled = (await getConfig("inline_button_colors_enabled", true)) === true;
  var entries = Object.keys(catalog).map(function(key) {
    var value = catalog[key];
    return { key: key, label: String(value && value.label || value || "Inline button").slice(0, 80) };
  }).sort(function(a, b) { return a.label.localeCompare(b.label); });
  var perPage = 30;
  var totalPages = Math.max(1, Math.ceil(entries.length / perPage));
  if (page >= totalPages) page = totalPages - 1;
  var startIndex = page * perPage;
  var pageEntries = entries.slice(startIndex, startIndex + perPage);
  var text = "<b>🎨 Inline Button Colors</b>\n\nChoose a button to set its Telegram color. Unconfigured buttons keep their current default; choose No Color to remove it.\n\nAll inline colors: " + (colorsEnabled ? "🟢 ON" : "⚪ OFF") + "\nButtons found: " + entries.length + " · Page " + (page + 1) + "/" + totalPages;
  var kb = new InlineKeyboard();
  kb.row({ text: colorsEnabled ? "Turn All Colors OFF" : "Turn All Colors ON", callback_data: "ibc_toggle_all", style: colorsEnabled ? "danger" : "success" });
  pageEntries.forEach(function(entry) {
    var selection = getInlineColorSelection(styles, "", entry.key);
    var current = ["primary", "success", "danger"].indexOf(selection) >= 0 ? selection : "none";
    kb.row({ text: renderInlineColorIcon(current) + " " + entry.label, callback_data: "ibc_color_" + entry.key + "_" + page, style: current === "none" ? "primary" : current });
  });
  if (totalPages > 1) {
    var nav = [];
    if (page > 0) nav.push({ text: "⬅️ Previous", callback_data: "ibc_page_" + (page - 1), style: "primary" });
    if (page + 1 < totalPages) nav.push({ text: "Next ➡️", callback_data: "ibc_page_" + (page + 1), style: "primary" });
    if (nav.length) kb.row.apply(kb, nav);
  }
  kb.row({ text: "Back to Theme", callback_data: "adm_customize_theme", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(function() { });
}

bot.callbackQuery("adm_inline_colors", async function(ctx) {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(function() { });
  await ctx.answerCallbackQuery().catch(function() { });
  await renderInlineColorPage(ctx, 0);
});

bot.callbackQuery(/^ibc_page_\d+$/, async function(ctx) {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(function() { });
  var page = Number(ctx.callbackQuery.data.replace("ibc_page_", ""));
  await ctx.answerCallbackQuery().catch(function() { });
  await renderInlineColorPage(ctx, page);
});

bot.callbackQuery("ibc_toggle_all", async function(ctx) {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(function() { });
  var enabled = (await getConfig("inline_button_colors_enabled", true)) === true;
  await setConfig("inline_button_colors_enabled", !enabled);
  await ctx.answerCallbackQuery({ text: !enabled ? "All inline colors enabled" : "All inline colors turned off" }).catch(function() { });
  await renderInlineColorPage(ctx, 0);
});

bot.callbackQuery(/^ibc_color_[a-f0-9]{16}_\d+$/, async function(ctx) {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(function() { });
  var match = ctx.callbackQuery.data.match(/^ibc_color_([a-f0-9]{16})_(\d+)$/);
  var buttonKey = match[1];
  var page = Number(match[2]);
  var catalog = await getConfig("inline_button_catalog", {});
  var entry = catalog && catalog[buttonKey];
  if (!entry) return ctx.answerCallbackQuery({ text: "Button not found", show_alert: true }).catch(function() { });
  var styles = await getConfig("inline_button_styles", {});
  var current = getInlineColorSelection(styles || {}, "", buttonKey);
  var kb = new InlineKeyboard();
  [
    { key: "primary", name: "🔵 Blue" },
    { key: "success", name: "🟢 Green" },
    { key: "danger", name: "🔴 Red" },
    { key: "none", name: "⚪ No Color" }
  ].forEach(function(option) {
    kb.row({ text: (current === option.key ? "✅ " : "") + option.name, callback_data: "ibc_set_" + buttonKey + "_" + option.key + "_" + page, style: option.key === "none" ? "primary" : option.key });
  });
  kb.row({ text: "Back", callback_data: "ibc_page_" + page, style: "primary" });
  await ctx.answerCallbackQuery().catch(function() { });
  await ctx.editMessageText("🎨 <b>Color for " + escapeHtml(String(entry.label || "Inline button")) + "</b>\n\nTelegram supports blue, green, red, or no color.", { parse_mode: "HTML", reply_markup: kb }).catch(function() { });
});

bot.callbackQuery(/^ibc_set_[a-f0-9]{16}_(?:primary|success|danger|none)_\d+$/, async function(ctx) {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(function() { });
  var match = ctx.callbackQuery.data.match(/^ibc_set_([a-f0-9]{16})_(primary|success|danger|none)_(\d+)$/);
  var styles = await getConfig("inline_button_styles", {});
  if (!styles || typeof styles !== "object" || Array.isArray(styles)) styles = {};
  styles[match[1]] = match[2];
  await setConfig("inline_button_styles", styles);
  await ctx.answerCallbackQuery({ text: "Inline button color saved" }).catch(function() { });
  await renderInlineColorPage(ctx, Number(match[3]));
});

bot.callbackQuery("adm_panel_custom", async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var rawLayout = configCache.data["admin_panel_layout"] || DEFAULT_ADMIN_PANEL_LAYOUT;
  var layout = stripTestStyleAdminButton(rawLayout);
  if (layout.length !== rawLayout.length) { configCache.data["admin_panel_layout"] = layout; await setConfig("admin_panel_layout", layout); }
  var text = "<b>Admin Panel Customizing</b>\n\n\uD83D\uDC47 Manage admin panel buttons:";
  var kb = new InlineKeyboard();
  for (var i = 0; i < layout.length; i++) {
    var btn = layout[i];
    var icon = btn.hidden ? "\uD83D\uDE48" : "\uD83D\uDC41\uFE0F";
    var styleIcon = btn.style === "success" ? "\uD83D\uDFE2" : btn.style === "danger" ? "\uD83D\uDD34" : btn.style === "primary" ? "\uD83D\uDD35" : "\u26AA";
    var label = btn.name.substring(0, 20);
    kb.row(
      { text: label, callback_data: "apc_view_" + btn.key, style: "primary" },
      { text: styleIcon, callback_data: "apc_style_" + btn.key, style: btn.style === "success" ? "success" : btn.style === "danger" ? "danger" : "primary" },
      { text: icon, callback_data: "apc_toggle_" + btn.key, style: btn.hidden ? "danger" : "success" }
    );
  }
  kb.row({ text: "Reset to Default", callback_data: "apc_reset", style: "danger" });
  kb.row({ text: "Back to Theme", callback_data: "adm_customize_theme", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(function() { });
});

bot.callbackQuery(/^apc_view_/, async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var btnKey = ctx.callbackQuery.data.replace("apc_view_", "");
  var layout = configCache.data["admin_panel_layout"] || DEFAULT_ADMIN_PANEL_LAYOUT;
  var btn = layout.find(function(b) { return b.key === btnKey; });
  if (!btn) return ctx.answerCallbackQuery({ text: "Not found", show_alert: true }).catch(function() { });
  var text = "<b>Button Info</b>\n\n\uD83D\uDCDD Name: " + btn.name + "\n\uD83D\uDD11 Key: <code>" + btn.key + "</code>\n\uD83C\uDFA8 Style: " + (btn.style || "No Color") + "\n\uD83D\uDC41\uFE0F Status: " + (btn.hidden ? "\uD83D\uDD34 Hidden" : "\uD83D\uDFE2 Visible");
  var kb = new InlineKeyboard()
    .row({ text: "\u270F\uFE0F Edit Name", callback_data: "apc_edit_" + btnKey, style: "primary" })
    .row({ text: "\uD83C\uDFA8 Change Color", callback_data: "apc_style_" + btnKey, style: "primary" })
    .row({ text: btn.hidden ? "Show" : "Hide", callback_data: "apc_toggle_" + btnKey, style: btn.hidden ? "success" : "danger" })
    .row({ text: "Back", callback_data: "adm_panel_custom", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(function() { });
});

bot.callbackQuery(/^apc_edit_/, async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var btnKey = ctx.callbackQuery.data.replace("apc_edit_", "");
  userState[ctx.from.id] = "APC_EDIT_NAME_" + btnKey;
  await ctx.editMessageText("\u270F\uFE0F <b>Edit Button Name</b>\n\n\uD83D\uDCDD Send new name:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_panel_custom", style: "danger" }]] } }).catch(function() { });
});

bot.callbackQuery(/^apc_style_/, async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var btnKey = ctx.callbackQuery.data.replace("apc_style_", "");
  var layout = configCache.data["admin_panel_layout"] || DEFAULT_ADMIN_PANEL_LAYOUT;
  var btn = layout.find(function(b) { return b.key === btnKey; });
  if (!btn) return;
  var kb = new InlineKeyboard();
  for (var i = 0; i < STYLE_OPTIONS.length; i++) {
    var opt = STYLE_OPTIONS[i];
    var check = btn.style === opt.key ? "\u2705 " : "";
    var style = opt.key === "success" ? "success" : opt.key === "danger" ? "danger" : "primary";
    kb.row({ text: check + opt.name, callback_data: "apc_setstyle_" + btnKey + "_" + (opt.key || "none"), style: style });
  }
  kb.row({ text: "Back", callback_data: "adm_panel_custom", style: "primary" });
  await ctx.editMessageText("\uD83C\uDFA8 <b>Select Color for " + btn.name + "</b>", { reply_markup: kb, parse_mode: "HTML" }).catch(function() { });
});

bot.callbackQuery(/^apc_setstyle_/, async function(ctx) {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(function() { });
  var data = ctx.callbackQuery.data.replace("apc_setstyle_", "");
  var parts = data.split("_");
  var style = parts.pop();
  var btnKey = parts.join("_");
  var layout = configCache.data["admin_panel_layout"] || DEFAULT_ADMIN_PANEL_LAYOUT;
  var btn = layout.find(function(b) { return b.key === btnKey; });
  if (btn) { btn.style = style === "none" ? "" : style; configCache.data["admin_panel_layout"] = layout; await setConfig("admin_panel_layout", layout); }
  await ctx.answerCallbackQuery({ text: "\u2705 Color updated!" }).catch(function() { });
  await ctx.editMessageText("\u2705 Color updated!", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_panel_custom", style: "primary" }]] } }).catch(function() { });
});

bot.callbackQuery(/^apc_toggle_/, async function(ctx) {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(function() { });
  var btnKey = ctx.callbackQuery.data.replace("apc_toggle_", "");
  var layout = configCache.data["admin_panel_layout"] || DEFAULT_ADMIN_PANEL_LAYOUT;
  var btn = layout.find(function(b) { return b.key === btnKey; });
  if (!btn) return;
  btn.hidden = !btn.hidden;
  configCache.data["admin_panel_layout"] = layout;
  await setConfig("admin_panel_layout", layout);
  await ctx.answerCallbackQuery({ text: btn.hidden ? "\uD83D\uDE48 Hidden" : "\uD83D\uDC41\uFE0F Visible" }).catch(function() { });
});

bot.callbackQuery("apc_reset", async function(ctx) {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(function() { });
  configCache.data["admin_panel_layout"] = DEFAULT_ADMIN_PANEL_LAYOUT;
  await setConfig("admin_panel_layout", DEFAULT_ADMIN_PANEL_LAYOUT);
  await ctx.answerCallbackQuery({ text: "Reset!" }).catch(function() { });
});

bot.callbackQuery("adm_user_update", async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "USER_UPDATE_BROADCAST";
  await ctx.editMessageText("\uD83D\uDCE2 <b>User Update Broadcast</b>\n\nSend your update message to send to all users:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "admin", style: "danger" }]] } }).catch(function() { });
});

async function handleUserUpdateBroadcast(ctx, text, userId) {
  delete userState[userId];
  var html = entitiesToHtml(text, ctx.message.entities || []);
  var users = await User.find({}).lean();
  var sent = 0, failed = 0;
  for (var ui = 0; ui < users.length; ui++) {
    try {
      await bot.api.sendMessage(users[ui].userId, html, { parse_mode: "HTML" }).catch(function() { throw new Error("x"); });
      sent++;
      await new Promise(function(r) { setTimeout(r, 40); });
    } catch (e) { failed++; }
  }
  await ctx.reply("<b>User Update Complete!</b>\n\n<blockquote>\u2705 Sent: " + sent + "\n\u274C Failed: " + failed + "</blockquote>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admin", style: "primary" }]] } }).catch(function() { });
  return true;
}

bot.callbackQuery("adm_auto_bank", async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var banks = await AutoBank.find({}).sort({ createdAt: 1 }).lean();
  var total = banks.length;
  var active = banks.filter(function(b) { return b.status === "active"; }).length;
  var bodyText = "Total: " + total + " | \uD83D\uDFE2 ON: " + active + "\n\n";
  if (total === 0) bodyText += "No Auto Bank gateways configured.";
  else banks.forEach(function(b, i) { bodyText += (i + 1) + ". \uD83C\uDFE6 " + b.name + "\n   " + (b.status === "active" ? "\uD83D\uDFE2 ON" : "\uD83D\uDD34 OFF") + "\n\n"; });
  var kb = new InlineKeyboard().row({ text: "\u2795 Add New Auto Bank", callback_data: "auto_bank_add", style: "success" });
  for (var i = 0; i < banks.length; i++) {
    var b = banks[i];
    var icon = b.status === "active" ? "\uD83D\uDFE2" : "\uD83D\uDD34";
    kb.row({ text: icon + " " + b.name, callback_data: "auto_bank_view_" + b.gatewayId, style: "primary" });
  }
  kb.row({ text: "Back", callback_data: "adm_gateway_menu", style: "primary" });
  await ctx.editMessageText("\uD83C\uDFE6 <b>Auto Bank</b>\n\n<blockquote>" + bodyText + "</blockquote>", { reply_markup: kb, parse_mode: "HTML" }).catch(function() { });
});

bot.callbackQuery("auto_bank_add", async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "AUTO_BANK_ADD";
  await ctx.editMessageText("\u2795 <b>Add Auto Bank</b>\n\nFormat:\n<code>NAME::URL</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_auto_bank", style: "danger" }]] } }).catch(function() { });
});

bot.callbackQuery(/^auto_bank_view_/, async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var gwId = ctx.callbackQuery.data.replace("auto_bank_view_", "");
  var bank = await AutoBank.findOne({ gatewayId: gwId }).lean();
  if (!bank) return;
  var statusIcon = bank.status === "active" ? "\uD83D\uDFE2 ON" : "\uD83D\uDD34 OFF";
  var policyKey = "auto_bank:" + gwId;
  var policySummary = await getWithdrawalPolicySummary(policyKey);
  var bodyText = "Status: " + statusIcon + "\nMin: " + RUPEE + (bank.minAmount || 0) + " | Max: " + RUPEE + (bank.maxAmount || 0) + "\nTax Slabs: " + (bank.taxSlabs || []).length + "\nPayout: " + (bank.payoutChannel || "Default") + "\n" + escapeHtml(policySummary) + "\n\nURL:\n<code>" + escapeHtml(bank.apiUrl) + "</code>";
  var kb = new InlineKeyboard()
    .row({ text: bank.status === "active" ? "\uD83D\uDD34 Turn OFF" : "\uD83D\uDFE2 Turn ON", callback_data: "auto_bank_toggle_" + gwId, style: bank.status === "active" ? "danger" : "success" })
    .row({ text: "\uD83D\uDCB0 Set Tax Slabs", callback_data: "tax_edit_bank_" + gwId, style: "success" })
    .row({ text: "\uD83D\uDCE2 Set Payout Channel", callback_data: "auto_bank_set_payout_" + gwId, style: "primary" })
    .row({ text: "\uD83D\uDDD1\uFE0F Delete", callback_data: "auto_bank_del_" + gwId, style: "danger" });
  var policyRows = getWithdrawalPolicyButtons(policyKey, await getWithdrawalPolicySettings(policyKey)).inline_keyboard;
  for (var pri = 0; pri < policyRows.length; pri++) kb.row.apply(kb, policyRows[pri]);
  kb.row({ text: "Back", callback_data: "adm_auto_bank", style: "primary" });
  await ctx.editMessageText("\uD83C\uDFE6 <b>" + bank.name + "</b>\n\n<blockquote>" + bodyText + "</blockquote>", { reply_markup: kb, parse_mode: "HTML" }).catch(function() { });
});

bot.callbackQuery(/^auto_bank_toggle_/, async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var gwId = ctx.callbackQuery.data.replace("auto_bank_toggle_", "");
  var bank = await AutoBank.findOne({ gatewayId: gwId });
  if (bank) { bank.status = bank.status === "active" ? "off" : "active"; await bank.save(); }
  await ctx.answerCallbackQuery({ text: "Toggled" }).catch(function() { });
});

bot.callbackQuery(/^auto_bank_del_/, async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var gwId = ctx.callbackQuery.data.replace("auto_bank_del_", "");
  await AutoBank.deleteOne({ gatewayId: gwId });
  await ctx.answerCallbackQuery({ text: "Deleted!" }).catch(function() { });
});

bot.callbackQuery(/^auto_bank_set_payout_/, async function(ctx) {
  ctx.answerCallbackQuery().catch(function() { });
  if (!(await isAdmin(ctx.from.id))) return;
  var gwId = ctx.callbackQuery.data.replace("auto_bank_set_payout_", "");
  userState[ctx.from.id] = "AUTO_BANK_PAYOUT_" + gwId;
  await ctx.editMessageText("\uD83D\uDCE2 Send Payout Channel:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "auto_bank_view_" + gwId, style: "danger" }]] } }).catch(function() { });
});

async function handleAutoBankInput(ctx, text, userId, state) {
  if (state === "AUTO_BANK_ADD") {
    delete userState[userId];
    var parts = text.trim().split("::").map(function(p) { return p.trim(); });
    var name, url;
    if (parts.length === 2) { name = parts[0].toUpperCase().replace(/\s+/g, "_"); url = parts[1]; }
    else { name = "BANK_" + Date.now().toString().slice(-6); url = text.trim(); }
    if (url.indexOf("http") !== 0) { await ctx.reply("\u274C Invalid URL!").catch(function() { }); return true; }
    var gwId = "ABG" + Date.now().toString().slice(-8);
    await AutoBank.create({ gatewayId: gwId, name: name, apiUrl: url, status: "active", minAmount: 0, maxAmount: 0, taxSlabs: [] });
    await ctx.reply("\u2705 <b>Auto Bank Added!</b>\n\n\uD83C\uDF10 " + name + "\n\uD83D\uDFE2 ON\nURL:\n<code>" + url + "</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "View", callback_data: "auto_bank_view_" + gwId, style: "primary" }], [{ text: "Back", callback_data: "adm_auto_bank", style: "primary" }]] } }).catch(function() { });
    return true;
  }
  if (state.indexOf("AUTO_BANK_PAYOUT_") === 0) {
    var gwId2 = state.replace("AUTO_BANK_PAYOUT_", "");
    delete userState[userId];
    try { await ctx.api.getChat(text.trim()); } catch (e) { await ctx.reply("\u274C Cannot access channel!").catch(function() { }); return true; }
    await AutoBank.updateOne({ gatewayId: gwId2 }, { payoutChannel: text.trim() });
    await ctx.reply("\u2705 Payout Channel set!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "auto_bank_view_" + gwId2, style: "primary" }]] } }).catch(function() { });
    return true;
  }
  return false;
}

async function handleAdminTaxInput(ctx, text, userId, state) {
  if (state.indexOf("TAX_ADD_") === 0) {
    var data = state.replace("TAX_ADD_", "");
    var parts = data.split("_");
    var type = parts[0];
    var identifier = parts.slice(1).join("_");
    delete userState[userId];
    var slab = parseTaxSlabInput(text);
    if (!slab) { await ctx.reply("\u274C Invalid format!\n\nUse: <code>min max tax</code>\nExample: <code>10 20 4</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Try Again", callback_data: "tax_add_" + type + "_" + identifier, style: "primary" }], [{ text: "Back", callback_data: "tax_edit_" + type + "_" + identifier, style: "primary" }]] } }).catch(function() { }); return true; }
    var slabs = await getSlabsForType(type, identifier);
    slabs.push(slab);
    await saveSlabsForType(type, identifier, slabs);
    await renderTaxSlabPage(ctx, slabs, type, identifier);
    return true;
  }
  if (state.indexOf("TAX_EDIT_") === 0) {
    var data2 = state.replace("TAX_EDIT_", "");
    var parts2 = data2.split("_");
    var type2 = parts2[0];
    var idx2 = parseInt(parts2[parts2.length - 1], 10);
    var identifier2 = parts2.slice(1, -1).join("_");
    delete userState[userId];
    var slab2 = parseTaxSlabInput(text);
    if (!slab2) { await ctx.reply("\u274C Invalid format!\n\nUse: <code>min max tax</code>", { parse_mode: "HTML" }).catch(function() { }); return true; }
    var slabs2 = await getSlabsForType(type2, identifier2);
    if (!slabs2[idx2]) return true;
    slabs2[idx2] = slab2;
    await saveSlabsForType(type2, identifier2, slabs2);
    await renderTaxSlabPage(ctx, slabs2, type2, identifier2);
    return true;
  }
  return false;
}

bot.callbackQuery("adm_gateway_menu", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderWithdrawalStep(ctx);
});

async function renderWithdrawalStep(ctx) {
  var text = "🚀 <b>Withdrawal Step</b>\n\nChoose withdrawal method:";
  var kb = new InlineKeyboard()
    .row({ text: "🌐 Gateway", callback_data: "adm_gateway_list", style: "primary" })
    .row({ text: "⚡ Auto UPI", callback_data: "adm_auto_upi", style: "primary" })
    .row({ text: "🏦 Auto Bank Gateway", callback_data: "adm_auto_bank", style: "primary" })
    .row({ text: "Back to Admin", callback_data: "admin", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

bot.callbackQuery("adm_gateway_list", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderGatewayMenu(ctx);
});

async function renderGatewayMenu(ctx) {
  var gateways = await Gateway.find({}).sort({ createdAt: -1 }).lean();
  var total = gateways.length;
  var active = gateways.filter(function(g) { return g.isActive; }).length;
  var bodyText = "Total: " + total + " | 🟢 ON: " + active + "\n\n";
  if (total === 0) bodyText += "No gateways configured.";
  else gateways.forEach(function(g, i) { bodyText += (i + 1) + ". 🌐 " + g.name + "\n   " + (g.isActive ? "🟢 ON" : "🔴 OFF") + "\n   🔗 " + (g.url_template || g.url).substring(0, 35) + "...\n\n"; });
  var kb = new InlineKeyboard().row({ text: "Add New Gateway", callback_data: "gw_add_new", style: "success" });
  for (var i = 0; i < gateways.length; i++) { var icon = gateways[i].isActive ? "🟢" : "🔴"; kb.row({ text: icon + " " + gateways[i].name, callback_data: "gw_view_" + gateways[i].name, style: "primary" }); }
  kb.row({ text: "Back", callback_data: "adm_gateway_menu", style: "primary" });
  await ctx.editMessageText("🌐 <b>Gateways</b>\n\n<blockquote>" + bodyText + "</blockquote>", { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

bot.callbackQuery("gw_add_new", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "GW_WAIT_NAME_V2";
  await ctx.editMessageText("🏦 Add New Gateway\n\n📝 Send Gateway Name:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_gateway_list", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^gw_view_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var name = ctx.callbackQuery.data.replace("gw_view_", "");
  var gw = await Gateway.findOne({ name }).lean();
  if (!gw) return ctx.answerCallbackQuery({ text: "Not found", show_alert: true }).catch(() => { });
  var urlShow = gw.url_template || gw.url || "";
  var bodyText = "URL:\n<code>" + urlShow + "</code>\n\nStatus: " + (gw.isActive ? "🟢 ON" : "🔴 OFF") + "\nMin: " + RUPEE + (gw.minAmount || 0) + "\nMax: " + RUPEE + (gw.maxAmount || 0) + "\nTax Slabs: " + (gw.taxSlabs || []).length + "\nPayout: " + (gw.payoutChannel || "Default") + "\n\nCreated: " + formatDateTime(gw.createdAt);
  var kb = new InlineKeyboard()
    .row({ text: "Edit Settings", callback_data: "gw_edit_" + gw.name, style: "primary" })
    .row({ text: "Set Tax Slabs", callback_data: "tax_edit_gw_" + gw.name, style: "success" })
    .row({ text: "Set Payout Channel", callback_data: "gw_set_payout_" + gw.name, style: "primary" })
    .row({ text: gw.isActive ? "Turn OFF" : "Turn ON", callback_data: "gw_toggle_" + gw.name, style: gw.isActive ? "danger" : "success" })
    .row({ text: "Edit URL", callback_data: "gw_edit_url_" + gw.name, style: "primary" })
    .row({ text: "Delete Gateway", callback_data: "gw_del_" + gw.name, style: "danger" })
    .row({ text: "Back", callback_data: "adm_gateway_list", style: "primary" });
  await ctx.editMessageText("<b>Gateway: " + gw.name + "</b>\n\n<blockquote>" + bodyText + "</blockquote>", { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery(/^gw_toggle_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var name = ctx.callbackQuery.data.replace("gw_toggle_", "");
  var gw = await Gateway.findOne({ name });
  if (!gw) return;
  gw.isActive = !gw.isActive;
  gw.updatedAt = new Date();
  await gw.save();
  await ctx.answerCallbackQuery({ text: gw.isActive ? "ON" : "OFF" }).catch(() => { });
});

bot.callbackQuery(/^gw_edit_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var name = ctx.callbackQuery.data.replace("gw_edit_", "");
  var gw = await Gateway.findOne({ name });
  if (!gw) return;
  var policyKey = "gateway:" + name;
  var policySummary = await getWithdrawalPolicySummary(policyKey);
  var text = "<b>" + name + " Settings</b>\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\nStatus: " + (gw.isActive ? "ON" : "OFF") + "\nMin: " + RUPEE + (gw.minAmount || 0) + "\nMax: " + RUPEE + (gw.maxAmount || 0) + "\nTax Slabs: " + (gw.taxSlabs || []).length + "\n" + escapeHtml(policySummary) + "\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━";
  var kb = new InlineKeyboard()
    .row({ text: "Set Min", callback_data: "gw_min_" + name, style: "primary" })
    .row({ text: "Set Max", callback_data: "gw_max_" + name, style: "primary" })
    .row({ text: "Set Tax Slabs", callback_data: "tax_edit_gw_" + name, style: "success" })
    .row({ text: gw.isActive ? "Turn OFF" : "Turn ON", callback_data: "gw_toggle_" + name, style: gw.isActive ? "danger" : "success" });
  var policyRows = getWithdrawalPolicyButtons(policyKey, await getWithdrawalPolicySettings(policyKey)).inline_keyboard;
  for (var pri = 0; pri < policyRows.length; pri++) kb.row.apply(kb, policyRows[pri]);
  kb.row({ text: "Back", callback_data: "gw_view_" + name, style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery(/^gw_min_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var name = ctx.callbackQuery.data.replace("gw_min_", "");
  userState[ctx.from.id] = "GW_MIN_" + name;
  await ctx.editMessageText("Set Min Amount\n\nSend minimum amount:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "gw_edit_" + name, style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery(/^gw_max_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var name = ctx.callbackQuery.data.replace("gw_max_", "");
  userState[ctx.from.id] = "GW_MAX_" + name;
  await ctx.editMessageText("Set Max Amount\n\nSend maximum amount:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "gw_edit_" + name, style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery(/^gw_edit_url_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var name = ctx.callbackQuery.data.replace("gw_edit_url_", "");
  userState[ctx.from.id] = "GW_EDIT_URL_" + name;
  var gw = await Gateway.findOne({ name }).lean();
  await ctx.editMessageText("<b>Edit Gateway URL</b>\n\n📛 " + name + "\n\nCurrent:\n<code>" + gw.url + "</code>\n\nSend new URL template:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "gw_view_" + name, style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^gw_set_payout_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var name = ctx.callbackQuery.data.replace("gw_set_payout_", "");
  userState[ctx.from.id] = "GW_PAYOUT_" + name;
  await ctx.editMessageText("📢 Send Payout Channel for " + name + ":", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "gw_view_" + name, style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^gw_del_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var name = ctx.callbackQuery.data.replace("gw_del_", "");
  await Gateway.deleteOne({ name });
  await logAdminAction(ctx.from.id, ctx.from.first_name || "Admin", "Gateway Deleted", name, 0, null);
  await ctx.answerCallbackQuery({ text: "Deleted!" }).catch(() => { });
  await renderGatewayMenu(ctx);
});

bot.callbackQuery("adm_auto_upi", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderAutoUpiMenu(ctx);
});

async function renderAutoUpiMenu(ctx) {
  var gateways = await AutoUpi.find({}).sort({ createdAt: 1 }).lean();
  var total = gateways.length;
  var active = gateways.filter(function(g) { return g.status === "active"; }).length;
  var bodyText = "Total: " + total + " | 🟢 ON: " + active + "\n\n";
  if (total === 0) bodyText += "No Auto UPI gateways configured.";
  else gateways.forEach(function(g, i) { bodyText += (i + 1) + ". 🌐 " + g.name + "\n   " + (g.status === "active" ? "🟢 ON" : "🔴 OFF") + " | " + g.method + "\n\n"; });
  var kb = new InlineKeyboard().row({ text: "➕ Add New Auto UPI", callback_data: "auto_upi_add", style: "success" });
  for (var i = 0; i < gateways.length; i++) {
    var icon = gateways[i].status === "active" ? "🟢" : "🔴";
    kb.row({ text: icon + " " + gateways[i].name, callback_data: "auto_upi_view_" + gateways[i].gatewayId, style: "primary" });
  }
  kb.row({ text: "Back", callback_data: "adm_gateway_menu", style: "primary" });
  await ctx.editMessageText("⚡ <b>Auto UPI</b>\n\n<blockquote>" + bodyText + "</blockquote>", { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

bot.callbackQuery("auto_upi_add", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await ctx.editMessageText("➕ <b>Add New Auto UPI</b>\n\nChoose model:", {
    parse_mode: "HTML",
    reply_markup: new InlineKeyboard()
      .row({ text: "📝 Simple Model", callback_data: "auto_upi_simple", style: "primary" })
      .row({ text: "⚙️ Advanced Model", callback_data: "auto_upi_advanced", style: "primary" })
      .row({ text: "Back", callback_data: "adm_auto_upi", style: "primary" })
  }).catch(() => { });
});

bot.callbackQuery("auto_upi_simple", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "AUTO_UPI_SIMPLE_NAME";
  await ctx.editMessageText("📝 <b>Simple Model</b>\n\nStep 1 of 2\n\n📝 Send Gateway Name:\n\nExample:\nCASHFREE\nPHONEPE", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_auto_upi", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("auto_upi_advanced", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "AUTO_UPI_ADVANCED_INPUT";
  await ctx.editMessageText("⚙️ <b>Advanced Model</b>\n\n📝 Send in single line:\n\nFormat:\n<code>NAME::METHOD::URL::TOKEN</code>\n\nExamples:\n<code>CASHFREE::GET::https://api.cashfree.com/payout::KEY123</code>\n<code>PHONEPE::POST::https://api.phonepe.com/payout</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_auto_upi", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^auto_upi_view_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var gwId = ctx.callbackQuery.data.replace("auto_upi_view_", "");
  var gw = await AutoUpi.findOne({ gatewayId: gwId }).lean();
  if (!gw) return ctx.answerCallbackQuery({ text: "Not found", show_alert: true }).catch(() => { });
  var statusIcon = gw.status === "active" ? "🟢 ON" : "🔴 OFF";
  var bodyText = "Status: " + statusIcon + "\nMethod: " + (gw.method || "GET") + "\nMin: " + RUPEE + (gw.minAmount || 0) + " | Max: " + RUPEE + (gw.maxAmount || 0) + "\nTax Slabs: " + (gw.taxSlabs || []).length + "\nPayout: " + (gw.payoutChannel || "Default") + "\n\nURL:\n<code>" + gw.apiUrl + "</code>";
  var kb = new InlineKeyboard()
    .row({ text: "✏️ Edit Settings", callback_data: "auto_upi_edit_" + gw.gatewayId, style: "primary" })
    .row({ text: "Set Tax Slabs", callback_data: "tax_edit_upi_" + gw.gatewayId, style: "success" })
    .row({ text: "Set Payout Channel", callback_data: "auto_upi_set_payout_" + gw.gatewayId, style: "primary" })
    .row({ text: gw.status === "active" ? "🔴 Turn OFF" : "🟢 Turn ON", callback_data: "auto_upi_toggle_" + gw.gatewayId, style: gw.status === "active" ? "danger" : "success" })
    .row({ text: "🗑️ Delete", callback_data: "auto_upi_del_" + gw.gatewayId, style: "danger" })
    .row({ text: "Back", callback_data: "adm_auto_upi", style: "primary" });
  await ctx.editMessageText("🌐 <b>" + gw.name + "</b>\n\n<blockquote>" + bodyText + "</blockquote>", { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery(/^auto_upi_edit_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var gwId = ctx.callbackQuery.data.replace("auto_upi_edit_", "");
  var gw = await AutoUpi.findOne({ gatewayId: gwId }).lean();
  if (!gw) return;
  var policyKey = "auto_upi:" + gwId;
  var policySummary = await getWithdrawalPolicySummary(policyKey);
  var kb = new InlineKeyboard()
    .row({ text: "📝 Edit Name", callback_data: "auto_upi_edit_name_" + gwId, style: "primary" })
    .row({ text: "🌐 Edit URL", callback_data: "auto_upi_edit_url_" + gwId, style: "primary" })
    .row({ text: "⚙️ Edit Method", callback_data: "auto_upi_edit_method_" + gwId, style: "primary" })
    .row({ text: "💰 Set Min Amount", callback_data: "auto_upi_set_min_" + gwId, style: "primary" })
    .row({ text: "💰 Set Max Amount", callback_data: "auto_upi_set_max_" + gwId, style: "primary" });
  var policyRows = getWithdrawalPolicyButtons(policyKey, await getWithdrawalPolicySettings(policyKey)).inline_keyboard;
  for (var pri = 0; pri < policyRows.length; pri++) kb.row.apply(kb, policyRows[pri]);
  kb.row({ text: "Back", callback_data: "auto_upi_view_" + gwId, style: "primary" });
  await ctx.editMessageText("✏️ <b>Edit " + gw.name + "</b>\n\nChoose what to edit:\n\n" + escapeHtml(policySummary), { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery(/^auto_upi_edit_name_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var gwId = ctx.callbackQuery.data.replace("auto_upi_edit_name_", "");
  userState[ctx.from.id] = "AUTO_UPI_EDIT_NAME_" + gwId;
  await ctx.editMessageText("📝 Send new name:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "auto_upi_edit_" + gwId, style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^auto_upi_edit_url_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var gwId = ctx.callbackQuery.data.replace("auto_upi_edit_url_", "");
  userState[ctx.from.id] = "AUTO_UPI_EDIT_URL_" + gwId;
  await ctx.editMessageText("🌐 Send new URL:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "auto_upi_edit_" + gwId, style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^auto_upi_edit_method_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var gwId = ctx.callbackQuery.data.replace("auto_upi_edit_method_", "");
  await ctx.editMessageText("⚙️ Choose method:", {
    parse_mode: "HTML",
    reply_markup: new InlineKeyboard()
      .row({ text: "GET", callback_data: "auto_upi_set_method_" + gwId + "_GET", style: "primary" })
      .row({ text: "POST", callback_data: "auto_upi_set_method_" + gwId + "_POST", style: "primary" })
      .row({ text: "Cancel", callback_data: "auto_upi_edit_" + gwId, style: "danger" })
  }).catch(() => { });
});

bot.callbackQuery(/^auto_upi_set_method_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var data = ctx.callbackQuery.data.replace("auto_upi_set_method_", "");
  var parts = data.split("_");
  var method = parts.pop();
  var gwId = parts.join("_");
  await AutoUpi.updateOne({ gatewayId: gwId }, { method });
  await ctx.editMessageText("✅ Method set to " + method, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "auto_upi_view_" + gwId, style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery(/^auto_upi_set_min_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var gwId = ctx.callbackQuery.data.replace("auto_upi_set_min_", "");
  userState[ctx.from.id] = "AUTO_UPI_MIN_" + gwId;
  await ctx.editMessageText("💰 Send minimum amount:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "auto_upi_edit_" + gwId, style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^auto_upi_set_max_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var gwId = ctx.callbackQuery.data.replace("auto_upi_set_max_", "");
  userState[ctx.from.id] = "AUTO_UPI_MAX_" + gwId;
  await ctx.editMessageText("💰 Send maximum amount:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "auto_upi_edit_" + gwId, style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^auto_upi_set_payout_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var gwId = ctx.callbackQuery.data.replace("auto_upi_set_payout_", "");
  userState[ctx.from.id] = "AUTO_UPI_PAYOUT_" + gwId;
  await ctx.editMessageText("📢 Send Payout Channel:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "auto_upi_view_" + gwId, style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^auto_upi_toggle_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var gwId = ctx.callbackQuery.data.replace("auto_upi_toggle_", "");
  var gw = await AutoUpi.findOne({ gatewayId: gwId });
  if (!gw) return;
  gw.status = gw.status === "active" ? "off" : "active";
  await gw.save();
  await ctx.answerCallbackQuery({ text: gw.status === "active" ? "🟢 ON" : "🔴 OFF" }).catch(() => { });
});

bot.callbackQuery(/^auto_upi_del_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var gwId = ctx.callbackQuery.data.replace("auto_upi_del_", "");
  await AutoUpi.deleteOne({ gatewayId: gwId });
  await logAdminAction(ctx.from.id, ctx.from.first_name || "Admin", "Auto UPI Deleted", gwId, 0, null);
  await ctx.answerCallbackQuery({ text: "🗑️ Deleted!" }).catch(() => { });
  await renderAutoUpiMenu(ctx);
});

bot.callbackQuery("adm_manage_withdraw", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderManageWithdraw(ctx);
});

async function renderManageWithdraw(ctx) {
  var methods = ["upi", "bank", "amazon", "redeem"];
  for (var m = 0; m < methods.length; m++) {
    var s = await WithdrawSettings.findOne({ method: methods[m] });
    if (!s) await WithdrawSettings.create({ method: methods[m], isActive: false, minAmount: 0, maxAmount: 0, taxPercent: 0, taxSlabs: [] });
  }
  var settings = await WithdrawSettings.find({}).lean();
  var gateways = await Gateway.find({}).sort({ createdAt: 1 }).lean();
  var autoUpis = await AutoUpi.find({}).sort({ createdAt: 1 }).lean();
  var autoBanks = await AutoBank.find({}).sort({ createdAt: 1 }).lean();
  var text = "<b>Manage Withdraw</b>\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n<b>Manual Withdraw</b>\n\n";
  for (var i = 0; i < methods.length; i++) {
    var s2 = settings.find(function(x) { return x.method === methods[i]; });
    if (!s2) continue;
    text += methods[i].toUpperCase() + " (" + RUPEE + s2.minAmount + " - " + RUPEE + s2.maxAmount + ") " + (s2.isActive ? "🟢" : "🔴") + "\n";
  }
  if (gateways.length > 0) {
    text += "\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n<b>Auto Gateway</b>\n\n";
    for (var gi = 0; gi < gateways.length; gi++) text += gateways[gi].name + " (" + RUPEE + (gateways[gi].minAmount || 0) + " - " + RUPEE + (gateways[gi].maxAmount || 0) + ") " + (gateways[gi].isActive ? "🟢" : "🔴") + "\n";
  }
  if (autoUpis.length > 0) {
    text += "\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n<b>Auto UPI</b>\n\n";
    for (var au = 0; au < autoUpis.length; au++) text += autoUpis[au].name + " (" + RUPEE + (autoUpis[au].minAmount || 0) + " - " + RUPEE + (autoUpis[au].maxAmount || 0) + ") " + (autoUpis[au].status === "active" ? "🟢" : "🔴") + "\n";
  }
  if (autoBanks.length > 0) {
    text += "\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n<b>Auto Bank</b>\n\n";
    for (var ab = 0; ab < autoBanks.length; ab++) text += autoBanks[ab].name + " (" + RUPEE + (autoBanks[ab].minAmount || 0) + " - " + RUPEE + (autoBanks[ab].maxAmount || 0) + ") " + (autoBanks[ab].status === "active" ? "🟢" : "🔴") + "\n";
  }
  text += "\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\nClick to edit:";
  var kb = new InlineKeyboard();
  for (var mi = 0; mi < methods.length; mi++) kb.row({ text: methods[mi].toUpperCase(), callback_data: "admwd_edit_" + methods[mi], style: "primary" });
  for (var g = 0; g < gateways.length; g++) kb.row({ text: gateways[g].name.toUpperCase(), callback_data: "gw_edit_" + gateways[g].name, style: "primary" });
  for (var a = 0; a < autoUpis.length; a++) kb.row({ text: "⚡ " + autoUpis[a].name, callback_data: "auto_upi_edit_" + autoUpis[a].gatewayId, style: "primary" });
  for (var b = 0; b < autoBanks.length; b++) kb.row({ text: "🏦 " + autoBanks[b].name, callback_data: "auto_bank_view_" + autoBanks[b].gatewayId, style: "primary" });
  kb.row({ text: "Back", callback_data: "adm_customize_theme", style: "primary" });
  if (ctx.callbackQuery) await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
  else await ctx.reply(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

bot.callbackQuery(/^admwd_edit_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var method = ctx.callbackQuery.data.replace("admwd_edit_", "");
  var s = await WithdrawSettings.findOne({ method: method });
  if (!s) s = await WithdrawSettings.create({ method: method, isActive: false, minAmount: 0, maxAmount: 0, taxPercent: 0, taxSlabs: [] });
  var policySummary = await getWithdrawalPolicySummary(method);
  var text = "<b>" + method.toUpperCase() + " Settings</b>\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\nStatus: " + (s.isActive ? "🟢 ON" : "🔴 OFF") + "\nMin: " + RUPEE + s.minAmount + "\nMax: " + RUPEE + s.maxAmount + "\nTax Slabs: " + (s.taxSlabs || []).length + "\n" + escapeHtml(policySummary) + "\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━";
  var kb = new InlineKeyboard()
    .row({ text: "Set Min", callback_data: "admwd_min_" + method, style: "primary" })
    .row({ text: "Set Max", callback_data: "admwd_max_" + method, style: "primary" })
    .row({ text: "Set Tax Slabs", callback_data: "tax_edit_manual_" + method, style: "success" })
    .row({ text: s.isActive ? "Turn OFF" : "Turn ON", callback_data: "admwd_toggle_" + method, style: s.isActive ? "danger" : "success" });
  var policyRows = getWithdrawalPolicyButtons(method, await getWithdrawalPolicySettings(method)).inline_keyboard;
  for (var pri = 0; pri < policyRows.length; pri++) kb.row.apply(kb, policyRows[pri]);
  kb.row({ text: "Back", callback_data: "adm_manage_withdraw", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery(/^admwd_toggle_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var method = ctx.callbackQuery.data.replace("admwd_toggle_", "");
  var s = await WithdrawSettings.findOne({ method: method });
  if (!s) s = await WithdrawSettings.create({ method: method, isActive: false });
  else { s.isActive = !s.isActive; s.updatedAt = new Date(); await s.save(); }
  await logAdminAction(ctx.from.id, ctx.from.first_name || "Admin", "Method Toggled", method + " -> " + (s.isActive ? "ON" : "OFF"), 0, null);
  await ctx.answerCallbackQuery({ text: s.isActive ? "ON" : "OFF" }).catch(() => { });
});

bot.callbackQuery(/^admwd_min_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var method = ctx.callbackQuery.data.replace("admwd_min_", "");
  userState[ctx.from.id] = "ADMWD_MIN_" + method;
  await ctx.editMessageText("Set Min Amount\n\nSend minimum amount:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admwd_edit_" + method, style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery(/^admwd_max_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var method = ctx.callbackQuery.data.replace("admwd_max_", "");
  userState[ctx.from.id] = "ADMWD_MAX_" + method;
  await ctx.editMessageText("Set Max Amount\n\nSend maximum amount:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admwd_edit_" + method, style: "primary" }]] } }).catch(() => { });
});

function formatTaskKeywords(keywords) {
  if (!Array.isArray(keywords) || keywords.length === 0) return "Any message with User ID";
  return keywords.map(function(keyword) { return String(keyword).trim(); }).filter(Boolean).join(", ") || "Any message with User ID";
}

function normalizeTaskTargetBot(value) {
  var text = String(value || "").trim();
  var match = text.match(/(?:https?:\/\/)?t\.me\/([A-Za-z0-9_]+)/i);
  if (match) text = match[1];
  text = text.replace(/^@+/, "");
  return /^[A-Za-z0-9_]{5,32}$/.test(text) ? text : "";
}

function parseTaskKeywords(value) {
  var text = String(value || "").trim();
  if (!text || text === "-") return [];
  return Array.from(new Set(text.split(",").map(function(word) { return word.trim().slice(0, 80); }).filter(Boolean))).slice(0, 20);
}

function linkedTaskAccountLabel(account) {
  return (account.username ? "@" + account.username : (account.firstName || "Telegram account")) + (account.phone ? " · " + maskTgPhone(account.phone) : "");
}

var MANAGE_TASKS_TEXT = "💡 <b>Here you can manage your tasks</b>\n\n<b>Select a task to view, edit, or delete it.</b>";

async function renderTaskModePicker(ctx) {
  var kb = new InlineKeyboard()
    .row({ text: "📸 Screenshot Proof", callback_data: "task_add_screenshot", style: "primary" }, { text: "🤖 Auto Refer Verify", callback_data: "task_add_auto_refer", style: "success" })
    .row({ text: "🔙 Back", callback_data: "manage_tasks_menu", style: "primary" });
  await ctx.editMessageText("<b>Add New Task</b>\n\nChoose the verification mode for this task:", { parse_mode: "HTML", reply_markup: kb }).catch(() => { });
}

async function renderTaskManager(ctx) {
  var tasks = await Task.find({ isComplete: true }).sort({ createdAt: -1 }).lean();
  var accountCount = 0;
  var owner = await isOwner(ctx.from.id);
  if (owner) accountCount = await LinkedTelegramAccount.countDocuments({ adminId: MAIN_OWNER_ID });
  var kb = new InlineKeyboard();
  if (!tasks.length) kb.row({ text: "No Tasks", callback_data: "noop", style: "primary" });
  else tasks.forEach(function(task) {
    var id = task.taskId;
    var title = (task.title || "taskname").slice(0, 40);
    var isAutoRefer = task.verifyMode === "auto_refer" || task.isAutoRefer === true;
    var active = task.isActive !== false;
    kb.row(
      { text: (isAutoRefer ? "🤖 " : "📄 ") + title, callback_data: "task_view_" + id, style: "primary" },
      { text: "✏️", callback_data: "task_edit_" + id, style: "primary" },
      { text: "🗑️", callback_data: "task_delete_" + id, style: "danger" },
      { text: active ? "🟢" : "🔴", callback_data: "task_toggle_" + id, style: active ? "success" : "danger" }
    );
  });
  kb.row({ text: "➕ Add new task", callback_data: "task_add_new", style: "success" }, { text: "🔍 Search task", callback_data: "task_search", style: "primary" });
  if (owner) kb.row({ text: "👤 Telegram accounts (" + accountCount + ")", callback_data: "tg_accounts_manage", style: "primary" });
  kb.row({ text: "➕ Add channel for task alert", callback_data: "task_alert_channel_add", style: "primary" });
  kb.row({ text: "🔙 Back", callback_data: "admin", style: "primary" });
  if (ctx.callbackQuery) await ctx.editMessageText(MANAGE_TASKS_TEXT, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
  else await ctx.reply(MANAGE_TASKS_TEXT, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

bot.callbackQuery(/^(?:adm_tasks_manager|manage_tasks_menu)$/, async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderTaskManager(ctx);
});

// Backward compatibility for buttons rendered before this unified menu was opened.
bot.callbackQuery(/^tasks_mode_(?:screenshot|auto_refer)$/, async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderTaskManager(ctx);
});

bot.callbackQuery("task_add_new", async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderTaskModePicker(ctx);
});

bot.callbackQuery("task_add_screenshot", async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await beginTaskCreation(ctx, "screenshot");
});

bot.callbackQuery("task_add_auto_refer", async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await beginTaskCreation(ctx, "auto_refer");
});

bot.callbackQuery("task_search", async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "TASK_SEARCH";
  await ctx.editMessageText("<b>Search Task</b>\n\nSend Task ID or Task Name:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "manage_tasks_menu", style: "danger" }]] } }).catch(() => { });
});

async function showTaskTelegramAccountsLink(ctx, backCallback) {
  if (!(await isOwner(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Owner only", show_alert: true }).catch(() => { });
  if (!ctx.chat || ctx.chat.type !== "private") return ctx.answerCallbackQuery({ text: "Open this option from the bot's private chat", show_alert: true }).catch(() => { });
  await ctx.answerCallbackQuery().catch(() => { });
  var miniAppUrl = await getMiniAppUrl();
  if (!miniAppUrl || miniAppUrl.indexOf("https://") !== 0) {
    return ctx.editMessageText("Telegram Account Manager needs a configured HTTPS Mini App URL.", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: backCallback, style: "primary" }]] } }).catch(() => { });
  }
  var url = miniAppUrl.replace(/\/+$/, "") + "/admin?tab=tgaccounts";
  await ctx.editMessageText("<b>Owner Account Manager</b>\n\nManage phone-linked Telegram accounts and visibility from the secure Mini App.", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Open Account Manager", web_app: { url: url } }], [{ text: "Back", callback_data: backCallback, style: "primary" }]] } }).catch(() => { });
}

bot.callbackQuery("tg_accounts_manage", async (ctx) => {
  if (!(await isOwner(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Owner only", show_alert: true }).catch(() => { });
  await showTaskTelegramAccountsLink(ctx, "manage_tasks_menu");
});

bot.callbackQuery("task_alert_channel_add", async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "WAITING_TASK_ALERT_CHANNEL";
  var current = await getConfig("default_task_alert_channel", "Not Set");
  await ctx.editMessageText("➕ <b>Add Channel For Task Alert</b>\n\n📌 Current: <code>" + escapeHtml(current) + "</code>\n\n📝 Send Channel Username:\n\nExample:\n<code>@yourchannel</code>\n<code>-1001234567890</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "manage_tasks_menu", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_task_alert_channel", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "WAITING_TASK_ALERT_CHANNEL";
  var current = await getConfig("default_task_alert_channel", "Not Set");
  await ctx.editMessageText("➕ <b>Add Channel For Task Alert</b>\n\n📌 Current: <code>" + current + "</code>\n\n📝 Send Channel Username:\n\nExample:\n<code>@yourchannel</code>\n<code>-1001234567890</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_tasks_manager", style: "danger" }]] } }).catch(() => { });
});

async function renderTaskDetails(ctx, taskId) {
  var task = await Task.findOne({ taskId: taskId }).lean();
  if (!task) return ctx.answerCallbackQuery({ text: "Task not found", show_alert: true }).catch(() => { });
  var autoRefer = task.verifyMode === "auto_refer";
  var bodyText = "Task ID: <code>" + escapeHtml(task.taskId) + "</code>\nTitle: " + escapeHtml(task.title || "Untitled") + "\nReward: " + RUPEE + Number(task.reward || 0).toFixed(2) + "\nLink: " + escapeHtml(task.link || "Not Set") + "\nMode: " + (autoRefer ? "🤖 Auto Refer Verify" : "📸 Screenshot Proof") + "\nStatus: " + (task.isActive !== false ? "🟢 Active" : "🔴 Inactive") + "\nCompleted: " + ((task.completedUsers || []).length) + " users";
  if (task.description) bodyText += "\nDescription: " + escapeHtml(task.description);
  if (!autoRefer && Number(task.bulkThreshold || 0) > 0 && Number(task.bulkReward || 0) > Number(task.reward || 0)) bodyText += "\nBulk Rate: " + RUPEE + Number(task.bulkReward).toFixed(2) + " from completion #" + Number(task.bulkThreshold);
  if (autoRefer) {
    var stats = await Promise.all([
      TaskSubmission.countDocuments({ taskId: task.taskId }),
      TaskSubmission.countDocuments({ taskId: task.taskId, status: "Approved" }),
      TaskSubmission.countDocuments({ taskId: task.taskId, status: "Rejected" }),
      TaskSubmission.countDocuments({ taskId: task.taskId, status: "Pending" })
    ]);
    bodyText += "\nTarget Bot: @" + escapeHtml(task.targetBot || "Not Set") + "\nKeywords: " + escapeHtml(formatTaskKeywords(task.keywords));
    var verifiedTelegramIds = await TaskSubmission.distinct("verifiedTelegramUserId", { taskId: task.taskId, status: "Approved", verifiedTelegramUserId: { $ne: null } });
    var verifiedIdsText = verifiedTelegramIds.length ? "\nVerified Telegram IDs: " + verifiedTelegramIds.slice(0, 25).map(function(id) { return "<code>" + escapeHtml(id) + "</code>"; }).join(", ") + (verifiedTelegramIds.length > 25 ? " … (" + verifiedTelegramIds.length + " total)" : "") : "";
    bodyText += "\n\n📊 <b>SUBMISSION STATS</b>\nTotal: " + stats[0] + " · Approved: " + stats[1] + " · Rejected: " + stats[2] + " · Pending: " + stats[3] + verifiedIdsText + "\nTotal paid: " + RUPEE + (stats[1] * (Number(task.reward) || 0)).toFixed(2);
  } else {
    bodyText += "\nTask Type: " + escapeHtml(task.taskType || "photo") + "\nAlert Channel: " + escapeHtml(task.alertChannel || "Not Set");
    if (task.expiresAt) bodyText += "\nExpires: " + formatDateTime(task.expiresAt);
  }
  var kb = new InlineKeyboard()
    .row({ text: "✏️ Edit Task", callback_data: "task_edit_" + task.taskId, style: "primary" })
    .row({ text: "🗑️ Delete Task", callback_data: "task_delete_" + task.taskId, style: "danger" })
    .row({ text: "🔙 Back to Manage Tasks", callback_data: "manage_tasks_menu", style: "primary" });
  var message = "<b>Task Details & Statistics</b>\n\n<blockquote>" + bodyText + "</blockquote>";
  if (ctx.callbackQuery) await ctx.editMessageText(message, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
  else await ctx.reply(message, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

async function renderTaskEditPage(ctx, taskId) {
  var task = await Task.findOne({ taskId: taskId }).lean();
  if (!task) return ctx.answerCallbackQuery({ text: "Task not found", show_alert: true }).catch(() => { });
  var autoRefer = task.verifyMode === "auto_refer";
  var body = "🆔 <code>" + escapeHtml(task.taskId) + "</code>\n📄 " + escapeHtml(task.title || "Untitled") + "\n💰 Reward: " + RUPEE + Number(task.reward || 0).toFixed(2) + "\n🔗 Link: " + escapeHtml(task.link || "Not Set") + "\n📝 Description: " + escapeHtml(task.description || "Not Set");
  if (!autoRefer && Number(task.bulkThreshold || 0) > 0 && Number(task.bulkReward || 0) > Number(task.reward || 0)) body += "\n📈 Bulk Rate: " + RUPEE + Number(task.bulkReward).toFixed(2) + " from completion #" + Number(task.bulkThreshold);
  var kb = new InlineKeyboard()
    .row(
      { text: autoRefer ? "📸 Screenshot Proof" : "📸 Screenshot Proof ✓", callback_data: "task_set_mode_screenshot_" + task.taskId, style: autoRefer ? "primary" : "success" },
      { text: autoRefer ? "🤖 Auto Refer Verify ✓" : "🤖 Auto Refer Verify", callback_data: "task_set_mode_auto_refer_" + task.taskId, style: autoRefer ? "success" : "primary" }
    )
    .row({ text: "✏️ Edit Title", callback_data: "task_edit_title_" + task.taskId, style: "primary" }, { text: "💰 Edit Reward", callback_data: "task_edit_reward_" + task.taskId, style: "primary" })
    .row({ text: "🔗 Edit Link", callback_data: "task_edit_link_" + task.taskId, style: "primary" }, { text: "📝 Edit Description", callback_data: "task_edit_desc_" + task.taskId, style: "primary" });
  if (autoRefer) {
    body += "\n\n🤖 Target Bot: @" + escapeHtml(task.targetBot || "Not Set") + "\n🔤 Keywords: " + escapeHtml(formatTaskKeywords(task.keywords));
    kb.row({ text: "Set Target Bot", callback_data: "ar_edit_target_" + task.taskId, style: "primary" }, { text: "Set Keywords", callback_data: "ar_edit_keywords_" + task.taskId, style: "primary" });
  } else {
    body += "\n📢 Alert Channel: " + escapeHtml(task.alertChannel || "Not Set") + "\n🏷 Task Type: " + escapeHtml(task.taskType || "photo");
    kb.row({ text: "Edit Alert Channel", callback_data: "task_edit_channel_" + task.taskId, style: "primary" }, { text: "Toggle Proof Type", callback_data: "task_edit_type_" + task.taskId, style: "primary" });
  }
  kb.row({ text: "🗑️ Delete Task", callback_data: "task_delete_" + task.taskId, style: "danger" })
    .row({ text: "🔙 Back to Manage Tasks", callback_data: "manage_tasks_menu", style: "primary" });
  await ctx.editMessageText("<b>Edit Task · " + (autoRefer ? "Auto Refer Verify" : "Screenshot Proof") + "</b>\n\n<blockquote>" + body + "</blockquote>", { parse_mode: "HTML", reply_markup: kb }).catch(() => { });
}

bot.callbackQuery(/^(?:task_view_|view_task_)/, async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var taskId = ctx.callbackQuery.data.replace(/^task_view_|^view_task_/, "");
  await renderTaskDetails(ctx, taskId);
});

bot.callbackQuery(/^(?:task_edit_(?!title_|reward_|link_|desc_|channel_|type_)|edit_task_)/, async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var taskId = ctx.callbackQuery.data.replace(/^task_edit_|^edit_task_/, "");
  await renderTaskEditPage(ctx, taskId);
});

bot.callbackQuery(/^task_set_mode_(screenshot|auto_refer)_(.+)$/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var match = ctx.callbackQuery.data.match(/^task_set_mode_(screenshot|auto_refer)_(.+)$/);
  var mode = match[1], taskId = match[2];
  var update = mode === "auto_refer" ? { verifyMode: "auto_refer", taskType: "refer" } : { verifyMode: "screenshot", taskType: "photo" };
  var task = await Task.findOneAndUpdate({ taskId: taskId }, { $set: update }, { new: true }).lean();
  if (!task) return ctx.answerCallbackQuery({ text: "Task not found", show_alert: true }).catch(() => { });
  await ctx.answerCallbackQuery({ text: mode === "auto_refer" ? "Auto Refer Verify selected" : "Screenshot Proof selected" }).catch(() => { });
  await renderTaskEditPage(ctx, taskId);
});

async function renderTaskAccountPicker(ctx, taskId, isDraft) {
  if (!(await isOwner(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Only the bot owner can manage linked Telegram accounts", show_alert: true }).catch(() => { });
  var accounts = await LinkedTelegramAccount.find({ adminId: MAIN_OWNER_ID, isHidden: { $ne: true } }).sort({ createdAt: -1 }).limit(20).lean();
  var kb = new InlineKeyboard();
  accounts.forEach(function(account) {
    var label = linkedTaskAccountLabel(account).slice(0, 60);
    var accountId = String(account._id);
    kb.row({ text: "👤 " + label, callback_data: (isDraft ? "ar_pickdraft_" : "ar_pick_" + taskId + "_") + accountId, style: "primary" });
  });
  kb.row({ text: "Clear selected account", callback_data: isDraft ? "ar_pickdraft_none" : "ar_pick_" + taskId + "_none", style: "danger" });
  kb.row({ text: "Back", callback_data: isDraft ? "task_create_start" : "task_edit_" + taskId, style: "primary" });
  var text = accounts.length ? "<b>Select a Linked Telegram Account</b>\n\nOnly visible owner-linked accounts are listed." : "<b>No visible linked Telegram accounts</b>\n\nThe owner can link or unhide an account in Account Manager.";
  await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb }).catch(() => { });
}

bot.callbackQuery(/^auto_refer_settings_/, async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderTaskEditPage(ctx, ctx.callbackQuery.data.replace("auto_refer_settings_", ""));
});

bot.callbackQuery(/^switch_screenshot_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var taskId = ctx.callbackQuery.data.replace("switch_screenshot_", "");
  await Task.updateOne({ taskId: taskId }, { $set: { verifyMode: "screenshot", taskType: "photo" } });
  await ctx.answerCallbackQuery({ text: "Switched to Screenshot Proof" }).catch(() => { });
  await renderTaskEditPage(ctx, taskId);
});

bot.callbackQuery(/^ar_edit_target_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var taskId = ctx.callbackQuery.data.replace("ar_edit_target_", "");
  userState[ctx.from.id] = "AUTO_REFER_SET_TARGET_" + taskId;
  await ctx.answerCallbackQuery().catch(() => { });
  await ctx.editMessageText("Send the target bot username or t.me link.\n\nExample: <code>@target_bot</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "auto_refer_settings_" + taskId, style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery(/^ar_edit_keywords_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var taskId = ctx.callbackQuery.data.replace("ar_edit_keywords_", "");
  userState[ctx.from.id] = "AUTO_REFER_SET_KEYWORDS_" + taskId;
  await ctx.answerCallbackQuery().catch(() => { });
  await ctx.editMessageText("Send comma-separated keywords. Send <code>-</code> to clear the filter.\n\nExample: approved, joined, verified", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "auto_refer_settings_" + taskId, style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("ar_draft_target", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var draft = global.taskCreation && global.taskCreation[ctx.from.id];
  if (!draft || draft.verifyMode !== "auto_refer") return ctx.answerCallbackQuery({ text: "Draft expired", show_alert: true }).catch(() => { });
  userState[ctx.from.id] = "AUTO_REFER_DRAFT_TARGET";
  await ctx.answerCallbackQuery().catch(() => { });
  await ctx.editMessageText("Send the target bot username or t.me link.\n\nExample: <code>@target_bot</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("ar_draft_keywords", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var draft = global.taskCreation && global.taskCreation[ctx.from.id];
  if (!draft || draft.verifyMode !== "auto_refer") return ctx.answerCallbackQuery({ text: "Draft expired", show_alert: true }).catch(() => { });
  userState[ctx.from.id] = "AUTO_REFER_DRAFT_KEYWORDS";
  await ctx.answerCallbackQuery().catch(() => { });
  await ctx.editMessageText("Send comma-separated keywords. Send <code>-</code> to clear the filter.", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("ar_draft_select_account", async (ctx) => {
  if (!(await isOwner(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Only the owner can select linked Telegram accounts", show_alert: true }).catch(() => { });
  await ctx.answerCallbackQuery().catch(() => { });
  var draft = global.taskCreation && global.taskCreation[ctx.from.id];
  if (!draft || draft.verifyMode !== "auto_refer") return ctx.answerCallbackQuery({ text: "Draft expired", show_alert: true }).catch(() => { });
  await renderTaskAccountPicker(ctx, draft.taskId, true);
});

bot.callbackQuery(/^ar_pickdraft_/, async (ctx) => {
  if (!(await isOwner(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Owner only", show_alert: true }).catch(() => { });
  var draft = global.taskCreation && global.taskCreation[ctx.from.id];
  if (!draft || draft.verifyMode !== "auto_refer") return ctx.answerCallbackQuery({ text: "Draft expired", show_alert: true }).catch(() => { });
  var accountId = ctx.callbackQuery.data.replace("ar_pickdraft_", "");
  if (accountId === "none") {
    draft.telegramAccountId = "";
    draft.telegramAccount = "";
  } else {
    if (!/^[a-f0-9]{24}$/i.test(accountId)) return ctx.answerCallbackQuery({ text: "Invalid account", show_alert: true }).catch(() => { });
    var account = await LinkedTelegramAccount.findOne({ _id: accountId, adminId: MAIN_OWNER_ID, isHidden: { $ne: true } }).lean();
    if (!account) return ctx.answerCallbackQuery({ text: "Account unavailable", show_alert: true }).catch(() => { });
    draft.telegramAccountId = String(account._id);
    draft.telegramAccount = linkedTaskAccountLabel(account);
  }
  await ctx.answerCallbackQuery({ text: "Account selection saved" }).catch(() => { });
  await renderCreateTaskPanel(ctx);
});

bot.callbackQuery(/^ar_select_account_/, async (ctx) => {
  if (!(await isOwner(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Only the owner can select linked Telegram accounts", show_alert: true }).catch(() => { });
  var taskId = ctx.callbackQuery.data.replace("ar_select_account_", "");
  await ctx.answerCallbackQuery().catch(() => { });
  await renderTaskAccountPicker(ctx, taskId, false);
});

bot.callbackQuery(/^ar_pick_/, async (ctx) => {
  if (!(await isOwner(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Owner only", show_alert: true }).catch(() => { });
  var match = ctx.callbackQuery.data.match(/^ar_pick_(.+)_(none|[a-f0-9]{24})$/i);
  if (!match) return ctx.answerCallbackQuery({ text: "Invalid account selection", show_alert: true }).catch(() => { });
  var taskId = match[1], accountId = match[2];
  var update = { telegramAccountId: "", telegramAccount: "" };
  if (accountId !== "none") {
    var account = await LinkedTelegramAccount.findOne({ _id: accountId, adminId: MAIN_OWNER_ID, isHidden: { $ne: true } }).lean();
    if (!account) return ctx.answerCallbackQuery({ text: "Account unavailable", show_alert: true }).catch(() => { });
    update.telegramAccountId = String(account._id);
    update.telegramAccount = linkedTaskAccountLabel(account);
  }
  var result = await Task.findOneAndUpdate({ taskId: taskId, verifyMode: "auto_refer" }, { $set: update }, { new: true }).lean();
  if (!result) return ctx.answerCallbackQuery({ text: "Auto Refer task not found", show_alert: true }).catch(() => { });
  await ctx.answerCallbackQuery({ text: "Telegram account updated" }).catch(() => { });
  await renderTaskEditPage(ctx, taskId);
});

bot.callbackQuery(/^manage_tg_accounts(?:_|$)/, async (ctx) => {
  var data = ctx.callbackQuery.data;
  var taskId = data.indexOf("manage_tg_accounts_") === 0 ? data.replace("manage_tg_accounts_", "") : "";
  await showTaskTelegramAccountsLink(ctx, taskId ? "task_edit_" + taskId : "manage_tasks_menu");
});

bot.callbackQuery(/^(?:task_delete_|del_task_)/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var taskId = ctx.callbackQuery.data.replace(/^(?:task_delete_|del_task_)/, "");
  var task = await Task.findOne({ taskId: taskId }).lean();
  if (!task) {
    await ctx.answerCallbackQuery({ text: "Task not found", show_alert: true }).catch(() => { });
    return renderTaskManager(ctx);
  }
  await Task.deleteOne({ taskId: taskId });
  await logAdminAction(ctx.from.id, ctx.from.first_name || "Admin", "Task Deleted", task.title + " (" + task.taskId + ")", 0, null);
  await ctx.answerCallbackQuery({ text: "🗑️ Task Deleted!" }).catch(() => { });
  await renderTaskManager(ctx);
});

bot.callbackQuery(/^(?:task_toggle_|toggle_task_)/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var taskId = ctx.callbackQuery.data.replace(/^(?:task_toggle_|toggle_task_)/, "");
  var task = await Task.findOne({ taskId: taskId });
  if (!task) return ctx.answerCallbackQuery({ text: "Not found", show_alert: true }).catch(() => { });
  task.isActive = task.isActive === false ? true : false;
  await task.save();
  await ctx.answerCallbackQuery({ text: task.isActive ? "Activated" : "Deactivated" }).catch(() => { });
  await renderTaskManager(ctx);
});

bot.callbackQuery(/^task_edit_title_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var tId = ctx.callbackQuery.data.replace("task_edit_title_", "");
  userState[ctx.from.id] = "TASK_EDIT_TITLE_" + tId;
  await ctx.editMessageText("📝 Send new title:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "view_task_" + tId, style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^task_edit_reward_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var tId = ctx.callbackQuery.data.replace("task_edit_reward_", "");
  userState[ctx.from.id] = "TASK_EDIT_REWARD_" + tId;
  await ctx.editMessageText("📝 Send new reward:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "view_task_" + tId, style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^task_edit_link_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var tId = ctx.callbackQuery.data.replace("task_edit_link_", "");
  userState[ctx.from.id] = "TASK_EDIT_LINK_" + tId;
  await ctx.editMessageText("📝 Send new link:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "view_task_" + tId, style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^task_edit_desc_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var taskId = ctx.callbackQuery.data.replace("task_edit_desc_", "");
  userState[ctx.from.id] = "TASK_EDIT_DESC_" + taskId;
  await ctx.editMessageText("📝 Send the updated task description:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "view_task_" + taskId, style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery(/^task_edit_channel_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var tId = ctx.callbackQuery.data.replace("task_edit_channel_", "");
  userState[ctx.from.id] = "TASK_EDIT_CHANNEL_" + tId;
  await ctx.editMessageText("📝 Send new alert channel:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "view_task_" + tId, style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^task_edit_type_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var tId = ctx.callbackQuery.data.replace("task_edit_type_", "");
  var task = await Task.findOne({ taskId: tId });
  if (!task) return;
  var newType = (task.taskType || "photo") === "photo" ? "refer" : "photo";
  await Task.updateOne({ taskId: tId }, { taskType: newType });
  await ctx.answerCallbackQuery({ text: newType.toUpperCase() }).catch(() => { });
  await renderTaskEditPage(ctx, tId);
});

function createTaskDraft(userId, verifyMode) {
  var newTaskId = "T" + Date.now().toString().slice(-10);
  global.taskCreation = global.taskCreation || {};
  global.taskCreation[userId] = {
    taskId: newTaskId, title: null, reward: null, bulkEnabled: false, bulkThreshold: 0, bulkReward: 0, link: null, description: null,
    expiryMinutes: null, verifyMode: verifyMode === "auto_refer" ? "auto_refer" : "screenshot",
    targetBot: "", keywords: [], telegramAccountId: "", telegramAccount: ""
  };
  return newTaskId;
}

async function beginTaskCreation(ctx, verifyMode) {
  var mode = verifyMode === "auto_refer" ? "auto_refer" : "screenshot";
  var newTaskId = createTaskDraft(ctx.from.id, mode);
  var title = mode === "auto_refer" ? "Auto Refer Verify Task" : "Screenshot Proof Task";
  var note = mode === "auto_refer" ? "\nSet the target bot, optional keywords, and this task's verification group/channel in the next page." : "\nThe existing screenshot-proof task workflow is unchanged.";
  await ctx.editMessageText("<b>" + title + "</b>\n\nTask ID: <code>" + newTaskId + "</code>" + note, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Continue to Create Task", callback_data: "task_create_start", style: "success" }], [{ text: "Back", callback_data: "manage_tasks_menu", style: "primary" }]] } }).catch(() => { });
}

bot.callbackQuery("adm_create_task", async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await beginTaskCreation(ctx, "screenshot");
});

bot.callbackQuery("adm_create_auto_refer_task", async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await beginTaskCreation(ctx, "auto_refer");
});

bot.callbackQuery("task_create_start", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderCreateTaskPanel(ctx);
});

async function renderCreateTaskPanel(ctx) {
  var temp = global.taskCreation && global.taskCreation[ctx.from.id];
  if (!temp) return ctx.answerCallbackQuery({ text: "Session expired", show_alert: true }).catch(() => { });
  var autoRefer = temp.verifyMode === "auto_refer";
  var bulkEnabled = !autoRefer && temp.bulkEnabled === true;
  var bodyText = "Task ID: <code>" + escapeHtml(temp.taskId) + "</code>\nMode: " + (autoRefer ? "🤖 Auto Refer Verify" : "📸 Screenshot Proof") + "\n\nTask Name: " + escapeHtml(temp.title || "Not Set") + " " + (temp.title ? "✅" : "—") + "\nReward before bulk threshold: " + (temp.reward ? RUPEE + Number(temp.reward).toFixed(2) : "Not Set") + " " + (temp.reward ? "✅" : "—") + "\nLink: " + escapeHtml(temp.link || "Not Set") + " " + (temp.link ? "✅" : "—") + "\nDescription: " + escapeHtml(temp.description || "Not Set") + "\nBulk System: " + (bulkEnabled ? "ON" : "OFF") + (bulkEnabled ? "\nMinimum approved completion: " + (temp.bulkThreshold || "Not Set") + "\nBulk reward: " + (temp.bulkReward ? RUPEE + Number(temp.bulkReward).toFixed(2) : "Not Set") : "") + "\nTime Limit: " + (temp.expiryMinutes ? formatMinutes(temp.expiryMinutes) : "Not Set");
  var text = "<b>Create New " + (autoRefer ? "Auto Refer" : "Screenshot Proof") + " Task</b>\n\n<blockquote>" + bodyText + "</blockquote>";
  var kb = new InlineKeyboard()
    .row({ text: "Task Name", callback_data: "task_field_name", style: "primary" });
  if (autoRefer || !bulkEnabled) kb.row({ text: "Reward", callback_data: "task_field_reward", style: "primary" });
  kb.row({ text: autoRefer ? "Start Bot URL" : "Task Link", callback_data: "task_field_link", style: "primary" })
    .row({ text: "Description", callback_data: "task_field_desc", style: "primary" });
  if (autoRefer) {
    bodyText += "\nTarget Bot: " + escapeHtml(temp.targetBot || "Not Set") + "\nKeywords: " + escapeHtml(formatTaskKeywords(temp.keywords));
    text = "<b>Create New Auto Refer Verify Task</b>\n\n<blockquote>" + bodyText + "</blockquote>";
    kb.row({ text: "🤖 Set Target Bot", callback_data: "ar_draft_target", style: "primary" })
      .row({ text: "🔤 Set Keywords", callback_data: "ar_draft_keywords", style: "primary" });
  } else {
    kb.row({ text: "Bulk System: " + (bulkEnabled ? "ON" : "OFF"), callback_data: "task_bulk_toggle", style: bulkEnabled ? "success" : "primary" });
    if (bulkEnabled) kb.row({ text: "Set minimum count / bulk reward", callback_data: "task_field_bulk", style: "primary" });
    kb.row({ text: "Time Limit", callback_data: "task_field_timelimit", style: "primary" });
  }
  text = "<b>Create New " + (autoRefer ? "Auto Refer Verify" : "Screenshot Proof") + " Task</b>\n\n<blockquote>" + bodyText + "</blockquote>";
  kb.row({ text: "Generate", callback_data: "task_field_submit", style: "success" })
    .row({ text: "Back", callback_data: autoRefer ? "tasks_mode_auto_refer" : "tasks_mode_screenshot", style: "primary" });
  if (ctx.callbackQuery) await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
  else await ctx.reply(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

bot.callbackQuery("task_field_name", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "TASK_FIELD_NAME";
  await ctx.editMessageText(toSmallCaps("Enter Task Name") + "\n\nSend the task name:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("task_field_reward", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "TASK_FIELD_REWARD";
  await ctx.editMessageText(toSmallCaps("Enter Reward") + "\n\nSend amount in INR:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("task_bulk_toggle", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var temp = global.taskCreation && global.taskCreation[ctx.from.id];
  if (!temp || temp.verifyMode === "auto_refer") return ctx.answerCallbackQuery({ text: "Bulk System is only available for Screenshot Proof tasks", show_alert: true }).catch(() => { });
  if (!temp.bulkEnabled && !(Number(temp.reward) > 0)) return ctx.answerCallbackQuery({ text: "Set the normal reward first, then turn on Bulk System", show_alert: true }).catch(() => { });
  temp.bulkEnabled = !temp.bulkEnabled;
  if (!temp.bulkEnabled) { temp.bulkThreshold = 0; temp.bulkReward = 0; }
  await ctx.answerCallbackQuery({ text: "Bulk System " + (temp.bulkEnabled ? "ON" : "OFF") }).catch(() => { });
  await renderCreateTaskPanel(ctx);
});

bot.callbackQuery("task_field_bulk", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var temp = global.taskCreation && global.taskCreation[ctx.from.id];
  if (!temp || temp.verifyMode === "auto_refer" || !temp.bulkEnabled) return ctx.answerCallbackQuery({ text: "Turn Bulk System ON first", show_alert: true }).catch(() => { });
  userState[ctx.from.id] = "TASK_FIELD_BULK_THRESHOLD";
  await ctx.editMessageText("<b>Set Bulk System</b>\n\nSend the minimum approved completion number where the higher reward starts. Example: 2 means the first approval uses the normal reward; completion 2 onward uses the Bulk reward.", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("task_field_link", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "TASK_FIELD_LINK";
  await ctx.editMessageText(toSmallCaps("Enter Task Link") + "\n\nSend the link:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("task_field_desc", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "TASK_FIELD_DESC";
  await ctx.editMessageText(toSmallCaps("Enter Description") + "\n\nSend description (optional):", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("task_field_timelimit", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var kb = new InlineKeyboard()
    .row({ text: "5 Minutes", callback_data: "task_tl_5", style: "primary" })
    .row({ text: "10 Minutes", callback_data: "task_tl_10", style: "primary" })
    .row({ text: "30 Minutes", callback_data: "task_tl_30", style: "primary" })
    .row({ text: "1 Hour", callback_data: "task_tl_60", style: "primary" })
    .row({ text: "1 Day", callback_data: "task_tl_1440", style: "primary" })
    .row({ text: "Custom Time", callback_data: "task_tl_custom", style: "primary" })
    .row({ text: "Back", callback_data: "task_create_start", style: "primary" });
  await ctx.editMessageText("<b>Time Limit</b>\n\nSelect task expiry time:", { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery(/^task_tl_(\d+)$/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var minutes = parseInt(ctx.callbackQuery.data.replace("task_tl_", ""), 10);
  var temp = global.taskCreation && global.taskCreation[ctx.from.id];
  if (!temp) return ctx.answerCallbackQuery({ text: "Session expired", show_alert: true }).catch(() => { });
  temp.expiryMinutes = minutes;
  await ctx.editMessageText(toSmallCaps("Successfully Added") + "\n\nTime Limit: " + formatMinutes(minutes), { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("task_tl_custom", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "TASK_FIELD_CUSTOM_TIME";
  await ctx.editMessageText("Custom Time Limit\n\nSend time in minutes:\n\nExamples:\n• 5    (5 minutes)\n• 60   (1 hour)\n• 1440 (1 day)", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_field_timelimit", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("task_field_submit", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var temp = global.taskCreation && global.taskCreation[ctx.from.id];
  if (!temp) return ctx.answerCallbackQuery({ text: "Session expired", show_alert: true }).catch(() => { });
  var missing = [];
  if (!temp.title) missing.push("Task Name");
  if (!temp.reward) missing.push("Reward");
  if (!temp.link) missing.push("Link");
  if (temp.verifyMode === "auto_refer" && !temp.targetBot) missing.push("Target Bot");
  if (temp.verifyMode === "screenshot" && temp.bulkEnabled && (!Number.isInteger(Number(temp.bulkThreshold)) || Number(temp.bulkThreshold) < 1 || !Number.isFinite(Number(temp.bulkReward)) || Number(temp.bulkReward) <= Number(temp.reward || 0))) missing.push("Bulk minimum completion count and a reward greater than the normal reward");
  if (missing.length > 0) return ctx.answerCallbackQuery({ text: "Missing: " + missing.join(", "), show_alert: true }).catch(() => { });
  var alertChannel = await getConfig("default_task_alert_channel", "Not Set");
  var expiresAt = null;
  if (temp.expiryMinutes && temp.expiryMinutes > 0) expiresAt = new Date(Date.now() + temp.expiryMinutes * 60 * 1000);
  var autoRefer = temp.verifyMode === "auto_refer";
  try {
    await Task.create({
      taskId: temp.taskId, title: temp.title, reward: temp.reward,
      bulkThreshold: !autoRefer && temp.bulkEnabled ? Number(temp.bulkThreshold || 0) : 0, bulkReward: !autoRefer && temp.bulkEnabled ? Number(temp.bulkReward || 0) : 0, link: temp.link,
      description: temp.description || "", taskType: autoRefer ? "refer" : "photo",
      verifyMode: autoRefer ? "auto_refer" : "screenshot",
      targetBot: autoRefer ? temp.targetBot : "", keywords: autoRefer ? (temp.keywords || []) : [],
      telegramAccountId: autoRefer ? (temp.telegramAccountId || "") : "",
      telegramAccount: autoRefer ? (temp.telegramAccount || "") : "",
      button: autoRefer ? { text: "Start Bot", url: temp.link } : null,
      alertChannel: alertChannel, isActive: true, isComplete: true, completedUsers: [],
      expiryMinutes: temp.expiryMinutes || 0, expiresAt: expiresAt
    });
    await logAdminAction(ctx.from.id, ctx.from.first_name || "Admin", "Task Created", temp.title, temp.reward);
    delete global.taskCreation[ctx.from.id];
    var bodyText = "Task ID: <code>" + escapeHtml(temp.taskId) + "</code>\nName: " + escapeHtml(temp.title) + "\nReward: " + RUPEE + Number(temp.reward).toFixed(2) + "\nLink: " + escapeHtml(temp.link) + "\nMode: " + (autoRefer ? "🤖 Auto Refer Verify" : "📸 Screenshot Proof") + "\n";
    if (autoRefer) bodyText += "Target Bot: @" + escapeHtml(temp.targetBot) + "\nKeywords: " + escapeHtml(formatTaskKeywords(temp.keywords));
    if (temp.description) bodyText += "Description: " + escapeHtml(temp.description) + "\n";
    if (temp.expiryMinutes) bodyText += "Time Limit: " + formatMinutes(temp.expiryMinutes) + "\n";
    else bodyText += "Time Limit: None\n";
    bodyText += "Alert Channel: " + escapeHtml(alertChannel);
    await ctx.editMessageText("<b>Task Created Successfully</b>\n\n<blockquote>" + bodyText + "</blockquote>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Task Details & Settings", callback_data: "view_task_" + temp.taskId, style: "primary" }], [{ text: "Back to Manage Tasks", callback_data: autoRefer ? "tasks_mode_auto_refer" : "tasks_mode_screenshot", style: "primary" }]] } }).catch(() => { });
  } catch (e) { await ctx.reply("Error: " + e.message).catch(() => { }); }
});

bot.callbackQuery("adm_search_task", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "TASK_SEARCH";
  await ctx.editMessageText("<b>Search Task</b>\n\nSend Task ID or Task Name:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_tasks_manager", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_status", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var pendingCount = await Withdrawal.countDocuments({ status: "Pending" });
  var text = "<b>Status</b>\n\n👇 Choose option:";
  var kb = new InlineKeyboard()
    .row({ text: "Live Balance Tracker", callback_data: "status_live_tracker", style: "primary" })
    .row({ text: "Users List", callback_data: "status_users_list", style: "primary" })
    .row({ text: "Live Fund", callback_data: "status_live_fund", style: "primary" })
    .row({ text: "New Users", callback_data: "adm_new_users", style: "primary" })
    .row({ text: "Withdraw Requests (" + pendingCount + ")", callback_data: "status_wd_requests", style: "primary" })
    .row({ text: "Withdraw Stats", callback_data: "status_wd_stats", style: "primary" })
    .row({ text: "Back to Admin", callback_data: "admin", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery("status_live_tracker", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderLiveBalanceTracker(ctx, 0);
});

async function renderLiveBalanceTracker(ctx, page) {
  if (page === undefined) page = 0;
  var perPage = 10;
  var totalUsers = await User.countDocuments({});
  var totalPages = Math.ceil(totalUsers / perPage);
  if (page < 0) page = 0;
  if (page >= totalPages) page = Math.max(0, totalPages - 1);
  var users = await User.find({}).sort({ balance: -1, createdAt: -1 }).skip(page * perPage).limit(perPage).lean();
  var totalBalanceArr = await User.aggregate([{ $group: { _id: null, total: { $sum: "$balance" } } }]);
  var totalBalance = totalBalanceArr[0] ? totalBalanceArr[0].total : 0;
  var text = "<b>Live Balance Tracker</b>\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\nTotal Users: " + totalUsers + "\nTotal Balance: " + RUPEE + totalBalance.toFixed(2) + "\nPage: " + (page + 1) + "/" + (totalPages || 1) + "\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n<b>By Balance High to Low:</b>\n\n";
  users.forEach((u, i) => { text += (page * perPage + i + 1) + ". " + (u.firstName || "User") + "\n   ID: <code>" + u.userId + "</code>\n   Balance: " + formatBalance(u.balance) + "\n\n"; });
  text += "👇 Tap to open profile:";
  var kb = new InlineKeyboard();
  for (var i = 0; i < users.length; i++) {
    var u = users[i];
    var name = (u.firstName || "User").substring(0, 15);
    var amount = formatBalance(u.balance);
    kb.row({ text: name + " · " + amount, url: "tg://user?id=" + u.userId, style: "primary" });
  }
  var navRow = [];
  if (page > 0) navRow.push({ text: "◀️", callback_data: "status_lb_page_" + (page - 1), style: "primary" });
  navRow.push({ text: "🔄", callback_data: "status_lb_page_" + page, style: "primary" });
  if (page < totalPages - 1) navRow.push({ text: "▶️", callback_data: "status_lb_page_" + (page + 1), style: "primary" });
  kb.row(...navRow);
  kb.row({ text: "Back", callback_data: "adm_status", style: "primary" });
  if (ctx.callbackQuery) await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
  else await ctx.reply(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

bot.callbackQuery(/^status_lb_page_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var page = parseInt(ctx.callbackQuery.data.replace("status_lb_page_", ""), 10);
  await renderLiveBalanceTracker(ctx, page);
});

bot.callbackQuery("status_users_list", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderUsersList(ctx, 0);
});

async function renderUsersList(ctx, page) {
  if (page === undefined) page = 0;
  var perPage = 10;
  var totalUsers = await User.countDocuments({});
  var totalPages = Math.ceil(totalUsers / perPage);
  if (page < 0) page = 0;
  if (page >= totalPages) page = Math.max(0, totalPages - 1);
  var users = await User.find({}).sort({ createdAt: -1 }).skip(page * perPage).limit(perPage).lean();
  var activeCount = await User.countDocuments({ isBanned: false });
  var bannedCount = await User.countDocuments({ isBanned: true });
  var bodyText = "Total: " + totalUsers + "\n✅ Active: " + activeCount + "\n🚫 Banned: " + bannedCount + "\n📄 Page: " + (page + 1) + "/" + (totalPages || 1);
  var text = "<b>Users List</b>\n\n<blockquote>" + bodyText + "</blockquote>";
  var kb = new InlineKeyboard();
  for (var i = 0; i < users.length; i++) {
    var u = users[i];
    var name = (u.firstName || "User").substring(0, 12);
    var status = u.isBanned ? "🚫" : "✅";
    kb.row({ text: status + " " + name, callback_data: "userslist_view_" + u.userId, style: "primary" });
  }
  var navRow = [];
  if (page > 0) navRow.push({ text: "◀️", callback_data: "status_ul_page_" + (page - 1), style: "primary" });
  navRow.push({ text: "🔄", callback_data: "status_ul_page_" + page, style: "primary" });
  if (page < totalPages - 1) navRow.push({ text: "▶️", callback_data: "status_ul_page_" + (page + 1), style: "primary" });
  kb.row(...navRow);
  kb.row({ text: "Back", callback_data: "adm_status", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

bot.callbackQuery(/^status_ul_page_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var page = parseInt(ctx.callbackQuery.data.replace("status_ul_page_", ""), 10);
  await renderUsersList(ctx, page);
});

bot.callbackQuery(/^userslist_view_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var uid = parseInt(ctx.callbackQuery.data.replace("userslist_view_", ""), 10);
  var user = await User.findOne({ userId: uid }).lean();
  if (!user) return;
  var bodyText = "Name: " + (user.firstName || "User") + "\nID: " + uid + "\nBalance: " + formatBalance(user.balance) + "\nWithdrawn: " + RUPEE + (user.withdrawnTotal || 0).toFixed(2) + "\nStatus: " + (user.isBanned ? "🚫 Banned" : "✅ Active") + "\nJoined: " + formatDateTime(user.createdAt);
  var text = "<b>User Details</b>\n\n<blockquote>" + bodyText + "</blockquote>";
  var kb = new InlineKeyboard().row({ text: "Back", callback_data: "status_users_list", style: "primary" }, { text: "Admin Panel", callback_data: "admin", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery("status_live_fund", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var fund = await LiveFund.findOne({ key: "main_fund" }).lean();
  if (!fund) fund = await LiveFund.create({ key: "main_fund" });
  var totalUsers = await User.countDocuments({});
  var totalBalanceArr = await User.aggregate([{ $group: { _id: null, total: { $sum: "$balance" } } }]);
  var totalBalance = totalBalanceArr[0] ? totalBalanceArr[0].total : 0;
  var totalWdArr = await Withdrawal.aggregate([{ $match: { status: "Approved" } }, { $group: { _id: null, total: { $sum: "$amount" } } }]);
  var totalWd = totalWdArr[0] ? totalWdArr[0].total : 0;
  var running = (fund.totalFund || 0) - (fund.usedFund || 0);
  var usedPercent = fund.totalFund > 0 ? ((fund.usedFund / fund.totalFund) * 100).toFixed(1) : 0;
  var bodyText = "🏦 Bot Total Fund: " + RUPEE + totalBalance.toFixed(2) + "\n📤 Total Paid Out: " + RUPEE + totalWd.toFixed(2) + "\n👥 Total Users: " + totalUsers + "\n\n⚙️ Running Fund System\n📊 Status: " + (fund.isActive ? "🟢 ON" : "🔴 OFF") + "\n💰 Set Fund: " + RUPEE + (fund.totalFund || 0).toFixed(2) + "\n📉 Running: " + RUPEE + running.toFixed(2) + "\n📤 Used: " + RUPEE + (fund.usedFund || 0).toFixed(2) + " (" + usedPercent + "%)";
  var kb = new InlineKeyboard()
    .row({ text: "Set Fund", callback_data: "livefund_set", style: "primary" })
    .row({ text: fund.isActive ? "Turn OFF" : "Turn ON", callback_data: "livefund_toggle", style: fund.isActive ? "danger" : "success" })
    .row({ text: "Reset Fund", callback_data: "livefund_reset", style: "danger" })
    .row({ text: "View Payouts", callback_data: "livefund_payouts", style: "primary" })
    .row({ text: "Back", callback_data: "adm_status", style: "primary" });
  await ctx.editMessageText("<b>Live Fund</b>\n\n<blockquote>" + bodyText + "</blockquote>", { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery("livefund_set", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "LIVEFUND_WAIT_AMOUNT";
  await ctx.editMessageText("<b>Set Live Fund</b>\n\n📝 Send amount:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "status_live_fund", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("livefund_toggle", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var fund = await LiveFund.findOne({ key: "main_fund" });
  if (!fund) fund = await LiveFund.create({ key: "main_fund" });
  fund.isActive = !fund.isActive;
  fund.updatedAt = new Date();
  await fund.save();
  await ctx.answerCallbackQuery({ text: fund.isActive ? "ON" : "OFF" }).catch(() => { });
});

bot.callbackQuery("livefund_reset", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  await LiveFund.findOneAndUpdate({ key: "main_fund" }, { totalFund: 0, usedFund: 0, updatedAt: new Date() }, { upsert: true });
  await ctx.answerCallbackQuery({ text: "Reset!" }).catch(() => { });
});

bot.callbackQuery("livefund_payouts", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var recent = await Withdrawal.find({ status: "Approved" }).sort({ approvedAt: -1 }).limit(10).lean();
  var bodyText = "";
  if (recent.length === 0) bodyText = "No payouts yet.";
  else {
    for (var i = 0; i < recent.length; i++) {
      var w = recent[i];
      var u = await User.findOne({ userId: w.userId }).lean();
      bodyText += (u ? (u.firstName || "User") : "User") + " — " + RUPEE + w.amount.toFixed(2) + "\n<code>" + w.userId + "</code> | " + formatDateTime(w.approvedAt || w.createdAt) + "\n\n";
    }
  }
  await ctx.editMessageText("<b>Recent Payouts</b>\n\n<blockquote>" + bodyText + "</blockquote>", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "status_live_fund", style: "primary" }]] }, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery("adm_new_users", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderNewUsers(ctx, 0);
});

async function renderNewUsers(ctx, page) {
  if (page === undefined) page = 0;
  var perPage = 10;
  var totalUsers = await User.countDocuments({});
  var totalPages = Math.ceil(totalUsers / perPage);
  if (page < 0) page = 0;
  if (page >= totalPages) page = Math.max(0, totalPages - 1);
  var users = await User.find({}).sort({ createdAt: -1 }).skip(page * perPage).limit(perPage).lean();
  var today = new Date(); today.setHours(0, 0, 0, 0);
  var weekAgo = new Date(); weekAgo.setDate(weekAgo.getDate() - 7);
  var todayCount = await User.countDocuments({ createdAt: { $gte: today } });
  var weekCount = await User.countDocuments({ createdAt: { $gte: weekAgo } });
  var bodyText = "📊 Total Users: " + totalUsers + "\n📅 Today: " + todayCount + "\n📅 This Week: " + weekCount + "\n📄 Page: " + (page + 1) + "/" + (totalPages || 1);
  var text = "<b>New Users</b>\n\n<blockquote>" + bodyText + "</blockquote>";
  var kb = new InlineKeyboard();
  for (var i = 0; i < users.length; i++) {
    var u = users[i];
    var name = (u.firstName || "User").substring(0, 15);
    kb.row({ text: name + " — " + u.userId, callback_data: "newuser_detail_" + u.userId, style: "primary" });
  }
  var navRow = [];
  if (page > 0) navRow.push({ text: "◀️", callback_data: "newusers_page_" + (page - 1), style: "primary" });
  navRow.push({ text: "🔄", callback_data: "newusers_page_" + page, style: "primary" });
  if (page < totalPages - 1) navRow.push({ text: "▶️", callback_data: "newusers_page_" + (page + 1), style: "primary" });
  kb.row(...navRow);
  kb.row({ text: "Back", callback_data: "adm_status", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

bot.callbackQuery(/^newusers_page_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var page = parseInt(ctx.callbackQuery.data.replace("newusers_page_", ""), 10);
  await renderNewUsers(ctx, page);
});

bot.callbackQuery(/^newuser_detail_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var uid = parseInt(ctx.callbackQuery.data.replace("newuser_detail_", ""), 10);
  var u = await User.findOne({ userId: uid }).lean();
  if (!u) return ctx.answerCallbackQuery({ text: "User not found", show_alert: true }).catch(() => { });
  var bodyText = "Name: " + (u.firstName || "Unknown") + "\nUser ID: " + u.userId + "\nUsername: " + (u.username ? "@" + u.username : "No username") + "\n\n🕐 Started Bot:\n" + formatDateTime(u.createdAt);
  var kb = new InlineKeyboard().row({ text: "Back", callback_data: "adm_new_users", style: "primary" }, { text: "Admin Panel", callback_data: "admin", style: "primary" });
  await ctx.editMessageText("<b>User Details</b>\n\n<blockquote>" + bodyText + "</blockquote>", { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery("status_wd_requests", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var withdrawals = await Withdrawal.find({ status: "Pending" }).sort({ createdAt: -1 }).limit(30).lean();
  if (withdrawals.length === 0) return ctx.editMessageText("<b>Withdraw Requests</b>\n\n<blockquote>No pending requests</blockquote>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_status", style: "primary" }]] } }).catch(() => { });
  var bodyText = "Pending: " + withdrawals.length + "\n\nClick to approve:";
  var text = "<b>Withdraw Requests</b>\n\n<blockquote>" + bodyText + "</blockquote>";
  var kb = new InlineKeyboard();
  for (var i = 0; i < withdrawals.length; i++) {
    var w = withdrawals[i];
    var u = await User.findOne({ userId: w.userId }).lean();
    var name = u ? (u.firstName || "User") : "User";
    var label = name + " — " + RUPEE + w.amount + " (" + w.method + ")";
    if (label.length > 30) label = label.substring(0, 30) + "..";
    kb.row({ text: label, callback_data: "status_wd_view_" + w.withdrawalId, style: "primary" });
  }
  kb.row({ text: "Back", callback_data: "adm_status", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery(/^status_wd_view_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var wdId = ctx.callbackQuery.data.replace("status_wd_view_", "");
  var wd = await Withdrawal.findOne({ withdrawalId: wdId }).lean();
  if (!wd) return ctx.answerCallbackQuery({ text: "Not found", show_alert: true }).catch(() => { });
  var userLink = '<a href="tg://user?id=' + wd.userId + '"><b>' + wd.userId + '</b></a>';
  var fullDetails = wd.details;
  var methodDisplay = wd.method.toUpperCase();
  var methodIcon = wd.method.toLowerCase() === "upi" ? "⚡" : wd.method.toLowerCase() === "bank" ? "🏦" : "🎁";
  var taxAmount = wd.taxAmount || 0;
  var netAmount = wd.netAmount || (wd.amount - taxAmount);
  var text = "⚠️ <b>New " + methodDisplay + " Payout Request!</b> <code>(#" + wd.userWithdrawalCount + ")</code>\n\nUser : " + userLink + "\nRequest Amount : " + RUPEE + "<code>" + wd.amount + "</code>\nAmount After Tax : " + RUPEE + "<code>" + netAmount.toFixed(2) + "</code>\n" + methodIcon + " <b>" + methodDisplay + " ID :</b> <tg-spoiler><code>" + fullDetails + "</code></tg-spoiler>\n\n📊 <b>Status:</b> ⏳ Pending";
  var kb = new InlineKeyboard()
    .row({ text: "Approve ✅", callback_data: "wd_app_" + wd.withdrawalId, style: "success" })
    .row({ text: "Reject ❌", callback_data: "wd_rej_" + wd.withdrawalId, style: "danger" })
    .row({ text: "💰 Fund Verify", callback_data: "fund_verify_" + wd.userId, style: "primary" })
    .row({ text: "🔍 Track Status", callback_data: "track_status_" + wd.withdrawalId, style: "primary" })
    .row({ text: "Back", callback_data: "status_wd_requests", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});


bot.callbackQuery("status_wd_stats", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var total = await Withdrawal.countDocuments({});
  var approved = await Withdrawal.countDocuments({ status: "Approved" });
  var pending = await Withdrawal.countDocuments({ status: "Pending" });
  var rejected = await Withdrawal.countDocuments({ status: "Rejected" });
  var totalPayoutArr = await Withdrawal.aggregate([{ $match: { status: "Approved" } }, { $group: { _id: null, total: { $sum: "$amount" } } }]);
  var totalPayout = totalPayoutArr[0] ? totalPayoutArr[0].total : 0;
  var bodyText = "Total Requests: " + total + "\nApproved: " + approved + "\nPending: " + pending + "\nRejected: " + rejected + "\n\nTotal Payout: " + RUPEE + totalPayout.toFixed(2) + "\n\nBy Method:\n";
  var methodNames = ["UPI", "BANK", "AMAZON", "REDEEM"];
  for (var i = 0; i < methodNames.length; i++) {
    var count = await Withdrawal.countDocuments({ method: methodNames[i], status: "Approved" });
    if (count > 0) {
      var amtArr = await Withdrawal.aggregate([{ $match: { method: methodNames[i], status: "Approved" } }, { $group: { _id: null, total: { $sum: "$amount" } } }]);
      bodyText += methodNames[i] + ": " + count + " — " + RUPEE + (amtArr[0] ? amtArr[0].total : 0).toFixed(2) + "\n";
    }
  }
  await ctx.editMessageText("<b>Withdraw Stats</b>\n\n<blockquote>" + bodyText + "</blockquote>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_status", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_recent_actions", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var logs = await AdminLog.find({}).sort({ createdAt: -1 }).limit(15).lean();
  var bodyText = "";
  if (logs.length === 0) bodyText = "No actions yet.";
  else {
    for (var i = 0; i < logs.length; i++) {
      var log = logs[i];
      bodyText += (i + 1) + ". " + log.adminName + "\n   " + log.action + (log.details ? ": " + log.details : "") + "\n   " + formatDateTime(log.createdAt) + "\n\n";
    }
  }
  var kb = new InlineKeyboard().row({ text: "Refresh", callback_data: "adm_recent_actions", style: "primary" }).row({ text: "Back", callback_data: "admin", style: "primary" });
  await ctx.editMessageText("<b>Recent Admin Actions</b>\n\n<blockquote>" + bodyText + "</blockquote>", { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery("adm_manage_channels", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderManageChannels(ctx);
});

async function renderManageChannels(ctx) {
  var channels = await Channel.find({ isActive: true }).sort({ order: 1, addedAt: 1 }).lean();
  var socialLinks = await SocialLink.find({}).lean();
  var bannedAllowed = await getConfig("banned_in_channel_allowed", true);
  var nonAdminBypass = await getConfig("non_admin_channels_bypass", true);
  var showMode = await getConfig("show_mode", "all");
  var text = "📢 <b>Here You Can Manage Your Channels And Social Links</b>\n\nClick On A Channel Or Social Link To Set An Invite Link For Private Channels And Edit Social Link.";
  var kb = new InlineKeyboard();
  for (var i = 0; i < channels.length; i++) {
    var ch = channels[i];
    var shortName = (ch.displayName || ch.channelId).substring(0, 8);
    var visibility = ch.isHidden ? "🙈" : "👀";
    kb.row(
      { text: shortName, callback_data: "ch_edit_" + ch.channelId, style: "primary" },
      { text: "❌", callback_data: "ch_del_" + ch.channelId, style: "danger" },
      { text: "▲", callback_data: "ch_up_" + ch.channelId, style: "primary" },
      { text: "▼", callback_data: "ch_down_" + ch.channelId, style: "primary" },
      { text: visibility, callback_data: "ch_toggle_" + ch.channelId, style: "primary" }
    );
  }
  for (var j = 0; j < socialLinks.length; j++) {
    var s = socialLinks[j];
    var sName = s.name.substring(0, 10);
    kb.row({ text: sName, callback_data: "sl_edit_" + s._id, style: "primary" }, { text: "❌", callback_data: "sl_del_" + s._id, style: "danger" });
  }
  kb.row({ text: "➕ Add Channels", callback_data: "adm_add_channel", style: "success" })
    .row({ text: "➕ Add Payout Channel", callback_data: "adm_add_payout_channel", style: "success" })
    .row({ text: "➕ Add Social Media Links", callback_data: "adm_add_social_link", style: "success" })
    .row({ text: "📢 Broadcast To Channels", callback_data: "adm_broadcast_channels", style: "primary" })
    .row({ text: "⚡ New User Join Channels", callback_data: "adm_new_user_join", style: "primary" })
    .row({ text: "🛡 Banned In Channel ~ " + (bannedAllowed ? "✅ Allowed" : "❌ Not Allowed"), callback_data: "adm_banned_in_channel", style: "primary" })
    .row({ text: "⚙ Non-Admin Channels ~ " + (nonAdminBypass ? "🟢 Bypass" : "🔴 Not Bypass"), callback_data: "adm_non_admin_channels", style: "primary" })
    .row({ text: "⚪ Show Mode: " + (showMode === "all" ? "All Channels" : "Not Joined Only"), callback_data: "adm_show_mode", style: "primary" })
    .row({ text: "Back", callback_data: "admin", style: "primary" });
  if (ctx.callbackQuery) await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
  else await ctx.reply(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

bot.callbackQuery("adm_add_channel", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "ADD_CHANNEL_WAIT";
  await ctx.editMessageText("<b>Add Channel</b>\n\nSend Your Channel User Name:\n\nExample:\n@mychannel\n-1001234567890", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_manage_channels", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^ch_del_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var chId = ctx.callbackQuery.data.replace("ch_del_", "");
  await Channel.deleteOne({ channelId: chId });
  await logAdminAction(ctx.from.id, ctx.from.first_name || "Admin", "Channel Deleted", chId, 0, null);
  await ctx.answerCallbackQuery({ text: "Removed!" }).catch(() => { });
  await renderManageChannels(ctx);
});

bot.callbackQuery(/^ch_up_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var chId = ctx.callbackQuery.data.replace("ch_up_", "");
  var channels = await Channel.find({ isActive: true }).sort({ order: 1, addedAt: 1 }).lean();
  var idx = channels.findIndex(function(c) { return c.channelId === chId; });
  if (idx > 0) {
    var currOrder = channels[idx].order || idx;
    var prevOrder = channels[idx - 1].order || (idx - 1);
    await Channel.updateOne({ channelId: chId }, { order: prevOrder });
    await Channel.updateOne({ channelId: channels[idx - 1].channelId }, { order: currOrder });
  }
  await ctx.answerCallbackQuery({ text: "⬆️" }).catch(() => { });
  await renderManageChannels(ctx);
});

bot.callbackQuery(/^ch_down_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var chId = ctx.callbackQuery.data.replace("ch_down_", "");
  var channels = await Channel.find({ isActive: true }).sort({ order: 1, addedAt: 1 }).lean();
  var idx = channels.findIndex(function(c) { return c.channelId === chId; });
  if (idx < channels.length - 1) {
    var currOrder = channels[idx].order || idx;
    var nextOrder = channels[idx + 1].order || (idx + 1);
    await Channel.updateOne({ channelId: chId }, { order: nextOrder });
    await Channel.updateOne({ channelId: channels[idx + 1].channelId }, { order: currOrder });
  }
  await ctx.answerCallbackQuery({ text: "⬇️" }).catch(() => { });
  await renderManageChannels(ctx);
});

bot.callbackQuery(/^ch_toggle_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var chId = ctx.callbackQuery.data.replace("ch_toggle_", "");
  var ch = await Channel.findOne({ channelId: chId });
  if (!ch) return;
  ch.isHidden = !ch.isHidden;
  await ch.save();
  await ctx.answerCallbackQuery({ text: ch.isHidden ? "🙈 Hidden" : "👀 Visible" }).catch(() => { });
  await renderManageChannels(ctx);
});

bot.callbackQuery(/^ch_edit_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var chId = ctx.callbackQuery.data.replace("ch_edit_", "");
  var ch = await Channel.findOne({ channelId: chId }).lean();
  if (!ch) return;
  userState[ctx.from.id] = "CH_EDIT_LINK_" + chId;
  await ctx.editMessageText("<b>Edit Channel</b>\n\nChannel: " + (ch.displayName || ch.channelId) + "\nCurrent Link: " + ch.inviteLink + "\n\nSend new invite link:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_manage_channels", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_add_payout_channel", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var current = await getConfig("payout_channel", null);
  if (!current || current === "Not Set") {
    var methodNames = ["upi", "bank", "wallet", "amazon", "redeem"];
    for (var i = 0; i < methodNames.length; i++) {
      var oldCh = await getConfig("payout_channel_" + methodNames[i], null);
      if (oldCh && oldCh !== "Not Set") { current = oldCh; break; }
    }
  }
  if (!current) current = "Not Set";
  userState[ctx.from.id] = "SET_PAYOUT_CHANNEL";
  await ctx.editMessageText("<b>Set Payout Channel</b>\n\nCurrent: <code>" + current + "</code>\n\nSend Your Payout Channel Link\n\nExample:\n@upi_payouts\n-1001234567890", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel ❌", callback_data: "adm_manage_channels", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_add_social_link", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "ADD_SOCIAL_LINK";
  await ctx.editMessageText("<b>Add Social Media Link</b>\n\nFormat: <code>Name | Link</code>\n\nExample:\n<code>Instagram | https://instagram.com/username</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_manage_channels", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^sl_del_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var id = ctx.callbackQuery.data.replace("sl_del_", "");
  await SocialLink.deleteOne({ _id: id });
  await logAdminAction(ctx.from.id, ctx.from.first_name || "Admin", "Social Link Deleted", id, 0, null);
  await ctx.answerCallbackQuery({ text: "Removed!" }).catch(() => { });
  await renderManageChannels(ctx);
});

bot.callbackQuery(/^sl_edit_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var id = ctx.callbackQuery.data.replace("sl_edit_", "");
  var s = await SocialLink.findById(id).lean();
  if (!s) return;
  userState[ctx.from.id] = "SL_EDIT_" + id;
  await ctx.editMessageText("<b>Edit Social Link</b>\n\nCurrent: " + s.name + " | " + s.link + "\n\nSend new: <code>Name | Link</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_manage_channels", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_broadcast_channels", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var channels = await Channel.find({ isActive: true }).lean();
  if (channels.length === 0) return ctx.answerCallbackQuery({ text: "No channels added!", show_alert: true }).catch(() => { });
  userState[ctx.from.id] = "BROADCAST_TO_CHANNELS";
  await ctx.editMessageText("<b>Broadcast To Channels</b>\n\n<blockquote>Total: " + channels.length + " channels</blockquote>\n\nSend your broadcast message:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_manage_channels", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_new_user_join", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var channels = await Channel.find({ isActive: true }).sort({ order: 1 }).lean();
  var totalUsers = await User.countDocuments({});
  var forceJoinEnabled = await getConfig("force_join_enabled", true);
  var bodyText = "Bot Total Users: " + totalUsers + "\nForce Join: " + (forceJoinEnabled ? "ON" : "OFF") + "\n\n";
  var kb = new InlineKeyboard();
  for (var i = 0; i < channels.length; i++) {
    var ch = channels[i];
    var joinedCount = await User.countDocuments({ joinedChannels: ch.channelId });
    bodyText += (ch.displayName || ch.channelId) + ": " + joinedCount + "\n";
    kb.row({ text: (ch.displayName || ch.channelId) + " (" + joinedCount + ")", callback_data: "nuj_ch_" + ch.channelId, style: "primary" });
  }
  kb.row({ text: forceJoinEnabled ? "Turn OFF Force Join" : "Turn ON Force Join", callback_data: "adm_toggle_force_join", style: "primary" });
  kb.row({ text: "Back", callback_data: "adm_manage_channels", style: "primary" });
  await ctx.editMessageText("<b>New User Join Channels</b>\n\n<blockquote>" + bodyText + "</blockquote>", { parse_mode: "HTML", reply_markup: kb }).catch(() => { });
});

bot.callbackQuery(/^nuj_ch_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var chId = ctx.callbackQuery.data.replace("nuj_ch_", "");
  var ch = await Channel.findOne({ channelId: chId }).lean();
  if (!ch) return;
  var users = await User.find({ joinedChannels: chId }).limit(50).lean();
  var bodyText = "Channel: " + (ch.displayName || chId) + "\nJoined Users: " + users.length + "\n\n";
  users.forEach(function(u, i) { bodyText += (i + 1) + ". " + (u.firstName || "User") + " — <code>" + u.userId + "</code>\n"; });
  await ctx.editMessageText("<b>Channel Joined Users</b>\n\n<blockquote>" + bodyText + "</blockquote>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_new_user_join", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_toggle_force_join", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var cur = await getConfig("force_join_enabled", true);
  await setConfig("force_join_enabled", !cur);
  await ctx.answerCallbackQuery({ text: !cur ? "ON" : "OFF" }).catch(() => { });
});

bot.callbackQuery("adm_banned_in_channel", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var cur = await getConfig("banned_in_channel_allowed", true);
  await setConfig("banned_in_channel_allowed", !cur);
  await ctx.answerCallbackQuery({ text: !cur ? "Allowed" : "Not Allowed" }).catch(() => { });
  await renderManageChannels(ctx);
});

bot.callbackQuery("adm_non_admin_channels", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var cur = await getConfig("non_admin_channels_bypass", true);
  await setConfig("non_admin_channels_bypass", !cur);
  await ctx.answerCallbackQuery({ text: !cur ? "Bypass" : "Not Bypass" }).catch(() => { });
  await renderManageChannels(ctx);
});

bot.callbackQuery("adm_show_mode", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var cur = await getConfig("show_mode", "all");
  await setConfig("show_mode", cur === "all" ? "not_joined" : "all");
  await ctx.answerCallbackQuery({ text: cur === "all" ? "Not Joined Only" : "All Channels" }).catch(() => { });
  await renderManageChannels(ctx);
});

bot.callbackQuery("adm_customize_theme", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var text = "<b>Customize Your Theme</b>\n\n👇 Choose what to customize:";
  var kb = new InlineKeyboard()
    .row({ text: "Admin Panel Customizing", callback_data: "adm_panel_custom", style: "primary" })
    .row({ text: "Keyboard Buttons Customizing", callback_data: "adm_keyboard_custom", style: "primary" })
    .row({ text: "Inline Button Colors", callback_data: "adm_inline_colors", style: "primary" })
    .row({ text: "Font Editing", callback_data: "adm_font_edit", style: "primary" })
    .row({ text: "Edit Unknown Command", callback_data: "adm_unknown_cmd", style: "primary" })
    .row({ text: "Edit Balance Text", callback_data: "adm_edit_balance_text", style: "primary" })
    .row({ text: "Start Command Edit", callback_data: "adm_start_edit", style: "primary" })
    .row({ text: "Customer Support", callback_data: "adm_support", style: "primary" })
    .row({ text: "Manage Withdraw", callback_data: "adm_manage_withdraw", style: "primary" })
    .row({ text: "Back to Admin", callback_data: "admin", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery("adm_font_edit", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderFontEditPage(ctx);
});

async function renderFontEditPage(ctx) {
  var currentFont = await getConfig("bot_font", "normal");
  var text = "<b>Font Editing</b>\n\n📊 Current Font: <b>" + currentFont + "</b>\n\n👇 Select your font style:\n\n<i>Preview: Admin Panel</i>";
  var kb = new InlineKeyboard();
  var previews = {
    "normal": "Admin Panel",
    "smallcaps": "ᴀᴅᴍɪɴ ᴘᴀɴᴇʟ",
    "capital_smallcaps": "Aᴅᴍɪɴ Pᴀɴᴇʟ",
    "bold": "𝐀𝐝𝐦𝐢𝐧 𝐏𝐚𝐧𝐞𝐥",
    "italic": "𝘈𝘥𝘮𝘪𝘯 𝘗𝘢𝘯𝘦𝘭",
    "bold_italic": "𝘼𝙙𝙢𝙞𝙣 𝙋𝙖𝙣𝙚𝙡",
    "monospace": "𝙰𝚍𝚖𝚒𝚗 𝙿𝚊𝚗𝚎𝚕",
    "underline": "Admin Panel",
    "strike": "Admin Panel",
    "spoiler": "Admin Panel"
  };
  for (var i = 0; i < FONT_OPTIONS.length; i++) {
    var opt = FONT_OPTIONS[i];
    var check = currentFont === opt.key ? "✅" : "";
    kb.row({ text: opt.name + " " + check + " — " + previews[opt.key], callback_data: "font_set_" + opt.key, style: "primary" });
  }
  kb.row({ text: "Back to Theme", callback_data: "adm_customize_theme", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

bot.callbackQuery(/^font_set_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var fontKey = ctx.callbackQuery.data.replace("font_set_", "");
  await setConfig("bot_font", fontKey);
  configCache.data["bot_font"] = fontKey;
  await ctx.answerCallbackQuery({ text: "Font: " + fontKey }).catch(() => { });
});

bot.callbackQuery("adm_unknown_cmd", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderUnknownCmdPage(ctx);
});

async function renderUnknownCmdPage(ctx) {
  var isActive = await getConfig("unknown_command_active", false);
  var statusText = isActive ? "🟢 ON" : "🔴 OFF";
  var toggleText = isActive ? "Turn OFF" : "Turn ON";
  var text = "<b>Edit Unknown Command</b>\n\nStatus: " + statusText + "\n\n";
  var kb = new InlineKeyboard()
    .row({ text: toggleText, callback_data: "unknown_toggle", style: "primary" })
    .row({ text: "Edit Text", callback_data: "unknown_edit_text", style: "primary" })
    .row({ text: "Back to Theme", callback_data: "adm_customize_theme", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

bot.callbackQuery("unknown_toggle", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var cur = await getConfig("unknown_command_active", false);
  await setConfig("unknown_command_active", !cur);
  await ctx.answerCallbackQuery({ text: !cur ? "🟢 ON" : "🔴 OFF" }).catch(() => { });
});

bot.callbackQuery("unknown_edit_text", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "UNKNOWN_CMD_EDIT_TEXT";
  var currentText = await getConfig("unknown_command_text", "I didn't understand that.\n\nPlease /start the bot again.");
  await ctx.editMessageText("<b>Edit Text</b>\n\nCurrent Text:\n" + escapeHtml(currentText) + "\n\n📝 Send new text:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_unknown_cmd", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_edit_balance_text", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var welcomeText = await getConfig("balance_welcome_text", DEFAULT_BALANCE_TEXT.welcome);
  var footerText = await getConfig("balance_footer_text", DEFAULT_BALANCE_TEXT.footer);
  var bodyText = "Current:\n\n" + welcomeText + "\n\n🔵 Wallet ID ➝ 123456789\n🧾 Balance ➝ " + RUPEE + "500.00\n\n❝ " + footerText + " ❞";
  var text = "<b>Edit Balance Text</b>\n\n<blockquote>" + bodyText + "</blockquote>\n\n👇 Choose:";
  var kb = new InlineKeyboard()
    .row({ text: "Edit Welcome Message", callback_data: "adm_edit_welcome", style: "primary" })
    .row({ text: "Edit Footer Text", callback_data: "adm_edit_footer", style: "primary" })
    .row({ text: "Reset to Default", callback_data: "adm_reset_balance_text", style: "danger" })
    .row({ text: "Back", callback_data: "adm_customize_theme", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery("adm_edit_welcome", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var cur = await getConfig("balance_welcome_text", DEFAULT_BALANCE_TEXT.welcome);
  userState[ctx.from.id] = "EDIT_WELCOME_TEXT";
  await ctx.editMessageText("<b>Edit Welcome Message</b>\n\nCurrent:\n" + cur + "\n\n✏️ Send new message:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_edit_balance_text", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_edit_footer", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var cur = await getConfig("balance_footer_text", DEFAULT_BALANCE_TEXT.footer);
  userState[ctx.from.id] = "EDIT_FOOTER_TEXT";
  await ctx.editMessageText("<b>Edit Footer Text</b>\n\nCurrent:\n" + cur + "\n\n✏️ Send new footer:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_edit_balance_text", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_reset_balance_text", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await ctx.editMessageText("⚠️ <b>Reset to Default?</b>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Yes, Reset", callback_data: "adm_reset_balance_text_yes", style: "success" }, { text: "Cancel", callback_data: "adm_edit_balance_text", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_reset_balance_text_yes", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  await setConfig("balance_welcome_text", DEFAULT_BALANCE_TEXT.welcome);
  await setConfig("balance_footer_text", DEFAULT_BALANCE_TEXT.footer);
  await ctx.answerCallbackQuery({ text: "Reset!" }).catch(() => { });
  await ctx.editMessageText("<b>Reset Complete!</b>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_edit_balance_text", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_start_edit", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var titleText = await getConfig("start_title_text", DEFAULT_START_TEXT.title);
  var linkPrefix = await getConfig("start_link_prefix", DEFAULT_START_TEXT.linkPrefix);
  var linkClickable = await getConfig("start_link_clickable", DEFAULT_START_TEXT.linkClickable);
  var welcomeLink = await getConfig("welcome_channel_link", "https://t.me/yourchannel");
  var bodyText = "Title:\n" + titleText + "\n\nLink Prefix:\n" + linkPrefix + "\n\nClickable:\n" + linkClickable + "\n\nLink:\n" + welcomeLink;
  var text = "<b>Start Command Edit</b>\n\n<blockquote>" + bodyText + "</blockquote>\n\n👇 Choose what to edit:";
  var kb = new InlineKeyboard()
    .row({ text: "Edit Title Text", callback_data: "adm_start_edit_title", style: "primary" })
    .row({ text: "Edit Link Prefix", callback_data: "adm_start_edit_prefix", style: "primary" })
    .row({ text: "Edit Clickable Text", callback_data: "adm_start_edit_clickable", style: "primary" })
    .row({ text: "Set Link URL", callback_data: "adm_start_edit_url", style: "primary" })
    .row({ text: "Reset to Default", callback_data: "adm_start_reset", style: "danger" })
    .row({ text: "Back", callback_data: "adm_customize_theme", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery("adm_start_edit_title", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var cur = await getConfig("start_title_text", DEFAULT_START_TEXT.title);
  userState[ctx.from.id] = "EDIT_START_TITLE";
  await ctx.editMessageText("<b>Edit Title Text</b>\n\nCurrent:\n" + cur + "\n\n✏️ Send new title:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_start_edit", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_start_edit_prefix", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var cur = await getConfig("start_link_prefix", DEFAULT_START_TEXT.linkPrefix);
  userState[ctx.from.id] = "EDIT_START_LINK_PREFIX";
  await ctx.editMessageText("<b>Edit Link Prefix</b>\n\nCurrent:\n" + cur + "\n\n✏️ Send new prefix:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_start_edit", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_start_edit_clickable", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var cur = await getConfig("start_link_clickable", DEFAULT_START_TEXT.linkClickable);
  userState[ctx.from.id] = "EDIT_START_LINK_CLICKABLE";
  await ctx.editMessageText("<b>Edit Clickable Text</b>\n\nCurrent:\n" + cur + "\n\n✏️ Send new clickable text:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_start_edit", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_start_edit_url", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var cur = await getConfig("welcome_channel_link", "https://t.me/yourchannel");
  userState[ctx.from.id] = "EDIT_START_URL";
  await ctx.editMessageText("<b>Set Link URL</b>\n\n📌 Current: <code>" + cur + "</code>\n\n📝 Send new link:\n\nExamples:\n• <code>https://t.me/yourchannel</code>\n• <code>@yourchannel</code>\n• <code>123456789</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_start_edit", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_start_reset", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await ctx.editMessageText("⚠️ <b>Reset Start Text?</b>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Yes, Reset", callback_data: "adm_start_reset_yes", style: "success" }, { text: "Cancel", callback_data: "adm_start_edit", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_start_reset_yes", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  await setConfig("start_title_text", DEFAULT_START_TEXT.title);
  await setConfig("start_link_prefix", DEFAULT_START_TEXT.linkPrefix);
  await setConfig("start_link_clickable", DEFAULT_START_TEXT.linkClickable);
  await ctx.answerCallbackQuery({ text: "Reset!" }).catch(() => { });
  await ctx.editMessageText("<b>Reset Complete!</b>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_start_edit", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_support", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var current = await getConfig("support_username", "Not Set");
  var displayCurrent = current !== "Not Set" ? "<code>" + current + "</code>" : "<code>Not Set</code>";
  var linkCurrent = current !== "Not Set" ? convertOwnerLink(current) : "Not Set";
  var text = "<b>Customer Support</b>\n\n📌 Current: " + displayCurrent + "\n🔗 Link: " + linkCurrent + "\n\n👇 Choose action:";
  var kb = new InlineKeyboard()
    .row({ text: "Set Support", callback_data: "adm_support_set", style: "primary" })
    .row({ text: "Clear", callback_data: "adm_support_clear", style: "danger" })
    .row({ text: "Back", callback_data: "adm_customize_theme", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery("adm_support_set", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "SUPPORT_SET";
  await ctx.editMessageText("<b>Set Customer Support</b>\n\n📝 Send your Telegram ID or Link:\n\nExamples:\n• <code>123456789</code>\n• <code>@azeeznasi</code>\n• <code>https://t.me/azeeznasi</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_support", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_support_clear", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await setConfig("support_username", "Not Set");
  await ctx.editMessageText("<b>Customer Support Cleared!</b>\n\n📌 Current: <code>Not Set</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_support", style: "primary" }]] } }).catch(() => { });
});

async function renderGiftCodePanel(ctx) {
  var codes = await GiftCode.find({ type: "redeem" }).sort({ createdAt: -1 }).limit(30).lean();
  var settings = await getGiftSettings();
  var text = "<b>🎁 Gift Code Manager</b>\n\nActive codes: " + codes.filter(function(code) { return code.isActive !== false && (code.usedUsers || []).length < Number(code.maxUses || 1); }).length +
    " / " + codes.length + "\nProof channel: " + escapeHtml(settings.channelTitle || "Not set") + "\nClaim notifications: " + (settings.notifyEnabled ? "🟢 ON" : "🔴 OFF");
  var kb = new InlineKeyboard();
  codes.forEach(function(code) {
    var claimCount = (code.usedUsers || []).length;
    var status = code.isActive === false ? "🔴" : (claimCount >= Number(code.maxUses || 1) ? "⛔" : "🟢");
    var shortCode = String(code.code || "").length > 7 ? String(code.code).slice(0, 7) : String(code.code || "");
    kb.row(
      { text: shortCode, callback_data: "gc_view_" + code.code, style: "primary" },
      { text: "🗑", callback_data: "gc_del_" + code.code, style: "danger" },
      { text: "♻️", callback_data: "gc_reset_" + code.code, style: "primary" },
      { text: "💸", callback_data: "gc_edit_" + code.code, style: "primary" },
      { text: "👥", callback_data: "gc_claimed_" + code.code, style: "primary" },
      { text: status, callback_data: "gc_toggle_" + code.code, style: code.isActive === false ? "danger" : "success" }
    );
  });
  kb.row({ text: "➕ Create Gift Code", callback_data: "gc_create", style: "success" })
    .row({ text: "📢 Channel & Notifications", callback_data: "gc_channel", style: "primary" })
    .row({ text: "Back", callback_data: "admin", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

function giftWizardKeyboard(draft) {
  var ready = !!draft.code && draft.amountSet === true && Number.isFinite(Number(draft.amount)) && Number(draft.amount) >= 0 && Number.isInteger(Number(draft.maxUses)) && Number(draft.maxUses) >= 1;
  return new InlineKeyboard()
    .row({ text: draft.code ? "✅ Code: " + draft.code : "1. Code: Auto / Custom", callback_data: "gc_step_code", style: draft.code ? "success" : "primary" })
    .row({ text: draft.amountSet ? "✅ Amount: " + RUPEE + Number(draft.amount).toFixed(2) : "2. Reward Amount", callback_data: "gc_step_amount", style: draft.amountSet ? "success" : "primary" })
    .row({ text: "Min Referrals: " + Number(draft.minReferrals || 0), callback_data: "gc_step_ref", style: "primary" })
    .row({ text: "Claim Limit: " + Number(draft.maxUses || 1), callback_data: "gc_step_limit", style: "primary" })
    .row({ text: draft.claimMessage ? "Claim Message: Custom" : "Claim Message: Default", callback_data: "gc_step_msg", style: "primary" })
    .row({ text: ready ? "✅ Create Code" : "Set code and amount first", callback_data: ready ? "gc_draft_save" : "gc_create", style: ready ? "success" : "primary" })
    .row({ text: "Cancel", callback_data: "adm_create_gift", style: "danger" });
}

async function renderGiftWizard(ctx, draft) {
  var text = "<b>✨ " + (draft.originalCode ? "Edit Gift Code" : "Create Gift Code") + "</b>\n\nSet a code (or generate one), reward, minimum referrals, claim limit, and optional success message.";
  await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: giftWizardKeyboard(draft) }).catch(() => { });
}

function newGiftDraft() {
  return { code: "", amount: null, amountSet: false, minReferrals: 0, maxUses: 1, claimMessage: "Code claimed successfully!" };
}

bot.callbackQuery("adm_create_gift", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderGiftCodePanel(ctx);
});
bot.callbackQuery("adm_redeem", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderGiftCodePanel(ctx);
});
bot.callbackQuery("gc_create", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  global.giftCodeDrafts = global.giftCodeDrafts || {};
  var draft = newGiftDraft();
  global.giftCodeDrafts[ctx.from.id] = draft;
  await ctx.answerCallbackQuery().catch(() => { });
  await renderGiftWizard(ctx, draft);
});
bot.callbackQuery("adm_redeem_add", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  global.giftCodeDrafts = global.giftCodeDrafts || {};
  var draft = newGiftDraft();
  global.giftCodeDrafts[ctx.from.id] = draft;
  await ctx.answerCallbackQuery().catch(() => { });
  await renderGiftWizard(ctx, draft);
});
bot.callbackQuery("gc_step_code", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  await ctx.answerCallbackQuery().catch(() => { });
  await ctx.editMessageText("<b>Choose Gift Code</b>\n\nGenerate a secure random code or enter your own.", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "⚡ Auto Generate", callback_data: "gc_auto_code", style: "success" }], [{ text: "✏️ Custom Code", callback_data: "gc_custom_code", style: "primary" }], [{ text: "Back", callback_data: "gc_wizard_back", style: "primary" }]] } }).catch(() => { });
});
bot.callbackQuery("gc_auto_code", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  global.giftCodeDrafts = global.giftCodeDrafts || {};
  var draft = global.giftCodeDrafts[ctx.from.id] || newGiftDraft();
  draft.code = generateGiftCode(8);
  global.giftCodeDrafts[ctx.from.id] = draft;
  await ctx.answerCallbackQuery({ text: "Code generated" }).catch(() => { });
  await renderGiftWizard(ctx, draft);
});
bot.callbackQuery("gc_custom_code", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  userState[ctx.from.id] = "GIFT_DRAFT_CODE";
  await ctx.answerCallbackQuery().catch(() => { });
  await ctx.editMessageText("Send a custom code (3–40 letters, numbers, hyphens or underscores):", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "gc_wizard_back", style: "primary" }]] } }).catch(() => { });
});
bot.callbackQuery("gc_step_amount", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  userState[ctx.from.id] = "GIFT_DRAFT_AMOUNT";
  await ctx.answerCallbackQuery().catch(() => { });
  await ctx.editMessageText("Enter the reward amount in INR (zero is allowed):", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "gc_wizard_back", style: "primary" }]] } }).catch(() => { });
});
bot.callbackQuery("gc_step_ref", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  userState[ctx.from.id] = "GIFT_DRAFT_REFERRALS";
  await ctx.answerCallbackQuery().catch(() => { });
  await ctx.editMessageText("Enter the minimum number of users referred to this bot (0 for no requirement):", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "gc_wizard_back", style: "primary" }]] } }).catch(() => { });
});
bot.callbackQuery("gc_step_limit", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  userState[ctx.from.id] = "GIFT_DRAFT_LIMIT";
  await ctx.answerCallbackQuery().catch(() => { });
  await ctx.editMessageText("Enter the maximum number of users who may claim this code (1 or more):", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "gc_wizard_back", style: "primary" }]] } }).catch(() => { });
});
bot.callbackQuery("gc_step_msg", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  userState[ctx.from.id] = "GIFT_DRAFT_MESSAGE";
  await ctx.answerCallbackQuery().catch(() => { });
  await ctx.editMessageText("Send the success message shown after claiming, or send <code>-</code> for the default message.", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "gc_wizard_back", style: "primary" }]] } }).catch(() => { });
});
bot.callbackQuery("gc_wizard_back", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var draft = global.giftCodeDrafts && global.giftCodeDrafts[ctx.from.id];
  if (!draft) draft = newGiftDraft();
  delete userState[ctx.from.id];
  await ctx.answerCallbackQuery().catch(() => { });
  await renderGiftWizard(ctx, draft);
});
bot.callbackQuery("gc_draft_save", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var draft = global.giftCodeDrafts && global.giftCodeDrafts[ctx.from.id];
  if (!draft || !draft.code || !draft.amountSet) return ctx.answerCallbackQuery({ text: "Set code and reward first", show_alert: true }).catch(() => { });
  try {
    if (draft.originalCode) {
      var existingGift = await GiftCode.findOne({ code: draft.originalCode, type: "redeem" });
      if (!existingGift) throw new Error("Gift code not found");
      if (Number(draft.maxUses || 1) < existingGift.usedUsers.length) throw new Error("Claim limit cannot be lower than claims already made");
      if (draft.code !== draft.originalCode && await GiftCode.exists({ code: { $regex: "^" + draft.code + "$", $options: "i" }, type: "redeem", _id: { $ne: existingGift._id } })) throw Object.assign(new Error("That gift code already exists"), { code: 11000 });
      existingGift.code = draft.code;
      existingGift.amount = Number(draft.amount);
      existingGift.minReferrals = Number(draft.minReferrals || 0);
      existingGift.maxUses = Number(draft.maxUses || 1);
      existingGift.claimMessage = draft.claimMessage || "Code claimed successfully!";
      existingGift.updatedAt = new Date();
      await existingGift.save();
      await logAdminAction(ctx.from.id, ctx.from.first_name || "Admin", "Gift Code Updated", draft.code, Number(draft.amount));
    } else {
      await GiftCode.create({ code: draft.code, amount: Number(draft.amount), type: "redeem", minReferrals: Number(draft.minReferrals || 0), maxUses: Number(draft.maxUses || 1), usedUsers: [], claimMessage: draft.claimMessage || "Code claimed successfully!", isActive: true });
      await logAdminAction(ctx.from.id, ctx.from.first_name || "Admin", "Gift Code Created", draft.code, Number(draft.amount));
    }
    delete global.giftCodeDrafts[ctx.from.id];
    delete userState[ctx.from.id];
    await ctx.answerCallbackQuery({ text: "Gift code created" }).catch(() => { });
    await renderGiftCodePanel(ctx);
  } catch (error) {
    var message = error && error.code === 11000 ? "That gift code already exists" : "Could not create gift code";
    await ctx.answerCallbackQuery({ text: message, show_alert: true }).catch(() => { });
  }
});
bot.callbackQuery(/^gc_view_/, async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var code = ctx.callbackQuery.data.replace("gc_view_", "");
  var gift = await GiftCode.findOne({ code: code, type: "redeem" }).lean();
  if (!gift) return renderGiftCodePanel(ctx);
  var referralsRequired = Number(gift.minReferrals || 0);
  var text = "<b>Gift Code Details</b>\n\nCode: <code>" + escapeHtml(gift.code) + "</code>\nReward: " + RUPEE + Number(gift.amount || 0).toFixed(2) + "\nMinimum referrals: " + referralsRequired + "\nClaims: " + (gift.usedUsers || []).length + "/" + gift.maxUses + "\nStatus: " + (gift.isActive === false ? "🔴 Disabled" : "🟢 Active") + "\nMessage: " + escapeHtml(gift.claimMessage || "Code claimed successfully!");
  var kb = new InlineKeyboard().row({ text: "✏️ Edit", callback_data: "gc_edit_" + gift.code, style: "primary" }).row({ text: gift.isActive === false ? "Enable" : "Disable", callback_data: "gc_toggle_" + gift.code, style: gift.isActive === false ? "success" : "primary" }).row({ text: "Delete", callback_data: "gc_del_" + gift.code, style: "danger" }).row({ text: "Back", callback_data: "adm_create_gift", style: "primary" });
  await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb }).catch(() => { });
});
bot.callbackQuery(/^gc_edit_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var code = ctx.callbackQuery.data.replace("gc_edit_", "");
  var gift = await GiftCode.findOne({ code: code, type: "redeem" }).lean();
  if (!gift) return ctx.answerCallbackQuery({ text: "Gift code not found", show_alert: true }).catch(() => { });
  global.giftCodeDrafts = global.giftCodeDrafts || {};
  global.giftCodeDrafts[ctx.from.id] = { originalCode: gift.code, code: gift.code, amount: Number(gift.amount || 0), amountSet: true, minReferrals: Number(gift.minReferrals || 0), maxUses: Number(gift.maxUses || 1), claimMessage: gift.claimMessage || "Code claimed successfully!" };
  await ctx.answerCallbackQuery().catch(() => { });
  await renderGiftWizard(ctx, global.giftCodeDrafts[ctx.from.id]);
});
bot.callbackQuery(/^gc_toggle_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var code = ctx.callbackQuery.data.replace("gc_toggle_", "");
  if (!isValidGiftCode(code)) return ctx.answerCallbackQuery({ text: "Invalid gift code", show_alert: true }).catch(() => { });
  var gift = await GiftCode.findOne({ code: { $regex: "^" + code + "$", $options: "i" }, type: "redeem" });
  if (!gift) return ctx.answerCallbackQuery({ text: "Gift code not found", show_alert: true }).catch(() => { });
  gift.isActive = gift.isActive === false;
  gift.updatedAt = new Date();
  await gift.save();
  await ctx.answerCallbackQuery({ text: gift.isActive ? "Enabled" : "Disabled" }).catch(() => { });
  await renderGiftCodePanel(ctx);
});
bot.callbackQuery(/^gc_del_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var code = ctx.callbackQuery.data.replace("gc_del_", "");
  if (!isValidGiftCode(code)) return ctx.answerCallbackQuery({ text: "Invalid gift code", show_alert: true }).catch(() => { });
  await GiftCode.deleteOne({ code: { $regex: "^" + code + "$", $options: "i" }, type: "redeem" });
  await ctx.answerCallbackQuery({ text: "Deleted" }).catch(() => { });
  await renderGiftCodePanel(ctx);
});
bot.callbackQuery(/^gc_reset_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var code = ctx.callbackQuery.data.replace("gc_reset_", "");
  if (!isValidGiftCode(code)) return ctx.answerCallbackQuery({ text: "Invalid gift code", show_alert: true }).catch(() => { });
  var gift = await GiftCode.findOneAndUpdate(
    { code: { $regex: "^" + code + "$", $options: "i" }, type: "redeem" },
    { $set: { usedUsers: [], updatedAt: new Date() } },
    { new: true }
  );
  if (!gift) return ctx.answerCallbackQuery({ text: "Gift code not found", show_alert: true }).catch(() => { });
  await logAdminAction(ctx.from.id, ctx.from.first_name || "Admin", "Gift Code Claims Reset", code, 0);
  await ctx.answerCallbackQuery({ text: "Claim count reset" }).catch(() => { });
  await renderGiftCodePanel(ctx);
});
bot.callbackQuery(/^gc_claimed_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var code = ctx.callbackQuery.data.replace("gc_claimed_", "");
  if (!isValidGiftCode(code)) return ctx.answerCallbackQuery({ text: "Invalid gift code", show_alert: true }).catch(() => { });
  var gift = await GiftCode.findOne({ code: { $regex: "^" + code + "$", $options: "i" }, type: "redeem" }).lean();
  if (!gift) return ctx.answerCallbackQuery({ text: "Gift code not found", show_alert: true }).catch(() => { });
  var claimedIds = (gift.usedUsers || []).map(Number).filter(Number.isSafeInteger);
  var recentIds = claimedIds.slice(-40).reverse();
  var users = recentIds.length ? await User.find({ userId: { $in: recentIds } }).select("userId firstName username").lean() : [];
  var usersById = new Map(users.map(function(user) { return [Number(user.userId), user]; }));
  var lines = recentIds.map(function(id, index) {
    var user = usersById.get(id) || {};
    var name = user.username ? "@" + String(user.username).replace(/^@/, "") : (user.firstName || "User");
    return (index + 1) + ". <a href=\"tg://user?id=" + id + "\">" + escapeHtml(name) + "</a> · <code>" + id + "</code>";
  });
  if (!lines.length) lines.push("No users have claimed this code yet.");
  if (claimedIds.length > recentIds.length) lines.push("\nShowing the latest " + recentIds.length + " claims.");
  var text = "<b>👥 Claimed Users · " + escapeHtml(gift.code) + "</b>\n\n" + lines.join("\n");
  var kb = new InlineKeyboard()
    .row({ text: "⬅️ Back to Details", callback_data: "gc_view_" + gift.code, style: "primary" })
    .row({ text: "🏠 Manage Codes", callback_data: "adm_create_gift", style: "primary" });
  await ctx.answerCallbackQuery().catch(() => { });
  await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb }).catch(() => { });
});

bot.callbackQuery("gc_channel", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var settings = await getGiftSettings();
  await ctx.answerCallbackQuery().catch(() => { });
  var label = settings.notifyEnabled ? "🔔 Notifications: 🟢 ON" : "🔔 Notifications: 🔴 OFF";
  var text = "<b>📢 Gift Claim Proof Notifications</b>\n\nChannel: " + escapeHtml(settings.channelTitle || "Not set") + " (<code>" + escapeHtml(settings.channelId || "None") + "</code>)\nDelivery: " + (settings.notifyEnabled ? "ON" : "OFF");
  await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: label, callback_data: "gc_toggle_notify", style: settings.notifyEnabled ? "success" : "primary" }], [{ text: "✏️ Change Channel", callback_data: "gc_set_channel", style: "primary" }, { text: "Back", callback_data: "adm_create_gift", style: "primary" }]] } }).catch(() => { });
});
bot.callbackQuery("gc_toggle_notify", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var settings = await getGiftSettings();
  if (!settings.notifyEnabled && !settings.channelId) return ctx.answerCallbackQuery({ text: "Set the proof channel first", show_alert: true }).catch(() => { });
  await setConfig("gift_code_notify_enabled", !settings.notifyEnabled);
  await ctx.answerCallbackQuery({ text: !settings.notifyEnabled ? "Notifications enabled" : "Notifications disabled" }).catch(() => { });
  var updated = await getGiftSettings();
  await ctx.editMessageText("<b>📢 Gift Claim Proof Notifications</b>\n\nChannel: " + escapeHtml(updated.channelTitle || "Not set") + " (<code>" + escapeHtml(updated.channelId || "None") + "</code>)\nDelivery: " + (updated.notifyEnabled ? "ON" : "OFF"), { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: updated.notifyEnabled ? "🔔 Notifications: 🟢 ON" : "🔔 Notifications: 🔴 OFF", callback_data: "gc_toggle_notify", style: updated.notifyEnabled ? "success" : "primary" }], [{ text: "✏️ Change Channel", callback_data: "gc_set_channel", style: "primary" }, { text: "Back", callback_data: "adm_create_gift", style: "primary" }]] } }).catch(() => { });
});
bot.callbackQuery("gc_set_channel", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  userState[ctx.from.id] = "GIFT_SET_CHANNEL";
  await ctx.answerCallbackQuery().catch(() => { });
  await ctx.editMessageText("Send a public channel @username or numeric chat ID. The bot must be able to post there.", { reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "gc_channel", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_amazon", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderAmazonPanel(ctx);
});

async function renderAmazonPanel(ctx) {
  var codes = await GiftCode.find({ type: "amazon" }).sort({ createdAt: -1 }).limit(20).lean();
  var totalCodes = await GiftCode.countDocuments({ type: "amazon" });
  var text = "<b>Amazon Codes</b>\n\nTotal: " + totalCodes + "\n\n👇 Click code to edit:";
  var kb = new InlineKeyboard();
  for (var i = 0; i < codes.length; i++) {
    var c = codes[i];
    var shortCode = c.code.length > 15 ? c.code.substring(0, 15) + "..." : c.code;
    var status = c.usedUsers.length >= c.maxUses ? "❌" : "✅";
    kb.row({ text: status + " " + shortCode + " — " + RUPEE + c.amount, callback_data: "amz_view_" + c.code, style: "primary" });
  }
  kb.row({ text: "Add Codes", callback_data: "adm_amazon_add", style: "success" }).row({ text: "Back", callback_data: "admin", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

bot.callbackQuery(/^amz_view_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var code = ctx.callbackQuery.data.replace("amz_view_", "");
  var gc = await GiftCode.findOne({ code: code, type: "amazon" }).lean();
  if (!gc) return;
  var text = "<b>Code:</b> <code>" + gc.code + "</code>\n\n💰 Amount: " + RUPEE + gc.amount + "\n📊 Claimed: " + gc.usedUsers.length + "/" + gc.maxUses;
  var kb = new InlineKeyboard().row({ text: "Delete", callback_data: "amz_del_" + gc.code, style: "danger" }).row({ text: "Back", callback_data: "adm_amazon", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery(/^amz_del_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var code = ctx.callbackQuery.data.replace("amz_del_", "");
  await GiftCode.deleteOne({ code: code, type: "amazon" });
  await ctx.answerCallbackQuery({ text: "Deleted!" }).catch(() => { });
  await renderAmazonPanel(ctx);
});

bot.callbackQuery("adm_amazon_add", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "WAITING_AMAZON_CODES";
  await ctx.editMessageText("➕ <b>Add Amazon Codes</b>\n\n📝 Format: <code>CODE AMOUNT</code>\n\nExample:\n<code>AMZ100 100</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_amazon", style: "danger" }]] } }).catch(() => { });
});

async function saveCodes(text, type, ctx) {
  var lines = text.trim().split("\n").filter(function(l) { return l.trim() !== ""; });
  var added = [], failed = [];
  for (var i = 0; i < lines.length; i++) {
    var parts = lines[i].trim().split(/\s+/);
    if (parts.length !== 2) { failed.push(lines[i] + " (invalid)"); continue; }
    var code = parts[0].trim();
    var amount = parseFloat(parts[1]);
    if (isNaN(amount) || amount <= 0) { failed.push(lines[i] + " (invalid)"); continue; }
    var existing = await GiftCode.findOne({ code: code, type: type });
    if (existing) { failed.push(code + " (exists)"); continue; }
    await GiftCode.create({ code: code, amount: amount, type: type, maxUses: 1, usedUsers: [] });
    added.push("✅ <code>" + code + "</code> → " + RUPEE + amount);
  }
  var icon = type === "amazon" ? "📧" : "🎁";
  var title = type === "amazon" ? "Amazon Codes" : "Redeem Codes";
  var summary = icon + " <b>" + title + " Added</b>\n\n";
  if (added.length > 0) summary += "✅ Added (" + added.length + "):\n" + added.join("\n") + "\n\n";
  if (failed.length > 0) summary += "❌ Failed (" + failed.length + "):\n" + failed.map(function(f) { return "• " + f; }).join("\n") + "\n\n";
  summary += "📊 Added: " + added.length + " | ❌ Failed: " + failed.length;
  await ctx.reply(summary, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: type === "amazon" ? "adm_amazon" : "adm_create_gift", style: "primary" }]] } }).catch(() => { });
}

async function renderDepositAdmin(ctx) {
  var enabled = await getAddFundEnabled();
  var upi = await getConfig("auto_upi_id", "");
  var min = Number(await getConfig("auto_upi_min", 5)) || 5;
  var max = Number(await getConfig("auto_upi_max", 200)) || 200;
  var tax = Number(await getConfig("deposit_tax_percent", 0)) || 0;
  var mode = await getConfig("deposit_notify_mode", "admins");
  var channel = await getConfig("deposit_notify_channel", "");
  var text = "<b>💳 Deposit Settings</b>\n\nStatus: " + (enabled ? "✅ Enabled" : "⛔ Disabled") + "\nUPI ID: <code>" + escapeHtml(upi || "Not set") + "</code>\nMinimum: " + RUPEE + min + "\nMaximum: " + RUPEE + max + "\nTax: " + tax + "% (deducted from credit)\nRouting: " + (mode === "channel" ? "Channel " + escapeHtml(channel || "not set") : "Admin DMs");
  var kb = { inline_keyboard: [
    [{ text: enabled ? "Disable deposits" : "Enable deposits", callback_data: "dep_toggle", style: enabled ? "danger" : "success" }],
    [{ text: "Set UPI ID", callback_data: "dep_set_upi", style: "primary" }, { text: "Set minimum", callback_data: "dep_set_min", style: "primary" }],
    [{ text: "Set maximum", callback_data: "dep_set_max", style: "primary" }, { text: "Set tax %", callback_data: "dep_set_tax", style: "primary" }],
    [{ text: "Route: " + (mode === "channel" ? "Channel" : "Admin DMs"), callback_data: "dep_route_toggle", style: "primary" }],
    [{ text: "Set routing channel", callback_data: "dep_set_channel", style: "primary" }],
    [{ text: "Pending requests", callback_data: "dep_pending", style: "primary" }],
    [{ text: "Back to Admin", callback_data: "admin", style: "primary" }]
  ] };
  if (ctx.callbackQuery) await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: kb }).catch(() => { });
  else await ctx.reply(text, { parse_mode: "HTML", reply_markup: kb });
}
bot.callbackQuery("adm_deposit", async (ctx) => { await ctx.answerCallbackQuery().catch(() => { }); if (!(await isAdmin(ctx.from.id))) return; await renderDepositAdmin(ctx); });
bot.callbackQuery(/^dep_/, async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var action = ctx.callbackQuery.data;
  if (action === "dep_toggle") await setConfig("add_fund_enabled", !(await getAddFundEnabled()));
  else if (action === "dep_route_toggle") await setConfig("deposit_notify_mode", (await getConfig("deposit_notify_mode", "admins")) === "channel" ? "admins" : "channel");
  else if (action === "dep_set_upi") { userState[ctx.from.id] = "DEPOSIT_ADMIN_UPI"; return ctx.editMessageText("Send the UPI ID that receives deposits:", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_deposit" }]] } }).catch(() => { }); }
  else if (action === "dep_set_min") { userState[ctx.from.id] = "DEPOSIT_ADMIN_MIN"; return ctx.editMessageText("Send the minimum deposit amount in INR:", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_deposit" }]] } }).catch(() => { }); }
  else if (action === "dep_set_max") { userState[ctx.from.id] = "DEPOSIT_ADMIN_MAX"; return ctx.editMessageText("Send the maximum deposit amount in INR:", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_deposit" }]] } }).catch(() => { }); }
  else if (action === "dep_set_tax") { userState[ctx.from.id] = "DEPOSIT_ADMIN_TAX"; return ctx.editMessageText("Send deposit tax percentage (0–100). It is deducted from the credited amount:", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_deposit" }]] } }).catch(() => { }); }
  else if (action === "dep_set_channel") { userState[ctx.from.id] = "DEPOSIT_ADMIN_CHANNEL"; return ctx.editMessageText("Send the channel ID or @username. Add the bot as an administrator there.", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_deposit" }]] } }).catch(() => { }); }
  else if (action === "dep_pending") {
    var pending = await UPIPayment.find({ status: "Pending" }).sort({ createdAt: -1 }).limit(15).lean();
    if (!pending.length) return ctx.editMessageText("No pending deposits.", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_deposit" }]] } }).catch(() => { });
    var rows = pending.map(function(p) { return [{ text: p.userId + " · " + RUPEE + Number(p.amount).toFixed(2) + " · " + p.orderId, callback_data: "dep_pending_view_" + p.orderId }]; });
    rows.push([{ text: "Back", callback_data: "adm_deposit" }]);
    return ctx.editMessageText("<b>Pending deposits</b>", { parse_mode: "HTML", reply_markup: { inline_keyboard: rows } }).catch(() => { });
  } else if (action.indexOf("dep_pending_view_") === 0) {
    var id = action.slice("dep_pending_view_".length); var payment = await UPIPayment.findOne({ orderId: id }).lean();
    if (!payment || payment.status !== "Pending") return ctx.answerCallbackQuery({ text: "Already processed", show_alert: true }).catch(() => { });
    return ctx.editMessageText("<b>Deposit request</b>\nUser: <code>" + payment.userId + "</code>\nAmount: " + RUPEE + Number(payment.amount).toFixed(2) + "\nUTR: <code>" + escapeHtml(payment.utr) + "</code>\nRequest: <code>" + escapeHtml(id) + "</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Approve", callback_data: "upi_app_" + id, style: "success" }, { text: "Reject", callback_data: "upi_rej_" + id, style: "danger" }], [{ text: "Reject + reason", callback_data: "upi_reason_" + id, style: "danger" }, { text: "Back", callback_data: "dep_pending" }]] } }).catch(() => { });
  }
  await renderDepositAdmin(ctx);
});
bot.callbackQuery(/^upi_reason_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var id = ctx.callbackQuery.data.slice("upi_reason_".length);
  var p = await UPIPayment.findOne({ orderId: id, status: "Pending" }).lean();
  if (!p) return ctx.answerCallbackQuery({ text: "Already processed", show_alert: true }).catch(() => { });
  userState[ctx.from.id] = "DEPOSIT_REJECT_REASON_" + id;
  global.depositReasonReview = global.depositReasonReview || {};
  global.depositReasonReview[ctx.from.id] = { chatId: ctx.chat.id, messageId: ctx.callbackQuery.message.message_id, isPhoto: !!ctx.callbackQuery.message.photo, caption: ctx.callbackQuery.message.caption || "", text: ctx.callbackQuery.message.text || "" };
  await ctx.answerCallbackQuery().catch(() => { });
  await ctx.api.sendMessage(ctx.from.id, "Send the rejection reason for request " + id + ":").catch(() => { });
});

async function sendCustomersTeamPanel(ctx) {
  var enabled = (await getConfig("small_caps_enabled", true)) === true;
  var label = enabled ? "Small Caps: ON · tap to turn OFF" : "Small Caps: OFF · tap to turn ON";
  var text = "👥 <b>Customers Team</b>\n\nManage the customer-facing text style. Turning this OFF restores normal text throughout; links and functional values remain unchanged.";
  await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: { inline_keyboard: [
    [{ text: label, callback_data: "adm_text_style_toggle", style: enabled ? "success" : "primary" }],
    [{ text: "Back to Admin Panel", callback_data: "admin", style: "primary" }]
  ] } }).catch(() => { });
}

bot.callbackQuery("adm_customers_team", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  await ctx.answerCallbackQuery().catch(() => { });
  await sendCustomersTeamPanel(ctx);
});

bot.callbackQuery("adm_text_style_toggle", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var currentlyEnabled = (await getConfig("small_caps_enabled", true)) === true;
  await setConfig("small_caps_enabled", !currentlyEnabled);
  await ctx.answerCallbackQuery({ text: !currentlyEnabled ? "Small caps enabled" : "Small caps disabled" }).catch(() => { });
  await sendCustomersTeamPanel(ctx);
});

bot.callbackQuery("admin", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  delete userState[ctx.from.id];
  await sendAdminPanel(ctx, true);
});

async function sendAdminPanel(ctx, edit) {
  if (edit === undefined) edit = true;
  var counts = await Promise.all([
    User.countDocuments({}),
    BotAdmin.countDocuments({ isActive: true }),
    Gateway.countDocuments({ isActive: true })
  ]);
  var userCount = counts[0], activeAdmins = counts[1], gatewayCount = counts[2];
  var botStatus = await getConfig("bot_status", "active");
  var statusDisplay = botStatus === "active" ? "\u2705 Active" : (botStatus === "maintenance" ? "\u26A0\uFE0F Maintenance" : "\u274C Disabled");
  var minW = await getConfig("min_withdraw", 0);
  var maxW = await getConfig("max_withdraw", 0);
  var pChannel = await getConfig("payout_channel", null);
  if (!pChannel || pChannel === "Not Set") pChannel = "Not Set";
  var supportId = await getConfig("support_username", "Not Set");
  var quickTaxEnabled = await getConfig("quick_pay_enabled", true);
  var quickTaxPercent = await getConfig("quick_pay_tax_percent", 0);
  var panelText = "\uD83D\uDC51 <b>Admin Panel</b>\n\n\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\n\n" +
    "\uD83E\uDD16 <b>Bot Status:</b> " + statusDisplay + "\n" +
    "\uD83D\uDCB8 <b>Min:</b> " + RUPEE + minW + " | \uD83D\uDCB0 <b>Max:</b> " + RUPEE + maxW + "\n" +
    "\uD83D\uDCE2 <b>Payout:</b> <code>" + pChannel + "</code>\n" +
    "\uD83D\uDCAC <b>Support:</b> <code>" + supportId + "</code>\n" +
    "\uD83C\uDF10 <b>Gateways:</b> " + gatewayCount + " active\n" +
    "\u26A1 <b>Quick Pay:</b> " + (quickTaxEnabled ? "\uD83D\uDFE2 ON" : "\uD83D\uDD34 OFF") + " (Tax: " + quickTaxPercent + "%)\n" +
    "\uD83D\uDC65 <b>Users:</b> " + userCount + " | \uD83D\uDC51 <b>Admins:</b> " + activeAdmins + "\n\n" +
    "\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501";
  var freshConfig = await Config.findOne({ key: "admin_panel_layout" }).lean();
  var rawLayout = (freshConfig && freshConfig.value) ? freshConfig.value.slice() : DEFAULT_ADMIN_PANEL_LAYOUT.slice();
  var layout = stripTestStyleAdminButton(rawLayout).filter(function(b) {
    return b.key !== "adm_text_style_toggle" && b.key !== "adm_customers_team";
  });
  if (!layout.some(function(b) { return b.key === "adm_deposit"; })) layout.push({ name: "💳 Deposit", key: "adm_deposit", row: 4, hidden: false, style: "" });
  layout.push({ name: "👥 Customers Team", key: "adm_customers_team", row: 14, hidden: false, style: "primary" });
  if (JSON.stringify(layout) !== JSON.stringify(rawLayout)) await setConfig("admin_panel_layout", layout);
  configCache.data["admin_panel_layout"] = layout;
  var visibleLayout = layout.filter(function(b) { return !b.hidden; });
  var rawButtons = [];
  var maxRow = visibleLayout.length > 0 ? Math.max.apply(null, visibleLayout.map(function(b) { return b.row; })) : 0;
  for (var r = 0; r <= maxRow; r++) {
    var rowButtons = visibleLayout.filter(function(b) { return b.row === r; });
    if (rowButtons.length > 0) {
      var row = rowButtons.map(function(btn) {
        var b = { text: btn.name, callback_data: btn.key };
        if (btn.style && ["primary", "success", "danger"].indexOf(btn.style) >= 0) b.style = btn.style;
        return b;
      });
      rawButtons.push(row);
    }
  }
  if (ctx.chat && ctx.chat.type === "private" && await isAdmin(ctx.from.id)) {
    var miniAppUrl = await getMiniAppUrl();
    if (miniAppUrl && miniAppUrl.indexOf("https://") === 0) {
      var adminMiniAppUrl = miniAppUrl.replace(/\/+$/, "") + "/admin";
      // Keep both admin surfaces directly connected. The account manager stays owner-only.
      rawButtons.unshift([{ text: "🖥 Mini App Admin Panel", web_app: { url: adminMiniAppUrl } }]);
      if (await isOwner(ctx.from.id)) {
        var managerUrl = adminMiniAppUrl + "?tab=tgaccounts";
        rawButtons.unshift([{ text: "📱 Telegram Account Manager", web_app: { url: managerUrl } }]);
      }
    }
  }
  var styledKb = { inline_keyboard: rawButtons };
  if (edit && ctx.callbackQuery) await ctx.editMessageText(panelText, { reply_markup: styledKb, parse_mode: "HTML" }).catch(() => { });
  else await ctx.reply(panelText, { reply_markup: styledKb, parse_mode: "HTML" }).catch(() => { });
}

bot.callbackQuery("adm_permissions", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderPermissionsPanel(ctx);
});

async function renderPermissionsPanel(ctx) {
  var ownerId = await getConfig("owner_id", MAIN_OWNER_ID);
  var ownerUser = await User.findOne({ userId: ownerId }).lean();
  var admins = await BotAdmin.find({}).sort({ addedAt: -1 }).lean();
  var bodyText = "\uD83D\uDC51 <b>Owner:</b> " + (ownerUser ? (ownerUser.firstName || "Owner") : "Owner") + "\n\uD83C\uDD94 <code>" + ownerId + "</code>\n\n\uD83D\uDCCA Total Admins: " + admins.length + "\n\n\uD83D\uDC47 Click to toggle / remove:";
  var text = "<b>Admin Permissions</b>\n\n<blockquote>" + bodyText + "</blockquote>";
  var kb = new InlineKeyboard();
  for (var i = 0; i < admins.length; i++) {
    var a = admins[i];
    var u = await User.findOne({ userId: a.userId }).lean();
    var name = u ? (u.firstName || "User") : "Unknown";
    var status = a.isActive ? "\uD83D\uDFE2" : "\uD83D\uDD34";
    kb.row({ text: status + " " + name + " — " + a.userId, callback_data: "adm_perm_toggle_" + a.userId, style: "primary" });
    kb.row({ text: "Remove", callback_data: "adm_perm_remove_" + a.userId, style: "danger" });
  }
  kb.row({ text: "Add New Admin", callback_data: "admin_add", style: "success" });
  kb.row({ text: "Back to Admin", callback_data: "admin", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

bot.callbackQuery(/^adm_perm_toggle_/, async (ctx) => {
  if (!(await isOwner(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Owner only!", show_alert: true }).catch(() => { });
  var adminId = parseInt(ctx.callbackQuery.data.replace("adm_perm_toggle_", ""), 10);
  var admin = await BotAdmin.findOne({ userId: adminId });
  if (!admin) return ctx.answerCallbackQuery({ text: "Not found", show_alert: true }).catch(() => { });
  admin.isActive = !admin.isActive;
  if (!admin.isActive) { admin.disabledAt = new Date(); admin.disabledBy = ctx.from.id; }
  else { admin.disabledAt = null; admin.disabledBy = null; }
  await admin.save();
  await logAdminAction(ctx.from.id, ctx.from.first_name || "Owner", admin.isActive ? "Admin Enabled" : "Admin Disabled", String(adminId), 0, adminId);
  await ctx.answerCallbackQuery({ text: admin.isActive ? "🟢 Enabled" : "🔴 Disabled" }).catch(() => { });
  await renderPermissionsPanel(ctx);
});

bot.callbackQuery(/^adm_perm_remove_/, async (ctx) => {
  if (!(await isOwner(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Owner only!", show_alert: true }).catch(() => { });
  var adminId = parseInt(ctx.callbackQuery.data.replace("adm_perm_remove_", ""), 10);
  await BotAdmin.deleteOne({ userId: adminId });
  await logAdminAction(ctx.from.id, ctx.from.first_name || "Owner", "Admin Removed", String(adminId), 0, adminId);
  await ctx.answerCallbackQuery({ text: "Removed!" }).catch(() => { });
  await renderPermissionsPanel(ctx);
});

bot.callbackQuery("admin_add", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isOwner(ctx.from.id))) return;
  userState[ctx.from.id] = "WAITING_ADMIN_ADD";
  await ctx.editMessageText("<b>Add New Admin</b>\n\n📝 Send User ID or @username:\n\nExample:\n<code>123456789</code>\n<code>@username</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_permissions", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_transfer", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isOwner(ctx.from.id))) return;
  userState[ctx.from.id] = "WAITING_NEW_OWNER";
  await ctx.editMessageText("<b>Transfer Ownership</b>\n\n⚠️ You will become an Admin.\n\n📝 Send new Owner User ID:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "admin", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^admin_transfer_confirm_/, async (ctx) => {
  if (!(await isOwner(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var newOwnerId = parseInt(ctx.callbackQuery.data.replace("admin_transfer_confirm_", ""), 10);
  if (isNaN(newOwnerId)) return;
  var targetUser = await User.findOne({ userId: newOwnerId });
  if (!targetUser) return ctx.answerCallbackQuery({ text: "User not found!", show_alert: true }).catch(() => { });
  await BotAdmin.findOneAndUpdate({ userId: ctx.from.id }, { addedAt: new Date(), addedBy: ctx.from.id, isActive: true }, { upsert: true });
  await setConfig("owner_id", newOwnerId);
  await logAdminAction(ctx.from.id, ctx.from.first_name || "Owner", "Ownership Transferred", "New owner: " + newOwnerId, 0, newOwnerId);
  try { await ctx.api.sendMessage(newOwnerId, "👑 <b>Congratulations!</b>\nYou are now the OWNER of this bot!\n\nFull control granted.", { parse_mode: "HTML" }).catch(() => { }); } catch (e) { }
  await ctx.answerCallbackQuery({ text: "✅ Transferred!" }).catch(() => { });
  await sendAdminPanel(ctx, true);
});

bot.callbackQuery("adm_admins", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderPermissionsPanel(ctx);
});

bot.callbackQuery("adm_bot_status", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var current = await getConfig("bot_status", "active");
  var next = current === "active" ? "maintenance" : current === "maintenance" ? "disabled" : "active";
  await setConfig("bot_status", next);
  await setConfig("bot_active", next === "active");
  await logAdminAction(ctx.from.id, ctx.from.first_name || "Admin", "Bot Status Changed", current + " -> " + next, 0, null);
  var toastMsg = next === "active" ? "✅ Active" : next === "maintenance" ? "⚠️ Maintenance" : "❌ Disabled";
  await ctx.answerCallbackQuery({ text: toastMsg }).catch(() => { });
  await sendAdminPanel(ctx, true);
});

bot.callbackQuery("adm_manage_ban", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var bannedUsers = await User.find({ isBanned: true }).limit(20).lean();
  var bodyText = "Total Banned: " + bannedUsers.length + "\n\n";
  bannedUsers.forEach(function(u, i) { bodyText += (i + 1) + ". " + (u.firstName || "User") + " — <code>" + u.userId + "</code>\n"; });
  var kb = new InlineKeyboard()
    .row({ text: "Ban New User", callback_data: "adm_ban_new", style: "danger" })
    .row({ text: "Unban User", callback_data: "adm_unban_user", style: "success" })
    .row({ text: "Back", callback_data: "admin", style: "primary" });
  await ctx.editMessageText("<b>Manage Ban Users</b>\n\n<blockquote>" + bodyText + "</blockquote>", { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery("adm_ban_new", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "BAN_USER_WAIT";
  await ctx.editMessageText("🚫 Send User ID to BAN:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_manage_ban", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_unban_user", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "UNBAN_USER_WAIT";
  await ctx.editMessageText("🔓 Send User ID to UNBAN:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_manage_ban", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_manage_ban_wallet", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var unlimitedWallet = await getConfig("unlimited_wallet", false);
  var onetimeWallet = await getConfig("onetime_wallet", false);
  var text = "<b>Manage Ban Wallet</b>\n\n♾️ Unlimited: " + (unlimitedWallet ? "🟢 ON" : "🔴 OFF") + "\n⏱️ One-Time: " + (onetimeWallet ? "🟢 ON" : "🔴 OFF");
  var kb = new InlineKeyboard()
    .row({ text: "Ban Wallet", callback_data: "adm_ban_wallet", style: "danger" })
    .row({ text: unlimitedWallet ? "Unlimited: ON" : "Unlimited: OFF", callback_data: "adm_unlimited_wallet", style: "primary" })
    .row({ text: onetimeWallet ? "One-Time: ON" : "One-Time: OFF", callback_data: "adm_onetime_wallet", style: "primary" })
    .row({ text: "Back", callback_data: "admin", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery("adm_ban_wallet", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "BAN_WALLET_WAIT";
  await ctx.editMessageText("🚫 Send Wallet ID to BAN:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_manage_ban_wallet", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_unlimited_wallet", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var cur = await getConfig("unlimited_wallet", false);
  await setConfig("unlimited_wallet", !cur);
  await ctx.answerCallbackQuery({ text: !cur ? "ON" : "OFF" }).catch(() => { });
});

bot.callbackQuery("adm_onetime_wallet", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var cur = await getConfig("onetime_wallet", false);
  await setConfig("onetime_wallet", !cur);
  await ctx.answerCallbackQuery({ text: !cur ? "ON" : "OFF" }).catch(() => { });
});

bot.callbackQuery("adm_wd_status", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var isEnabled = await getConfig("withdraw_enabled", true);
  var status = isEnabled ? "ON" : "OFF";
  var desc = isEnabled ? "All users can request withdrawals." : "All withdrawal requests disabled.";
  var text = "<b>Withdraw Status</b>\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\nGlobal Withdraw: <b>" + status + "</b>\n\n" + desc + "\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━";
  var kb = new InlineKeyboard().row({ text: isEnabled ? "Turn OFF" : "Turn ON", callback_data: "toggle_withdraw_global", style: isEnabled ? "danger" : "success" }).row({ text: "Back", callback_data: "admin", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery("toggle_withdraw_global", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var current = await getConfig("withdraw_enabled", true);
  await setConfig("withdraw_enabled", !current);
  await logAdminAction(ctx.from.id, ctx.from.first_name || "Admin", !current ? "Withdraw Enabled" : "Withdraw Disabled", "", 0, null);
  await ctx.answerCallbackQuery({ text: !current ? "ON" : "OFF" }).catch(() => { });
});

bot.callbackQuery("adm_add_bal", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "WAITING_FOR_ADD_BAL";
  await ctx.editMessageText("➕ <b>Add Balance</b>\n\n📝 Send:\n<code>UserID Amount</code>\n<code>@username Amount</code>\n\n💡 Example:\n<code>8061612320 100</code>\n<code>@myfriend 50</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admin", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_rem_bal", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "WAITING_FOR_REM_BAL";
  await ctx.editMessageText("➖ <b>Remove Balance</b>\n\n📝 Send:\n<code>UserID Amount</code>\n<code>@username Amount</code>\n\n💡 Example:\n<code>8061612320 100</code>\n<code>@myfriend 50</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admin", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_reset_all_bal", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var userCount = await User.countDocuments({});
  var kb = new InlineKeyboard().row({ text: "Yes, Reset All", callback_data: "adm_reset_all_confirm", style: "danger" }).row({ text: "Cancel", callback_data: "admin", style: "primary" });
  await ctx.editMessageText("⚠️ <b>RESET ALL BALANCES</b>\n\nUsers: " + userCount + "\n\nThis will reset EVERYONE's balance to 0!\n\nConfirm?", { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery("adm_reset_all_confirm", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  await ctx.answerCallbackQuery({ text: "Resetting..." }).catch(() => { });
  await User.updateMany({}, { $set: { balance: 0, withdrawnTotal: 0 } });
  await logAdminAction(ctx.from.id, ctx.from.first_name || "Admin", "Reset All Balances", "All users", 0, null);
  await ctx.editMessageText("All balances reset to 0", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admin", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_talk_user", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "WAITING_FOR_USER_MESSAGE";
  await ctx.editMessageText("💬 Format: <code>UserID | Message</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "admin", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_find_user", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "WAITING_FOR_TRACKER_ID";
  await ctx.editMessageText("<b>Find User Details</b>\n\n📝 Send User ID:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admin", style: "primary" }]] } }).catch(() => { });
});

async function findAdminUserById(userId) {
  var uid = Number(userId);
  if (!Number.isSafeInteger(uid) || uid <= 0) return null;
  var user = await User.findOne({ userId: uid }).lean();
  if (user) return user;

  // Handle legacy rows where the Telegram ID was stored under another key/type.
  var raw = await User.collection.findOne({ $or: [
    { userId: String(uid) }, { telegramId: uid }, { telegramId: String(uid) }, { telegram_id: uid }, { telegram_id: String(uid) }
  ] });
  if (raw) {
    if (!raw.userId) {
      await User.collection.updateOne({ _id: raw._id, userId: { $exists: false } }, { $set: { userId: uid, walletId: raw.walletId || String(uid) } }).catch(() => { });
      raw = await User.collection.findOne({ _id: raw._id }) || raw;
    }
    raw.userId = Number(raw.userId || raw.telegramId || raw.telegram_id || uid);
    return raw;
  }

  // Recover a basic User row if a legacy registration log survived a user-row loss.
  var newUser = await NewUserLog.findOne({ userId: uid }).lean();
  if (newUser) return User.findOneAndUpdate({ userId: uid }, {
    $setOnInsert: {
      walletId: String(uid), firstName: newUser.firstName || "", username: newUser.username || "",
      createdAt: newUser.startTime || new Date()
    }
  }, { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
  return null;
}

async function showAdminUserDetails(ctx, requestedId, editMessage) {
  var u = await findAdminUserById(requestedId);
  if (!u) {
    var notFound = "❌ User " + escapeHtml(requestedId) + " was not found in the user database.";
    if (editMessage && ctx.callbackQuery) return ctx.editMessageText(notFound, { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admin", style: "primary" }]] } }).catch(() => { });
    return ctx.reply(notFound, { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admin", style: "primary" }]] } }).catch(() => { });
  }
  var uid = Number(u.userId || u.telegramId || u.telegram_id || requestedId);
  var queryIds = [uid, String(uid)];
  var results = await Promise.all([
    Withdrawal.countDocuments({ userId: { $in: queryIds }, status: "Approved" }),
    Withdrawal.aggregate([{ $match: { userId: { $in: queryIds }, status: "Approved" } }, { $group: { _id: null, total: { $sum: "$amount" } } }])
  ]);
  var approvedCount = results[0];
  var totalWd = results[1][0] ? Number(results[1][0].total) : 0;
  var fullName = [u.firstName || u.first_name, u.lastName || u.last_name].filter(Boolean).join(" ") || "User";
  var username = u.username ? "@" + String(u.username).replace(/^@/, "") : "None";
  var joined = u.createdAt ? formatDateTime(u.createdAt) : "Unknown";
  var bodyText = "Name: " + escapeHtml(fullName) + "\nID: " + uid + "\nUsername: " + escapeHtml(username) + "\n\nBalance: " + formatBalance(u.balance) + "\nLevel XP: " + (Number(u.xp) || 0).toFixed(1) + "\nTotal Withdrawn: " + RUPEE + totalWd.toFixed(2) + "\nWithdraw Count: " + approvedCount + "\n\nJoined: " + joined;
  var text = "<b>User Details</b>\n\n<blockquote>" + bodyText + "</blockquote>";
  var kb = new InlineKeyboard()
    .row({ text: "Linked Withdraw", callback_data: "user_linked_" + uid, style: "primary" })
    .row({ text: "Withdraw History", callback_data: "user_wd_hist_" + uid, style: "primary" })
    .row({ text: "Balance History", callback_data: "user_bal_hist_" + uid, style: "primary" })
    .row({ text: "Add Balance", callback_data: "user_add_bal_" + uid, style: "success" }, { text: "Remove Balance", callback_data: "user_rem_bal_" + uid, style: "danger" })
    .row({ text: "Send Message", callback_data: "user_send_msg_" + uid, style: "primary" }, { text: "Ban/Unban", callback_data: "user_ban_" + uid, style: "danger" })
    .row({ text: "Back", callback_data: "admin", style: "primary" });
  if (editMessage && ctx.callbackQuery) return ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
  return ctx.reply(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

bot.callbackQuery(/^user_detail_/, async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var uidText = ctx.callbackQuery.data.replace("user_detail_", "");
  var uid = /^\d+$/.test(uidText) ? Number(uidText) : NaN;
  if (!Number.isSafeInteger(uid)) return ctx.answerCallbackQuery({ text: "Invalid user ID", show_alert: true }).catch(() => { });
  await showAdminUserDetails(ctx, uid, true);
});

bot.callbackQuery(/^user_linked_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  var uid = parseInt(ctx.callbackQuery.data.replace("user_linked_", ""), 10);
  var u = await User.findOne({ userId: uid }).lean();
  if (!u) return;
  var bodyText = "Wallet Number: " + (u.walletNumber || "Not Set") + "\n\nUPI: " + (u.upiId || "Not Set") + "\n\nBank: " + (u.bankAccNo || "Not Set") + "\n\nAmazon: " + (u.amazonEmail || "Not Set") + "\n\nRedeem: " + (u.redeemCodeAddr || "Not Set");
  await ctx.editMessageText("<b>Linked Withdraw Methods</b>\n\n<blockquote>" + bodyText + "</blockquote>", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "user_detail_" + uid, style: "primary" }]] }, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery(/^user_wd_hist_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  var uid = parseInt(ctx.callbackQuery.data.replace("user_wd_hist_", ""), 10);
  var withdrawals = await Withdrawal.find({ userId: uid }).sort({ createdAt: -1 }).limit(10).lean();
  var totalArr = await Withdrawal.aggregate([{ $match: { userId: uid, status: "Approved" } }, { $group: { _id: null, total: { $sum: "$amount" } } }]);
  var total = totalArr[0] ? totalArr[0].total : 0;
  var approved = await Withdrawal.countDocuments({ userId: uid, status: "Approved" });
  var pending = await Withdrawal.countDocuments({ userId: uid, status: "Pending" });
  var rejected = await Withdrawal.countDocuments({ userId: uid, status: "Rejected" });
  var bodyText = "Total: " + RUPEE + total.toFixed(2) + "\n✅ " + approved + " | ⏳ " + pending + " | ❌ " + rejected + "\n\n";
  if (withdrawals.length === 0) bodyText += "No withdrawals";
  else withdrawals.forEach(function(w, i) { var icon = w.status === "Approved" ? "✅" : (w.status === "Rejected" ? "❌" : "⏳"); bodyText += (i + 1) + ". " + icon + " " + RUPEE + w.amount + " — " + w.method + "\n" + formatDateTime(w.createdAt) + "\n\n"; });
  await ctx.editMessageText("<b>Withdraw History</b>\n\n<blockquote>" + bodyText + "</blockquote>", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "user_detail_" + uid, style: "primary" }]] }, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery(/^user_bal_hist_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  var uid = parseInt(ctx.callbackQuery.data.replace("user_bal_hist_", ""), 10);
  var history = await BalanceHistory.find({ userId: uid }).sort({ createdAt: -1 }).limit(15).lean();
  var u = await User.findOne({ userId: uid }).lean();
  var totalIn = 0, totalOut = 0;
  history.forEach(function(h) { if (h.amount >= 0) totalIn += h.amount; else totalOut += Math.abs(h.amount); });
  var bodyText = "🟢 Credited: " + RUPEE + totalIn.toFixed(2) + "\n🔴 Debited: " + RUPEE + totalOut.toFixed(2) + "\n💵 Current: " + formatBalance(u ? u.balance : 0) + "\n\n";
  if (history.length === 0) bodyText += "No transactions";
  else history.forEach(function(h, i) { var icon = h.amount >= 0 ? "🟢" : "🔴"; var sign = h.amount >= 0 ? "+" : ""; bodyText += (i + 1) + ". " + icon + " " + h.action + "\n   " + sign + RUPEE + h.amount.toFixed(2) + "\n" + formatDateTime(h.createdAt) + "\n\n"; });
  await ctx.editMessageText("<b>Balance History</b>\n\n<blockquote>" + bodyText + "</blockquote>", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "user_detail_" + uid, style: "primary" }]] }, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery(/^user_add_bal_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  var uid = parseInt(ctx.callbackQuery.data.replace("user_add_bal_", ""), 10);
  userState[ctx.from.id] = "UADD_WAIT_" + uid;
  await ctx.editMessageText("➕ Send amount to add to <code>" + uid + "</code>:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "user_detail_" + uid, style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^user_rem_bal_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  var uid = parseInt(ctx.callbackQuery.data.replace("user_rem_bal_", ""), 10);
  userState[ctx.from.id] = "UREM_WAIT_" + uid;
  await ctx.editMessageText("➖ Send amount to remove from <code>" + uid + "</code>:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "user_detail_" + uid, style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^user_send_msg_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  var uid = parseInt(ctx.callbackQuery.data.replace("user_send_msg_", ""), 10);
  userState[ctx.from.id] = "UMSG_WAIT_" + uid;
  await ctx.editMessageText("💬 Send message to <code>" + uid + "</code>:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "user_detail_" + uid, style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^user_ban_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  var uid = parseInt(ctx.callbackQuery.data.replace("user_ban_", ""), 10);
  var u = await User.findOne({ userId: uid });
  if (!u) return;
  u.isBanned = !u.isBanned;
  await u.save();
  await logAdminAction(ctx.from.id, ctx.from.first_name || "Admin", u.isBanned ? "User Banned" : "User Unbanned", String(uid), 0, uid);
  await ctx.answerCallbackQuery({ text: u.isBanned ? "Banned" : "Unbanned" }).catch(() => { });
});

bot.callbackQuery(/^fund_verify_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id)) && !(await isOwner(ctx.from.id))) return ctx.answerCallbackQuery({ text: "❌ Unauthorized!", show_alert: true }).catch(() => { });
  var uid = parseInt(ctx.callbackQuery.data.replace("fund_verify_", ""), 10);
  var history = await BalanceHistory.find({ userId: uid }).sort({ createdAt: -1 }).limit(30).lean();
  var bodyText = "";
  if (history.length === 0) bodyText = "No transactions.";
  else history.forEach(function(h) { var icon = h.amount >= 0 ? "✅" : "📤"; var sign = h.amount >= 0 ? "+" : ""; bodyText += icon + " " + h.action + "   " + sign + RUPEE + Math.abs(h.amount).toFixed(2) + "\n"; });
  await ctx.reply("💰 <b>Fund Verify</b>\n\n<blockquote>" + bodyText + "</blockquote>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Close", callback_data: "noop", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery(/^track_status_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id)) && !(await isOwner(ctx.from.id))) return ctx.answerCallbackQuery({ text: "❌ Unauthorized!", show_alert: true }).catch(() => { });
  var wdId = ctx.callbackQuery.data.replace("track_status_", "");
  var wd = await Withdrawal.findOne({ withdrawalId: wdId }).lean();
  if (!wd) return ctx.answerCallbackQuery({ text: "Not found", show_alert: true }).catch(() => { });
  var taxAmount = wd.taxAmount || 0;
  var netAmount = wd.netAmount || (wd.amount - taxAmount);
  var bodyText = "Request ID : #" + wd.userWithdrawalCount + "\nUser : " + wd.userId + "\nAmount : " + RUPEE + wd.amount.toFixed(2) + "\nAfter Tax : " + RUPEE + netAmount.toFixed(2) + "\n\n";
  if (wd.status === "Approved") bodyText += "Status : ✅ Approved\nApproved by " + (wd.approvedBy || "Admin") + "\nat " + formatDateTime(wd.approvedAt || wd.createdAt) + "\nTXN ID : " + wd.txnNumber;
  else if (wd.status === "Rejected") bodyText += "Status : ❌ Rejected\nRejected by " + (wd.approvedBy || "Admin") + "\nat " + formatDateTime(wd.approvedAt || wd.createdAt) + "\nRefunded : " + RUPEE + wd.amount.toFixed(2);
  else bodyText += "Status : ⏳ Pending\nWaiting for admin approval...";
  await ctx.reply("🔍 <b>Track Status</b>\n\n<blockquote>" + bodyText + "</blockquote>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Close", callback_data: "noop", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("adm_broadcast", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "BROADCAST_WAIT_MSG";
  global.broadcastCache = global.broadcastCache || {};
  delete global.broadcastCache[ctx.from.id];
  await renderBroadcastPage(ctx);
});

async function renderBroadcastPage(ctx) {
  var cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  var broadcasts = await Broadcast.find({ createdAt: { $gte: cutoff }, status: "Completed" }).sort({ createdAt: -1 }).limit(15).lean();
  var text = "📢 <b>Broadcast Setup</b>\n\n<b>Step 1 — Send Your Message</b>\nWrite your message just like a normal Telegram chat.\n\nYou can use Telegram's built-in formatting:\n• <b>Bold</b> • <i>Italic</i> • <u>Underline</u> • <s>Strike</s> • <code>Mono</code>\n• <a href=\"https://t.me\">Clickable Links</a> • <tg-spoiler>Spoiler</tg-spoiler>\n<blockquote>Quote 💬</blockquote>\n\n<i>No HTML or coding is required.</i>\nThe bot will send the message exactly as you format it. ✅\n\n<b>Step 2 — Choose a Send Mode</b>\n🚀 Direct Mode — Clean message (no forwarding tag)\n🔄 Forward Mode — Shows Forwarded from channel\n\n👉 <b>Now, send your message below</b> 👇";
  var kb = new InlineKeyboard();
  for (var i = 0; i < broadcasts.length; i++) {
    var b = broadcasts[i];
    var preview = getBroadcastPreview(b);
    var timeAgo = formatTimeAgo(b.createdAt);
    var label = preview + " — " + timeAgo;
    if (label.length > 40) label = label.substring(0, 38) + "..";
    kb.row({ text: label, callback_data: "bc_view_" + b.broadcastId, style: "primary" });
  }
  kb.row({ text: "Back", callback_data: "admin", style: "primary" });
  if (ctx.callbackQuery) await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
  else await ctx.reply(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

function getBroadcastPreview(b) {
  if (b.messageType === "text") {
    var content = (b.content || "").replace(/<[^>]*>/g, "").trim();
    if (!content) return "📢 Text";
    return content.length > 25 ? content.substring(0, 25) + "..." : content;
  }
  var icons = { photo: "📸 Photo", video: "🎬 Video", audio: "🎵 Audio", document: "📄 Document", sticker: "🎨 Sticker", voice: "🎤 Voice", animation: "🎬 GIF", forward: "🔄 Forward" };
  return icons[b.messageType] || "📢 Broadcast";
}

async function renderBroadcastConfirm(ctx, cacheObj) {
  var mode = cacheObj.mode || "direct";
  var modeIcon = mode === "direct" ? "🚀" : "🔄";
  var modeText = mode === "direct" ? "DIRECT MODE" : "FORWARD MODE";
  var modeDesc = mode === "direct" ? "Clean broadcast, no forwarding tag" : "Shows 'Forwarded from channel' tag";
  var buttonCount = 0;
  if (cacheObj.buttonRows) buttonCount = cacheObj.buttonRows.reduce(function(s, r) { return s + r.length; }, 0);
  var buttonText = buttonCount > 0 ? "✅ " + buttonCount + " Buttons" : "❌ No Buttons";
  var typeText = (cacheObj.type || "text").toUpperCase();
  var text = "⚠️ <b>Confirm Broadcast</b>\n\n<b>Type:</b> " + typeText + "\n<b>Mode:</b> " + modeIcon + " <b>" + modeText + "</b> (" + modeDesc + ")\n<b>Buttons:</b> " + buttonText + "\n\n<i>Select mode then click Confirm:</i>\n• 🚀 Direct Mode: Fast, clean (recommended)\n• 🔄 Forward Mode: Shows 'Forwarded from channel' tag\n\n<b>Do you want to send this message to all users?</b>";
  var directBtn = mode === "direct" ? "✅ Direct Mode" : "Direct Mode";
  var forwardBtn = mode === "forward" ? "✅ Forward Mode" : "Forward Mode";
  var kb = new InlineKeyboard()
    .row({ text: directBtn, callback_data: "broadcast_mode_direct", style: "success" }, { text: forwardBtn, callback_data: "broadcast_mode_forward", style: "primary" })
    .row({ text: "Add Buttons", callback_data: "broadcast_add_buttons", style: "primary" })
    .row({ text: "Confirm & Send", callback_data: "broadcast_confirm_send", style: "success" }, { text: "Cancel", callback_data: "broadcast_cancel", style: "danger" })
    .row({ text: "Back", callback_data: "adm_broadcast", style: "primary" });
  if (ctx.callbackQuery) await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
  else await ctx.reply(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

bot.callbackQuery("broadcast_mode_direct", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var userId = ctx.from.id;
  if (!global.broadcastCache || !global.broadcastCache[userId]) return ctx.answerCallbackQuery({ text: "Expired!", show_alert: true }).catch(() => { });
  global.broadcastCache[userId].mode = "direct";
  await ctx.answerCallbackQuery({ text: "🚀 Direct Mode" }).catch(() => { });
  await renderBroadcastConfirm(ctx, global.broadcastCache[userId]);
});

bot.callbackQuery("broadcast_mode_forward", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var userId = ctx.from.id;
  if (!global.broadcastCache || !global.broadcastCache[userId]) return ctx.answerCallbackQuery({ text: "Expired!", show_alert: true }).catch(() => { });
  global.broadcastCache[userId].mode = "forward";
  await ctx.answerCallbackQuery({ text: "🔄 Forward Mode" }).catch(() => { });
  await renderBroadcastConfirm(ctx, global.broadcastCache[userId]);
});

bot.callbackQuery("broadcast_add_buttons", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "BROADCAST_ADD_BUTTONS";
  var text = "⌨️ <b>Add Inline Buttons</b>\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n🟢 <b>Basic Format (One Button)</b>\n<code>Button Text - https://example.com</code>\n\n🟢 <b>Multiple Buttons (New Row)</b>\n<code>Join Channel - https://t.me/YourChannel\nSupport - https://t.me/YourSupport</code>\n\n🟢 <b>Two Buttons In Same Row</b>\n<code>Join - https://t.me/A && Support - https://t.me/B</code>\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n📌 <b>Rules:</b>\n• Each new line = new row\n• Use && to place buttons in same row";
  await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "broadcast_confirm_back", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("broadcast_confirm_back", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var userId = ctx.from.id;
  var cacheObj = global.broadcastCache && global.broadcastCache[userId];
  if (!cacheObj) return ctx.answerCallbackQuery({ text: "Expired!", show_alert: true }).catch(() => { });
  await renderBroadcastConfirm(ctx, cacheObj);
});

bot.callbackQuery("broadcast_cancel", async (ctx) => {
  var userId = ctx.from.id;
  delete userState[userId];
  if (global.broadcastCache) delete global.broadcastCache[userId];
  await ctx.answerCallbackQuery({ text: "❌ Cancelled" }).catch(() => { });
  await renderBroadcastPage(ctx);
});

bot.callbackQuery("broadcast_confirm_send", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var userId = ctx.from.id;
  var cacheObj = global.broadcastCache && global.broadcastCache[userId];
  if (!cacheObj) return ctx.answerCallbackQuery({ text: "Expired!", show_alert: true }).catch(() => { });
  if (cacheObj.confirmed) return ctx.answerCallbackQuery({ text: "Already confirmed!", show_alert: true }).catch(() => { });
  cacheObj.confirmed = true;
  var mode = cacheObj.mode || "direct";
  var modeIcon = mode === "direct" ? "🚀" : "🔄";
  var modeText = mode === "direct" ? "DIRECT MODE" : "FORWARD MODE";
  delete userState[userId];
  delete global.broadcastCache[userId];
  await ctx.answerCallbackQuery({ text: "🚀 Broadcasting..." }).catch(() => { });
  var totalUsers = await User.countDocuments({});
  await ctx.editMessageText("📢 <b>Broadcasting...</b>\n\n📢 <b>Mode:</b> " + modeIcon + " " + modeText + "\n👥 <b>Total Users:</b> " + totalUsers + "\n\n⏳ Starting...", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back to Admin", callback_data: "admin", style: "primary" }]] } }).catch(() => { });
  setImmediate(async () => { await runBroadcast(userId, ctx, cacheObj, totalUsers); });
});

async function sendBroadcastWithButtons(bot, userId, cacheObj, inlineKb) {
  var sendOpts = { parse_mode: "HTML" };
  if (inlineKb) sendOpts.reply_markup = inlineKb;
  if (cacheObj.type === "text") return await bot.api.sendMessage(userId, cacheObj.content, sendOpts);
  if (cacheObj.type === "photo") return await bot.api.sendPhoto(userId, cacheObj.fileId, Object.assign({}, sendOpts, { caption: cacheObj.caption || "" }));
  if (cacheObj.type === "video") return await bot.api.sendVideo(userId, cacheObj.fileId, Object.assign({}, sendOpts, { caption: cacheObj.caption || "" }));
  if (cacheObj.type === "audio") return await bot.api.sendAudio(userId, cacheObj.fileId, Object.assign({}, sendOpts, { caption: cacheObj.caption || "" }));
  if (cacheObj.type === "document") return await bot.api.sendDocument(userId, cacheObj.fileId, Object.assign({}, sendOpts, { caption: cacheObj.caption || "" }));
  if (cacheObj.type === "sticker") return await bot.api.sendSticker(userId, cacheObj.fileId, inlineKb ? { reply_markup: inlineKb } : {});
  if (cacheObj.type === "animation") return await bot.api.sendAnimation(userId, cacheObj.fileId, Object.assign({}, sendOpts, { caption: cacheObj.caption || "" }));
  if (cacheObj.type === "voice") return await bot.api.sendVoice(userId, cacheObj.fileId, Object.assign({}, sendOpts, { caption: cacheObj.caption || "" }));
}

async function runBroadcast(adminId, ctx, cacheObj, totalUsers) {
  try {
    var startTime = Date.now();
    var allUsers = await User.find({}).lean();
    var total = allUsers.length;
    var sent = 0, failed = 0, processed = 0;
    var successfulUserIds = [];
    var mode = cacheObj.mode || "direct";
    var modeIcon = mode === "direct" ? "\uD83D\uDE80" : "\uD83D\uDD04";
    var modeText = mode === "direct" ? "DIRECT MODE" : "FORWARD MODE";
    var inlineKb = null;
    if (cacheObj.buttonRows && cacheObj.buttonRows.length > 0) inlineKb = buildInlineKeyboardFromRows(cacheObj.buttonRows);
    var statusMsg;
    try {
      statusMsg = await bot.api.sendMessage(adminId, "\uD83D\uDE80 <b>Broadcast Running...</b>\n\n\uD83D\uDCE2 <b>Mode:</b> " + modeIcon + " " + modeText + "\n\uD83D\uDC65 <b>Total:</b> " + total + "\n\n\u23F3 Starting...", { parse_mode: "HTML" });
    } catch (e) { }
    var lastUpdate = Date.now();
    var UPDATE_INTERVAL = 1500;
    for (var ui = 0; ui < allUsers.length; ui++) {
      var u = allUsers[ui];
      try {
        if (cacheObj.fromChatId && cacheObj.fromMessageId && cacheObj.type === "forward") {
          if (mode === "forward") {
            await bot.api.forwardMessage(u.userId, cacheObj.fromChatId, cacheObj.fromMessageId);
          } else {
            var copyOpts = inlineKb ? { reply_markup: inlineKb } : {};
            await bot.api.copyMessage(u.userId, cacheObj.fromChatId, cacheObj.fromMessageId, copyOpts);
          }
        } else if (mode === "forward" && cacheObj.fromChatId && cacheObj.fromMessageId) {
          await bot.api.forwardMessage(u.userId, cacheObj.fromChatId, cacheObj.fromMessageId);
        } else {
          await sendBroadcastWithButtons(bot, u.userId, cacheObj, inlineKb);
        }
        sent++;
        successfulUserIds.push(u.userId);
      } catch (e) { failed++; }
      processed++;
      var now = Date.now();
      if (now - lastUpdate > UPDATE_INTERVAL && statusMsg) {
        var elapsed = (now - startTime) / 1000;
        var speed = elapsed > 0 ? processed / elapsed : 0;
        var percent = total > 0 ? (processed / total) * 100 : 0;
        var bar = makeProgressBar(percent);
        try {
          await bot.api.editMessageText(adminId, statusMsg.message_id, "\uD83D\uDE80 <b>Broadcast Running...</b>\n\n\uD83D\uDCE2 <b>Mode:</b> " + modeIcon + " " + modeText + "\n\uD83D\uDCCA <b>Progress:</b> " + percent.toFixed(1) + "%\n" + bar + "\n\n\uD83D\uDC65 <b>Total:</b> " + total + "\n\u2705 <b>Success:</b> " + sent + "\n\u274C <b>Failed:</b> " + failed + "\n\u26A1 <b>Speed:</b> " + speed.toFixed(1) + " msg/sec", { parse_mode: "HTML" });
        } catch (e) { }
        lastUpdate = now;
      }
      await new Promise(function(r) { setTimeout(r, 40); });
    }
    var totalTime = (Date.now() - startTime) / 1000;
    var avgSpeed = totalTime > 0 ? total / totalTime : 0;
    var broadcastId = Math.floor(100000 + Math.random() * 900000).toString();
    var broadcastNotificationsStored = await storeMiniAppBroadcastNotifications(successfulUserIds, broadcastId, cacheObj.content || cacheObj.caption || "", cacheObj.type || "text");
    await Broadcast.create({ broadcastId: broadcastId, adminId: adminId, adminName: "Admin", messageType: cacheObj.type || "text", content: cacheObj.content || cacheObj.caption || "", fileId: cacheObj.fileId || "", sentCount: sent, failedCount: failed, totalCount: total, timeTaken: parseFloat(totalTime.toFixed(1)), status: failed === 0 ? "Completed" : "Partial", notificationsStored: broadcastNotificationsStored });
    if (statusMsg) {
      try {
        await bot.api.editMessageText(adminId, statusMsg.message_id, "\u2705 <b>Broadcast Completed!</b>\n\n\uD83D\uDCE2 <b>Mode:</b> " + modeIcon + " " + modeText + "\n\uD83D\uDC65 <b>Total:</b> " + total + "\n\u2705 <b>Success:</b> " + sent + "\n\u274C <b>Failed:</b> " + failed + "\n\u26A1 <b>Avg Speed:</b> " + avgSpeed.toFixed(1) + " msg/sec\n\u23F1\uFE0F <b>Time:</b> " + totalTime.toFixed(1) + "s", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "\u2B05\uFE0F Back", callback_data: "admin", style: "primary" }]] } });
      } catch (e) { }
    }
  } catch (e) { console.error("runBroadcast error:", e.message); }
}

bot.callbackQuery(/^bc_view_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var bcId = ctx.callbackQuery.data.replace("bc_view_", "");
  var b = await Broadcast.findOne({ broadcastId: bcId }).lean();
  if (!b) return ctx.answerCallbackQuery({ text: "Not found", show_alert: true }).catch(() => { });
  var typeIcon = { text: "📝", photo: "📸", video: "🎬", audio: "🎵", document: "📄", sticker: "🎨", voice: "🎤", animation: "🎬", forward: "🔄" }[b.messageType] || "📢";
  var bodyText = typeIcon + " Type: " + b.messageType + "\n👥 Sent: " + b.sentCount + "\n❌ Failed: " + b.failedCount + "\n📊 Total: " + b.totalCount + "\n⏱️ Time: " + b.timeTaken + "s\n🕐 " + formatDateTime(b.createdAt) + "\n";
  if (b.content) bodyText += "\nContent:\n" + b.content;
  var kb = new InlineKeyboard().row({ text: "🗑️ Delete", callback_data: "bc_del_" + bcId, style: "danger" }).row({ text: "Back", callback_data: "adm_broadcast", style: "primary" });
  await ctx.editMessageText("📢 <b>Broadcast Details</b>\n\n<blockquote>" + bodyText + "</blockquote>", { parse_mode: "HTML", reply_markup: kb }).catch(() => { });
});

bot.callbackQuery(/^bc_del_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var bcId = ctx.callbackQuery.data.replace("bc_del_", "");
  await Broadcast.deleteOne({ broadcastId: bcId });
  await logAdminAction(ctx.from.id, ctx.from.first_name || "Admin", "Broadcast Deleted", bcId, 0, null);
  await ctx.answerCallbackQuery({ text: "🗑️ Deleted!" }).catch(() => { });
  await renderBroadcastPage(ctx);
});

async function getMiniAppUrl() {
  var url = process.env.MINIAPP_URL || "";
  if (!url) { try { url = (await getConfig("miniapp_url", "")) || ""; } catch (e) { } }
  if (!url && process.env.RENDER_EXTERNAL_URL) url = String(process.env.RENDER_EXTERNAL_URL).replace(/\/+$/, "") + "/miniapp";
  if (!url) return null;
  url = String(url).trim();
  if (url.indexOf("http") !== 0) url = "https://" + url;
  if (url.indexOf("/miniapp") < 0) url = url.replace(/\/+$/, "") + "/miniapp";
  return url;
}

async function sendMiniAppButton(ctx) {
  try {
    var url = await getMiniAppUrl();
    if (!url || url.indexOf("https://") !== 0) return;
    var kb = new InlineKeyboard().webApp("🚀 Open Mini App", url);
    await ctx.reply("📱 <b>Mini App</b> — balance, tasks, withdraw & more:", { parse_mode: "HTML", reply_markup: kb }).catch(() => { });
  } catch (e) { }
}

bot.command("app", async (ctx) => {
  var url = await getMiniAppUrl();
  if (!url || url.indexOf("https://") !== 0) return ctx.reply("Mini App is not configured yet.").catch(() => { });
  var kb = new InlineKeyboard().webApp("🚀 Open Mini App", url);
  return ctx.reply("📱 <b>Mini App</b>", { parse_mode: "HTML", reply_markup: kb }).catch(() => { });
});

bot.command("start", async (ctx) => {
  try {
    delete userState[ctx.from.id];
    var userId = ctx.from.id;
    var existingUser = await User.findOne({ userId }).lean();
    var isNewUser = !existingUser;
    var user = await getUser(userId);
    user.firstName = ctx.from.first_name || "";
    user.lastName = ctx.from.last_name || "";
    user.username = ctx.from.username || "";
    var startPayloadForReferral = String(ctx.match || "").trim().split(/\s+/)[0];
    var referralMatch = startPayloadForReferral.match(/^ref_(\d+)$/i);
    if (isNewUser && referralMatch) {
      var referralOwnerId = Number(referralMatch[1]);
      if (Number.isSafeInteger(referralOwnerId) && referralOwnerId > 0 && referralOwnerId !== Number(userId) && await User.exists({ userId: referralOwnerId })) user.referredBy = referralOwnerId;
    }
    await user.save();
    if (isNewUser) {
      await NewUserLog.findOneAndUpdate({ userId }, { firstName: ctx.from.first_name || "", username: ctx.from.username || "", startTime: new Date() }, { upsert: true });
      var nameStr = ((ctx.from.first_name || "") + " " + (ctx.from.last_name || "")).trim() || "No Name";
      var usernameStr = ctx.from.username ? "@" + ctx.from.username : "No Username";
      var notifMsg = "🆕 <b>New User Started Bot!</b>\n\n👤 " + nameStr + "\n🆔 <code>" + userId + "</code>\n📛 " + usernameStr + "\n💰 " + RUPEE + user.balance.toFixed(2) + "\n📅 " + formatDateTime(new Date());
      var profileKb = { inline_keyboard: [[{ text: "👤 Open Profile", url: "tg://user?id=" + userId, style: "primary" }]] };
      var newUserNotif = await getConfig("new_user_notif", true);
      if (newUserNotif) {
        try { await ctx.api.sendMessage(MAIN_OWNER_ID, notifMsg, { parse_mode: "HTML", reply_markup: profileKb }).catch(() => { }); } catch (e) { }
      }
    }
    if (user.isBanned) return ctx.reply("You are banned from using this bot.").catch(() => { });
    var startArgument = String(ctx.match || "").trim().split(/\s+/)[0].toLowerCase();
    if (startArgument === "adminpanel") {
      if (!(await isAdmin(userId))) return ctx.reply("Unauthorized.").catch(() => { });
      await sendAdminPanel(ctx, false);
      return;
    }
    var botStatus = await getConfig("bot_status", "active");
    if (botStatus === "maintenance" || botStatus === "disabled") {
      var isAdminUser = await isAdmin(userId);
      if (!isAdminUser) {
        var botOffText;
        if (botStatus === "maintenance") botOffText = await getConfig("bot_maintenance_text", "⚠️ Bot is under maintenance. Please try again later.");
        else botOffText = await getConfig("bot_off_text", "❌ Bot is currently disabled.");
        return ctx.reply(botOffText, { parse_mode: "HTML" }).catch(() => { });
      }
    }
    var isJoined = await checkForceJoin(ctx);
    if (!isJoined) return sendForceJoinMessage(ctx);
    var titleText = await getConfig("start_title_text", DEFAULT_START_TEXT.title);
    var linkPrefix = await getConfig("start_link_prefix", DEFAULT_START_TEXT.linkPrefix);
    var linkClickable = await getConfig("start_link_clickable", DEFAULT_START_TEXT.linkClickable);
    var welcomeLink = await getConfig("welcome_channel_link", "https://t.me/yourchannel");
    var finalLink = convertOwnerLink(welcomeLink);
    var welcomeText = titleText + "\n\n" + linkPrefix + '<a href="' + finalLink + '">' + linkClickable + "</a>";
    var socialLinks = await SocialLink.find({}).lean();
    if (socialLinks.length > 0) {
      welcomeText += "\n\n";
      for (var i = 0; i < socialLinks.length; i++) welcomeText += '<a href="' + socialLinks[i].link + '">' + socialLinks[i].name + "</a>  ";
    }
    try {
      await ctx.reply(welcomeText, { reply_markup: await buildKeyboardFromLayout(userId), parse_mode: "HTML" });
    } catch (htmlErr) {
      await ctx.reply(titleText + "\n\n" + linkPrefix + linkClickable + "\n" + finalLink, { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
    }
  } catch (err) {
    try { await ctx.reply("❌ Error: " + err.message).catch(() => { }); } catch (e) { }
  }
});

async function sendForceJoinMessage(ctx) {
  var channels = await Channel.find({ isActive: true, isHidden: { $ne: true } }).sort({ order: 1, addedAt: 1 }).lean();
  if (!channels || channels.length === 0) return null;
  var userId = ctx.from.id;
  var showMode = await getConfig("show_mode", "all");
  var displayChannels = [];
  var notJoinedCount = 0;
  for (var i = 0; i < channels.length; i++) {
    var ch = channels[i];
    var isJoined = false;
    try {
      var member = await ctx.api.getChatMember(ch.channelId, userId);
      if (["member", "administrator", "creator"].indexOf(member.status) >= 0) isJoined = true;
    } catch (e) { }
    if (!isJoined) notJoinedCount++;
    if (showMode === "all" || !isJoined) displayChannels.push(Object.assign({}, ch, { isJoined: isJoined }));
  }
  if (displayChannels.length === 0) return null;
  var title = "\u26A0\uFE0F " + toSmallCaps("You Must Join Our Channels!");
  var bodyText = "\uD83D\uDC47 " + toSmallCaps("Join all channels below") + ":";
  var text = title + "\n\n<blockquote>" + bodyText + "</blockquote>";
  if (notJoinedCount > 0) text += "\n\n" + toSmallCaps("You have not joined in " + notJoinedCount + " channels");
  var rows = [];
  for (var j = 0; j < displayChannels.length; j++) {
    var dch = displayChannels[j];
    rows.push([{ text: "\uD83D\uDCE2 " + (dch.displayName || dch.channelId), url: dch.inviteLink, style: dch.isJoined ? "success" : "danger" }]);
  }
  rows.push([{ text: "\u2705 Claim", callback_data: "check_join", style: "success" }]);
  return ctx.reply(text, { reply_markup: { inline_keyboard: rows }, parse_mode: "HTML" }).catch(function() { });
}

bot.callbackQuery("check_join", async (ctx) => {
  var userId = ctx.from.id;
  var isJoined = await checkForceJoin(ctx);
  if (!isJoined) {
    await ctx.answerCallbackQuery({ text: "You must join all channels first!", show_alert: true }).catch(() => { });
    await ctx.deleteMessage().catch(() => { });
    await sendForceJoinMessage(ctx);
    return;
  }
  await ctx.answerCallbackQuery({ text: "Verified!" }).catch(() => { });
  await ctx.deleteMessage().catch(() => { });
  await ctx.reply("✅ " + toSmallCaps("Verified!") + "\n\n" + toSmallCaps("Welcome to the bot!"), { parse_mode: "HTML", reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
});

global.lastBalance = global.lastBalance || {};

const BONUS_STYLES = {
  dice: { key: "dice", emoji: "🎲", label: "Dice" },
  dart: { key: "dart", emoji: "🎯", label: "Dart" },
  basketball: { key: "basketball", emoji: "🏀", label: "Basketball" },
  football: { key: "football", emoji: "⚽", label: "Football" },
  bowling: { key: "bowling", emoji: "🎳", label: "Bowling" }
};

function formatWalletStatement(user) {
  var walletId = user && (user.walletId || user.userId) || "000000000";
  var balance = Number(user && user.balance) || 0;
  var xp = Number(user && user.xp) || 0;
  return [
    "━━━━━ 💳 Wallet Statement ━━━━━",
    "",
    "🔵 ᴡᴀʟʟᴇᴛ ɪᴅ ➝ " + escapeHtml(walletId),
    "🧾 ʙᴀʟᴀɴᴄᴇ ➝ " + formatBalance(balance),
    "⚡ ʟᴇᴠᴇʟ ➝ " + xp.toFixed(1) + " XP",
    "",
    "❝ ʙᴜɪʟᴛ ᴡɪᴛʜ ꜱᴇᴄᴜʀɪᴛʏ ʏᴏᴜ ᴄᴀɴ ᴛʀᴜꜱᴛ.",
    "ꜱᴜᴘᴘᴏʀᴛ ᴛʜᴀᴛ ʀᴇꜱᴘᴏɴᴅꜱ ᴘʀᴏᴍᴘᴛʟʏ ❞"
  ].join("\n");
}

function formatRemainingTime(ms) {
  var totalSeconds = Math.max(0, Math.floor(ms / 1000));
  var hours = Math.floor(totalSeconds / 3600);
  var minutes = Math.floor((totalSeconds % 3600) / 60);
  var seconds = totalSeconds % 60;
  return hours + " Hours " + minutes + " Minutes " + seconds + " Seconds";
}

function getWalletKeyboard(inlineStyles, depositEnabled) {
  inlineStyles = inlineStyles || {};
  var rows = [
    [{ text: "📊 " + toSmallCaps("Balance Statement"), callback_data: "wallet_statement", style: inlineStyles.balance_statement || "primary" }],
    [{ text: "💰 " + toSmallCaps("Live Fund"), callback_data: "live_fund", style: inlineStyles.live_fund || "primary" }],
    [{ text: "🔄 " + toSmallCaps("Refresh"), callback_data: "wallet_refresh", style: "primary" }]
  ];
  if (depositEnabled) rows.push([{ text: "💰 " + toSmallCaps("Deposit"), callback_data: "user_deposit", style: inlineStyles.deposit || "primary" }]);
  return { inline_keyboard: rows };
}

function getBonusStyleKeyboard() {
  return { inline_keyboard: Object.keys(BONUS_STYLES).map(function(key) {
    var style = BONUS_STYLES[key];
    return [{ text: style.emoji, callback_data: "bonus_style_" + key, style: "success" }];
  }).concat([[{ text: "🔙 Back to Gift Code", callback_data: "gift_bonus_menu", style: "primary" }]]) };
}

function getGiftBonusKeyboard() {
  return { inline_keyboard: [
    [{ text: "🎁 Daily Bonus", callback_data: "gift_bonus_daily", style: "success" }],
    [{ text: "🎟️ Gift Code", callback_data: "gift_redeem_start", style: "primary" }]
  ] };
}

async function sendGiftBonusMenu(ctx, isEdit) {
  var userId = ctx.from && ctx.from.id;
  if (!userId) return;
  var user = await User.findOne({ userId: userId }).lean();
  if (!user) return ctx.reply("യൂസർ പ്രൊഫൈൽ കണ്ടെത്തിയില്ല. ദയവായി /start നൽകുക.");
  var text = "Choose an option below:";
  if (isEdit && ctx.callbackQuery) return ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: getGiftBonusKeyboard() }).catch(() => { });
  return ctx.reply(text, { parse_mode: "HTML", reply_markup: getGiftBonusKeyboard() });
}

async function sendBonusStyleMenu(ctx, isEdit) {
  var userId = ctx.from && ctx.from.id;
  if (!userId) return;
  var user = await User.findOne({ userId: userId }).lean();
  if (!user) return ctx.reply("യൂസർ പ്രൊഫൈൽ കണ്ടെത്തിയില്ല. ദയവായി /start നൽകുക.");
  var cooldownMs = 24 * 60 * 60 * 1000;
  var lastClaim = user.lastDailyBonusPaidAt ? new Date(user.lastDailyBonusPaidAt).getTime() : 0;
  if (lastClaim && Date.now() - lastClaim < cooldownMs) {
    var waitText = "🤕 Already Claimed Bonus Amount.\n\n🎁 Wait " + formatRemainingTime(cooldownMs - (Date.now() - lastClaim)) + " !!";
    if (isEdit && ctx.callbackQuery) return ctx.editMessageText(waitText, { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "gift_bonus_menu", style: "primary" }]] } }).catch(() => { });
    return ctx.reply(waitText, { reply_markup: { inline_keyboard: [[{ text: "Back to Gift Code", callback_data: "gift_bonus_menu", style: "primary" }]] } });
  }
  var menuText = "🎁 <b>Choose Your Bonus Style</b>\n\nTelegram will roll the selected style. The value shown is added to your XP only; your cash balance will not change.";
  if (isEdit && ctx.callbackQuery) return ctx.editMessageText(menuText, { parse_mode: "HTML", reply_markup: getBonusStyleKeyboard() }).catch(() => { });
  return ctx.reply(menuText, { parse_mode: "HTML", reply_markup: getBonusStyleKeyboard() });
}

async function claimBonusWithStyle(ctx, styleKey) {
  var style = BONUS_STYLES[styleKey];
  var userId = ctx.from && Number(ctx.from.id);
  if (!style || !userId) return;

  var cooldownMs = 24 * 60 * 60 * 1000;
  var now = new Date();
  var cutoff = new Date(now.getTime() - cooldownMs);
  var existing = await User.findOne({ userId: userId }).lean();
  if (!existing) return ctx.reply("യൂസർ പ്രൊഫൈൽ കണ്ടെത്തിയില്ല. ദയവായി /start നൽകുക.");

  // Only successful bonus claims start the cooldown; legacy claims before this marker won't lock users out.
  var lastClaim = existing.lastDailyBonusPaidAt ? new Date(existing.lastDailyBonusPaidAt) : null;
  if (lastClaim && Number.isFinite(lastClaim.getTime()) && now.getTime() - lastClaim.getTime() < cooldownMs) {
    var remainingMs = cooldownMs - (now.getTime() - lastClaim.getTime());
    return ctx.reply("🤕 Already Claimed Bonus Amount.\n\n🎁 Wait " + formatRemainingTime(remainingMs) + " !!");
  }

  // The amount is the actual Telegram dice result, not a fixed six.
  var rolledValue = null;
  try {
    var diceMessage = await ctx.replyWithDice(style.emoji);
    var telegramValue = Number(diceMessage && diceMessage.dice && diceMessage.dice.value);
    if (Number.isFinite(telegramValue) && telegramValue > 0) rolledValue = telegramValue;
  } catch (_) { }
  if (!Number.isInteger(rolledValue) || rolledValue < 1 || rolledValue > 6) {
    return ctx.reply("❌ Telegram did not return a valid roll. Please try again.");
  }
  var amount = rolledValue;

  // Atomic 24-hour cooldown prevents concurrent double claims.
  var updated;
  try {
    updated = await User.findOneAndUpdate({
      userId: userId,
      $or: [
        { lastDailyBonusPaidAt: { $exists: false } },
        { lastDailyBonusPaidAt: null },
        { lastDailyBonusPaidAt: { $lte: cutoff } }
      ]
    }, {
      $inc: { xp: amount },
      $set: { lastDailyBonusAt: now, lastDailyBonusPaidAt: now, lastBonusStyle: style.key }
    }, { new: true }).lean();
  } catch (error) {
    console.error("Daily bonus update error:", error && error.message || error);
    return ctx.reply("❌ Bonus could not be saved. Please try again later.");
  }

  if (!updated) {
    var fresh = await User.findOne({ userId: userId }).lean();
    var freshLast = fresh && fresh.lastDailyBonusPaidAt ? new Date(fresh.lastDailyBonusPaidAt).getTime() : Date.now();
    var remaining = Math.max(0, cooldownMs - (Date.now() - freshLast));
    return ctx.reply("🤕 Already Claimed Bonus Amount.\n\n🎁 Wait " + formatRemainingTime(remaining) + " !!");
  }

  return ctx.reply("🎁 Bonus " + amount + " XP Claimed Successfully!");
}

async function sendBalancePage(ctx, edit, animate) {
  if (edit === undefined) edit = false;
  if (animate === undefined) animate = true;
  try {
    var userId = ctx.from.id;
    var user = await getUser(userId);
    var newBalance = user.balance;
    var welcomeText = await getConfig("balance_welcome_text", DEFAULT_BALANCE_TEXT.welcome);
    var footerText = await getConfig("balance_footer_text", DEFAULT_BALANCE_TEXT.footer);
    welcomeText = String(welcomeText || DEFAULT_BALANCE_TEXT.welcome);
    footerText = String(footerText || DEFAULT_BALANCE_TEXT.footer);
    var startBalance = 0;
    var isRefresh = animate && ctx.callbackQuery && /^(?:refresh_balance_only|wallet_refresh)$/.test(ctx.callbackQuery.data);
    if (isRefresh && global.lastBalance[userId] !== undefined) startBalance = global.lastBalance[userId];
    global.lastBalance[userId] = newBalance;
    var balanceDisplay = formatBalance(newBalance);
    var xpDisplay = (Number(user.xp) || 0).toFixed(1);
    var msg = welcomeText + "\n\n🔵 " + toSmallCaps("Wallet ID") + " ➝ <code>" + userId + "</code>\n🧾 " + toSmallCaps("Balance") + " ➝ <code>" + balanceDisplay + "</code>\n⚡ " + toSmallCaps("Level") + " ➝ <code>" + xpDisplay + " XP</code>\n\n<blockquote>" + footerText + "</blockquote>";
    var inlineStyles = await getConfig("inline_button_styles", {});
    var depositEnabled = await getAddFundEnabled();
    var kb = getWalletKeyboard(inlineStyles, depositEnabled);
    var shouldAnimate = animate && newBalance > 0 && startBalance !== newBalance;
    if (shouldAnimate) {
      var messageId = null;
      var chatId = ctx.chat.id;
      if (edit && ctx.callbackQuery) {
        messageId = ctx.callbackQuery.message.message_id;
      } else {
        var initialMsg = msg.replace(new RegExp(RUPEE + "[\d,]+\\.\d{2}"), RUPEE + "0.00");
        var sent = await ctx.reply(initialMsg, { reply_markup: kb, parse_mode: "HTML" }).catch(function() { return null; });
        if (sent) messageId = sent.message_id;
      }
      if (messageId) {
        var steps = 8;
        var diff = newBalance - startBalance;
        for (var i = 1; i <= steps; i++) {
          var progress = i / steps;
          var eased = 1 - Math.pow(1 - progress, 3);
          var currentBalance = startBalance + (diff * eased);
          var animMsg = msg.replace(new RegExp(RUPEE + "[\d,]+\\.\d{2}"), RUPEE + currentBalance.toFixed(2));
          try {
            await ctx.api.editMessageText(chatId, messageId, animMsg, { reply_markup: kb, parse_mode: "HTML" }).catch(function() { });
          } catch (e) { }
          await new Promise(function(r) { setTimeout(r, 100); });
        }
        await ctx.api.editMessageText(chatId, messageId, msg, { reply_markup: kb, parse_mode: "HTML" }).catch(function() { });
        return;
      }
    }
    try {
      if (edit && ctx.callbackQuery) await ctx.editMessageText(msg, { reply_markup: kb, parse_mode: "HTML" });
      else await ctx.reply(msg, { reply_markup: kb, parse_mode: "HTML" });
    } catch (htmlErr) {
      var plainWelcome = String(welcomeText).replace(/<[^>]*>/g, "");
      var plainFooter = String(footerText).replace(/<[^>]*>/g, "");
      var plainMsg = plainWelcome + "\n\n🔵 Wallet ID ➝ " + userId + "\n🧾 Balance ➝ " + balanceDisplay + "\n⚡ Level ➝ " + xpDisplay + " XP\n\n" + plainFooter;
      if (edit && ctx.callbackQuery) await ctx.editMessageText(plainMsg, { reply_markup: kb }).catch(() => { });
      else await ctx.reply(plainMsg, { reply_markup: kb }).catch(() => { });
    }
  } catch (e) {
    console.error("sendBalancePage error:", e.message);
    try { var fallbackUser = await getUser(ctx.from.id); await ctx.reply("💰 Balance: " + RUPEE + Number(fallbackUser.balance || 0).toFixed(2) + "\n⚡ Level: " + (Number(fallbackUser.xp) || 0).toFixed(1) + " XP").catch(() => { }); } catch (_) { }
  }
}

async function sendPayoutMethodPage(ctx, edit) {
  if (edit === undefined) edit = false;
  try {
    var userId = ctx.from.id;
    var user = await getUser(userId);
    var fmt = function(val) { return (val && val !== "Not Set" && String(val).trim() !== "") ? String(val) : "Not Set"; };
    var upiWs = await WithdrawSettings.findOne({ method: "upi" }).lean();
    var bankWs = await WithdrawSettings.findOne({ method: "bank" }).lean();
    var showUPI = upiWs ? upiWs.isActive : false;
    var showBank = bankWs ? bankWs.isActive : false;
    var msg = "<b>" + toSmallCaps("Payout Method") + "</b>\n\n";
    if (showUPI) msg += toSmallCaps("UPI") + " : " + fmt(user.upiId) + "\n\n";
    msg += toSmallCaps("Set Wallet") + " : " + fmt(user.walletNumber) + "\n\n";
    if (showBank) msg += toSmallCaps("Bank") + " : " + ((user.bankAccNo !== "Not Set") ? (user.bankAccNo + " (" + user.bankIfsc + ")") : "Not Set") + "\n";
    var kb = new InlineKeyboard();
    if (showUPI) kb.row({ text: "Set UPI", callback_data: "set_upi", style: "primary" });
    kb.row({ text: "Set Wallet", callback_data: "set_wallet_number", style: "primary" });
    if (showBank) kb.row({ text: "Set Bank", callback_data: "set_bank", style: "primary" });
    if (edit && ctx.callbackQuery) await ctx.editMessageText(msg, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
    else await ctx.reply(msg, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
  } catch (e) { console.error("sendPayoutMethodPage:", e.message); }
}

bot.callbackQuery("set_upi", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  userState[ctx.from.id] = "SET_UPI_ACC";
  await ctx.editMessageText("📝 Send your UPI ID:\n\nExample: <code>yourname@upi</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "btn_payout_back", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("set_wallet_number", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  userState[ctx.from.id] = "SET_WALLET_NUMBER";
  await ctx.editMessageText("📝 Send your Wallet Number (10-12 digits):", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "btn_payout_back", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("set_bank", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  userState[ctx.from.id] = "SET_BANK_ACCNO";
  await ctx.editMessageText("🏦 Send Your Bank Account Number (9-18 digits):", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "btn_payout_back", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery("btn_payout_back", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  delete userState[ctx.from.id];
  await sendPayoutMethodPage(ctx, true);
});

bot.callbackQuery("back_to_withdraw", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  delete userState[ctx.from.id];
  var buttons = await buildWithdrawMenu();
  if (buttons.length === 0) {
    return ctx.editMessageText("<b>" + toSmallCaps("Choose Withdraw Method") + "</b>\n\n❌ " + toSmallCaps("No withdraw methods available."), { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "back_to_balance", style: "primary" }]] } }).catch(() => { });
  }
  await ctx.editMessageText("<b>" + toSmallCaps("Choose Withdraw Method") + "</b>", { reply_markup: { inline_keyboard: buttons }, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery("wd_cancel", async (ctx) => {
  ctx.answerCallbackQuery({ text: "Cancelled" }).catch(() => { });
  delete userState[ctx.from.id];
  await sendBalancePage(ctx, true, false);
});

async function buildWithdrawMenu() {
  var buttons = [];
  var gateways = await Gateway.find({ isActive: true }).sort({ createdAt: 1 }).lean();
  for (var i = 0; i < gateways.length; i++) buttons.push([{ text: gateways[i].name.toUpperCase(), callback_data: "wd_gw_" + gateways[i].name, style: "primary" }]);
  var autoUpis = (await getConfig("auto_upi_enabled", true)) !== false
    ? await AutoUpi.find({ status: "active" }).sort({ order: 1, createdAt: 1 }).lean()
    : [];
  for (var j = 0; j < autoUpis.length; j++) buttons.push([{ text: "⚡ " + autoUpis[j].name + " (Auto UPI)", callback_data: "wd_auto_" + autoUpis[j].gatewayId, style: "primary" }]);
  var autoBanks = await AutoBank.find({ status: "active" }).lean();
  for (var k = 0; k < autoBanks.length; k++) buttons.push([{ text: "🏦 " + autoBanks[k].name + " (Auto Bank)", callback_data: "wd_bank_" + autoBanks[k].gatewayId, style: "primary" }]);
  var methods = ["upi", "bank", "amazon", "redeem"];
  for (var m = 0; m < methods.length; m++) {
    var s = await WithdrawSettings.findOne({ method: methods[m] }).lean();
    if (s && s.isActive) buttons.push([{ text: methods[m].toUpperCase(), callback_data: "wd_" + methods[m], style: "primary" }]);
  }
  return buttons;
}

bot.callbackQuery(/^(?:refresh_balance_only|wallet_refresh)$/, async (ctx) => {
  try {
    await ctx.answerCallbackQuery({ text: "Refreshed!" }).catch(() => { });
    await sendBalancePage(ctx, true, true);
  } catch (e) { console.error("refresh_balance_only:", e.message); }
});

bot.callbackQuery("back_to_balance", async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  delete userState[ctx.from.id];
  try {
    await sendBalancePage(ctx, true, false);
    var restoreKb = await buildKeyboardFromLayout(ctx.from.id);
    await ctx.reply(" ", { reply_markup: restoreKb }).then(function(m) { return ctx.api.deleteMessage(ctx.chat.id, m.message_id).catch(() => { }); }).catch(() => { });
  } catch (e) { }
});

bot.callbackQuery(/^(?:balance_statement|wallet_statement)$/, async (ctx) => {
  var userId = ctx.from.id;
  await ctx.answerCallbackQuery().catch(() => { });
  var history = await BalanceHistory.find({ userId }).sort({ createdAt: -1 }).limit(30).lean();
  var user = await getUser(userId);
  var bodyText = formatWalletStatement(user) + "\n\n";
  if (history.length === 0) bodyText += "📭 No transactions.";
  else {
    var totalIn = 0, totalOut = 0;
    history.forEach(function(h) {
      var icon = h.amount >= 0 ? "🟢" : "🔴";
      var sign = h.amount >= 0 ? "+" : "";
      bodyText += icon + " " + escapeHtml(h.action) + "\n   " + sign + RUPEE + Number(h.amount || 0).toFixed(2) + " • " + formatDateTime(h.createdAt) + "\n\n";
      if (h.amount >= 0) totalIn += h.amount; else totalOut += Math.abs(h.amount);
    });
    bodyText += "━━━━━━━━━━━━━━━━━━━━\n🟢 Earned: " + RUPEE + totalIn.toFixed(2) + "\n🔴 Spent: " + RUPEE + totalOut.toFixed(2);
  }
  var kb = new InlineKeyboard().row({ text: "Refresh", callback_data: "balance_statement", style: "primary" }).row({ text: "Back", callback_data: "back_to_balance", style: "primary" });
  await ctx.editMessageText("<b>" + toSmallCaps("Balance Statement") + "</b>\n\n<blockquote>" + bodyText + "</blockquote>", { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery("wallet_withdraw", async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  var withdrawEnabled = await getConfig("withdraw_enabled", true);
  if (!withdrawEnabled && !(await isAdmin(ctx.from.id))) {
    return ctx.editMessageText("⚠️ Withdrawals are currently disabled.", { reply_markup: { inline_keyboard: [[{ text: "Back to Wallet", callback_data: "back_to_balance", style: "primary" }]] } }).catch(() => { });
  }
  var buttons = await buildWithdrawMenu();
  if (!buttons.length) {
    buttons.push([{ text: "Back to Wallet", callback_data: "back_to_balance", style: "primary" }]);
    return ctx.editMessageText("<b>Withdraw</b>\n\nNo withdrawal methods are available right now.", { parse_mode: "HTML", reply_markup: { inline_keyboard: buttons } }).catch(() => { });
  }
  buttons.push([{ text: "Back to Wallet", callback_data: "back_to_balance", style: "primary" }]);
  return ctx.editMessageText("<b>Choose a withdrawal method</b>", { parse_mode: "HTML", reply_markup: { inline_keyboard: buttons } }).catch(() => { });
});

bot.callbackQuery("gift_bonus_menu", async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  await sendGiftBonusMenu(ctx, true);
});

bot.callbackQuery("gift_bonus_daily", async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  await sendBonusStyleMenu(ctx, true);
});

bot.callbackQuery("gift_redeem_start", async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  userState[ctx.from.id] = "WAITING_FOR_GIFT_REDEEM";
  var rows = [[{ text: "Cancel", callback_data: "gift_redeem_cancel", style: "danger" }]];
  var text = "🎟️ <b>Redeem Gift Code</b>\n\nSend your gift code:";
  await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: { inline_keyboard: rows } }).catch(() => { });
});

bot.callbackQuery("gift_redeem_cancel", async (ctx) => {
  await ctx.answerCallbackQuery({ text: "Cancelled" }).catch(() => { });
  delete userState[ctx.from.id];
  await sendGiftBonusMenu(ctx, true);
});

bot.callbackQuery("bonus_style_menu", async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  await sendBonusStyleMenu(ctx, true);
});

Object.keys(BONUS_STYLES).forEach(function(styleKey) {
  bot.callbackQuery("bonus_style_" + styleKey, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => { });
    await claimBonusWithStyle(ctx, styleKey);
  });
});

bot.callbackQuery("noop", async (ctx) => {
  await ctx.answerCallbackQuery({ text: "OK" }).catch(() => { });
});

bot.callbackQuery("live_fund", async (ctx) => {
  await ctx.answerCallbackQuery({ text: "Loading..." }).catch(() => { });
  var users = await User.find({}).lean();
  var totalBalance = 0;
  users.forEach(function(u) { totalBalance += u.balance; });
  var liveFund = await LiveFund.findOne({ key: "main_fund" }).lean();
  var bodyText = "Users: " + users.length + "\nTotal: " + RUPEE + totalBalance.toFixed(2);
  if (liveFund && liveFund.isActive) {
    var running = (liveFund.totalFund || 0) - (liveFund.usedFund || 0);
    bodyText += "\n\nLive Fund:\n💰 Set Fund: " + RUPEE + (liveFund.totalFund || 0).toFixed(2) + "\n📉 Running: " + RUPEE + running.toFixed(2) + "\n📊 Used: " + RUPEE + (liveFund.usedFund || 0).toFixed(2);
  }
  var kb = new InlineKeyboard().row({ text: "Refresh", callback_data: "live_fund", style: "primary" }).row({ text: "Back", callback_data: "back_to_balance", style: "primary" });
  await ctx.editMessageText("<b>" + toSmallCaps("Live Fund Report") + "</b>\n\n<blockquote>" + bodyText + "</blockquote>", { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery("user_deposit", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await getAddFundEnabled())) {
    var msg = await getConfig("deposit_message", "Deposit is currently unavailable. Please contact support.");
    return ctx.editMessageText("⚠️ <b>Deposit</b>\n\n" + msg, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "back_to_balance", style: "primary" }]] } }).catch(() => { });
  }
  var min = Number(await getConfig("auto_upi_min", 5)) || 5;
  var max = Number(await getConfig("auto_upi_max", 200)) || 200;
  var upi = String(await getConfig("auto_upi_id", "") || "").trim();
  if (!upi) return ctx.editMessageText("⚠️ Deposit is not configured yet. Please contact support.", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "back_to_balance" }]] } }).catch(() => { });
  userState[ctx.from.id] = "DEPOSIT_AMOUNT";
  return ctx.editMessageText("<b>💳 Deposit</b>\n\nSend the amount you paid (" + RUPEE + min + "–" + RUPEE + max + ").\n\nPay to: <code>" + escapeHtml(upi) + "</code>\nThen send your UTR and payment screenshot.", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "back_to_balance", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery(/^wd_gw_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  var userId = ctx.from.id;
  var gwName = ctx.callbackQuery.data.replace("wd_gw_", "");
  var gateway = await Gateway.findOne({ name: gwName, isActive: true });
  if (!gateway) return ctx.answerCallbackQuery({ text: "Gateway not available", show_alert: true }).catch(() => { });
  var user = await getUser(userId);
  var wallet = user.walletNumber || "";
  if (!wallet) {
    userState[userId] = "GW_NUMBER_" + gwName;
    var kb = new Keyboard().text("Cancel").resized().oneTime();
    return ctx.reply("📝 Send Your Wallet Number (10-12 digits):", { reply_markup: kb }).catch(() => { });
  }
  userState[userId] = "GW_AMOUNT_" + gwName;
  var kb2 = new Keyboard().text("Cancel").resized().oneTime();
  await ctx.reply("Enter Withdraw Amount", { reply_markup: kb2 }).catch(() => { });
});

bot.callbackQuery(/^gw_conf_yes_/, async (ctx) => {
  try {
    var userId = ctx.from.id;
    var data = ctx.callbackQuery.data.replace("gw_conf_yes_", "");
    var parts = data.split("_");
    var amount = parseFloat(parts.pop());
    var gwName = parts.join("_");
    await ctx.answerCallbackQuery({ text: "Processing..." }).catch(() => { });
    delete userState[userId];
    var user = await getUser(userId);
    var gateway = await Gateway.findOne({ name: gwName, isActive: true });
    if (!gateway) return ctx.editMessageText("❌ Gateway not found.", { parse_mode: "HTML" }).catch(() => { });
    var minW = gateway.minAmount || 0;
    var maxW = gateway.maxAmount || 0;
    if (minW > 0 && amount < minW) return ctx.editMessageText("❌ Minimum: " + RUPEE + minW, { parse_mode: "HTML" }).catch(() => { });
    if (maxW > 0 && amount > maxW) return ctx.editMessageText("❌ Maximum: " + RUPEE + maxW, { parse_mode: "HTML" }).catch(() => { });
    if (user.balance < amount) return ctx.editMessageText("❌ Insufficient balance!", { parse_mode: "HTML" }).catch(() => { });
    var wallet = user.walletNumber || "";
    if (!wallet) return ctx.editMessageText("❌ Number not saved!", { parse_mode: "HTML" }).catch(() => { });
    var gatewayPolicy = await checkWithdrawalPolicy(userId, "gateway:" + gateway.name, gwName, gateway.name);
    if (!gatewayPolicy.allowed) return ctx.editMessageText(escapeHtml(gatewayPolicy.message), { parse_mode: "HTML" }).catch(() => { });
    var taxAmount = calculateFixedTax(amount, gateway.taxSlabs || []);
    var payoutAmount = amount - taxAmount;
    var oldBalance = user.balance;
    user.balance -= amount;
    user.withdrawnTotal = (user.withdrawnTotal || 0) + amount;
    await user.save();
    await logBalanceHistory(userId, "Withdrawn via " + gwName + " (Bot)", -amount);
    if (taxAmount > 0) {
      var ownerId = await getConfig("owner_id", MAIN_OWNER_ID);
      await User.findOneAndUpdate({ userId: ownerId }, { $inc: { balance: taxAmount } });
      await logBalanceHistory(ownerId, "Withdrawal Tax (" + gwName + ")", taxAmount);
    }
    var approvedCount = await Withdrawal.countDocuments({ userId: userId, status: "Approved" });
    var userWithdrawalCount = approvedCount + 1;
    var withdrawalId = Math.floor(100000 + Math.random() * 900000).toString();
    var payoutChannel = await getMethodPayoutChannel(gwName, gateway);
    var channelList = payoutChannel && payoutChannel !== "Not Set" ? [payoutChannel] : [];
    var msgId = ctx.callbackQuery.message.message_id;
    var chatId = ctx.chat.id;
    await ctx.editMessageText("⏳ Processing " + buildProcessingDots(0), { parse_mode: "HTML" }).catch(() => { });
    var animFrame = 1;
    var animInterval = setInterval(async function() {
      try { await ctx.api.editMessageText(chatId, msgId, "⏳ Processing " + buildProcessingDots(animFrame), { parse_mode: "HTML" }).catch(() => { }); } catch (e) { }
      animFrame++;
    }, 400);
    var result = await processGatewayPayout({ bot: bot, userId: userId, amount: amount, payoutAmount: payoutAmount, gatewayInfo: gateway, wallet: wallet, channelList: channelList, showRemainingBalance: true });
    clearInterval(animInterval);
    if (result.status === "success") {
      var txnNumber = result.txnNumber || generateTxnNumber();
      var processTime = new Date();
      await Withdrawal.create({ withdrawalId: withdrawalId, userId: userId, userWithdrawalCount: userWithdrawalCount, amount: amount, method: gwName, details: wallet, status: "Approved", isGateway: true, gatewayName: gateway.name, gatewayResponse: result.rawResponse || "", txnNumber: txnNumber, taxAmount: taxAmount, netAmount: payoutAmount, oldBalance: oldBalance, newBalance: user.balance, approvedBy: "Auto Gateway", approvedAt: processTime });
      await LiveFund.findOneAndUpdate({ key: "main_fund" }, { $inc: { usedFund: amount } }, { upsert: true });
      var serverUrl = process.env.RENDER_EXTERNAL_URL || ("http://localhost:" + PORT);
      if (serverUrl.indexOf("http") !== 0) serverUrl = "https://" + serverUrl;
      var receiptUrl = serverUrl + "/receipt/" + withdrawalId;
      var maskedWallet = halfMaskWallet(wallet);
      var successMsg = buildSuccessMessage(payoutAmount, maskedWallet, txnNumber, processTime, gateway.name);
      await ctx.api.editMessageText(chatId, msgId, successMsg, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "✅ Check Status", url: receiptUrl, style: "success" }]] } }).catch(() => { });
      await restoreMainKeyboard(ctx, userId);
    } else {
      user.balance += amount;
      user.withdrawnTotal = Math.max(0, (user.withdrawnTotal || 0) - amount);
      await user.save();
      await logBalanceHistory(userId, "Withdrawal Failed (Refunded)", amount);
      await ctx.api.editMessageText(chatId, msgId, "❌ <b>Withdrawal Failed</b>\n\nAmount: " + RUPEE + amount.toFixed(2) + "\nGateway: " + gateway.name + "\nReason: " + (result.message || "Gateway error") + "\n\n💵 Refunded: " + RUPEE + user.balance.toFixed(2), { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Menu", callback_data: "back_to_balance", style: "primary" }]] } }).catch(() => { });
    }
  } catch (e) { console.error("gw_conf_yes_ error:", e.message); }
});

bot.callbackQuery("gw_conf_no", async (ctx) => {
  ctx.answerCallbackQuery({ text: "Cancelled" }).catch(() => { });
  delete userState[ctx.from.id];
  await sendBalancePage(ctx, true, false);
});

bot.callbackQuery(/^wd_auto_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  var userId = ctx.from.id;
  var gwId = ctx.callbackQuery.data.replace("wd_auto_", "");
  if ((await getConfig("auto_upi_enabled", true)) === false) return ctx.answerCallbackQuery({ text: "Auto UPI is disabled", show_alert: true }).catch(() => { });
  var gw = await AutoUpi.findOne({ gatewayId: gwId, status: "active" });
  if (!gw) return ctx.answerCallbackQuery({ text: "Not available", show_alert: true }).catch(() => { });
  var user = await getUser(userId);
  if (!user.upiId || user.upiId === "Not Set") {
    return ctx.editMessageText("❌ <b>UPI Not Linked</b>\n\nPlease link UPI from Payout Method first.", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Payout Method", callback_data: "btn_payout_back", style: "primary" }, { text: "Back", callback_data: "back_to_withdraw", style: "primary" }]] } }).catch(() => { });
  }
  userState[userId] = "MANUAL_AMOUNT_auto_upi_" + gwId;
  var kb = new Keyboard().text("Cancel").resized().oneTime();
  await ctx.reply("Enter Withdraw Amount", { reply_markup: kb }).catch(() => { });
});

bot.callbackQuery("auto_upi_cancel", async (ctx) => {
  ctx.answerCallbackQuery({ text: "Cancelled" }).catch(() => { });
  delete userState[ctx.from.id];
  await sendBalancePage(ctx, true, false);
});

bot.callbackQuery(/^auto_upi_confirm_/, async (ctx) => {
  try {
    var data = ctx.callbackQuery.data.replace("auto_upi_confirm_", "");
    var parts = data.split("_");
    var amount = parseFloat(parts.pop());
    var gwId = parts.join("_");
    await ctx.answerCallbackQuery({ text: "Processing..." }).catch(() => { });
    var userId = ctx.from.id;
    delete userState[userId];
    var user = await getUser(userId);
    if ((await getConfig("auto_upi_enabled", true)) === false) return ctx.editMessageText("❌ Auto UPI is disabled", { parse_mode: "HTML" }).catch(() => { });
    var gw = await AutoUpi.findOne({ gatewayId: gwId, status: "active" });
    if (!gw) return ctx.editMessageText("❌ Gateway not available", { parse_mode: "HTML" }).catch(() => { });
    if (user.balance < amount) return ctx.editMessageText("❌ Insufficient balance", { parse_mode: "HTML" }).catch(() => { });
    var upiId = user.upiId;
    if (!upiId || upiId === "Not Set") return ctx.editMessageText("❌ UPI not linked", { parse_mode: "HTML" }).catch(() => { });
    var autoUpiPolicy = await checkWithdrawalPolicy(userId, "auto_upi:" + gwId, "AUTO_UPI_" + gw.name, "Auto UPI (" + gw.name + ")");
    if (!autoUpiPolicy.allowed) return ctx.editMessageText(escapeHtml(autoUpiPolicy.message), { parse_mode: "HTML" }).catch(() => { });
    var taxAmount = calculateFixedTax(amount, gw.taxSlabs || []);
    var payoutAmount = amount - taxAmount;
    var oldBalance = user.balance;
    user.balance -= amount;
    user.withdrawnTotal = (user.withdrawnTotal || 0) + amount;
    await user.save();
    await logBalanceHistory(userId, "Withdrawn via " + gw.name + " (Auto UPI)", -amount);
    if (taxAmount > 0) {
      var ownerId = await getConfig("owner_id", MAIN_OWNER_ID);
      await User.findOneAndUpdate({ userId: ownerId }, { $inc: { balance: taxAmount } });
      await logBalanceHistory(ownerId, "Auto UPI Tax (" + gw.name + ")", taxAmount);
    }
    var msgId = ctx.callbackQuery.message.message_id;
    var chatId = ctx.chat.id;
    var animFrame = 0;
    var animInterval = setInterval(async function() {
      try { await ctx.api.editMessageText(chatId, msgId, "⏳ Processing " + buildProcessingDots(animFrame), { parse_mode: "HTML" }).catch(() => { }); } catch (e) { }
      animFrame++;
    }, 400);
    var result;
    try { result = await processAutoUpiPayout({ bot: bot, userId: userId, amount: amount, payoutAmount: payoutAmount, gateway: gw, upiId: upiId }); } finally { clearInterval(animInterval); }
    var maskedUPI = halfMaskUPI(upiId);
    if (result.status === "success") {
      var txnNumber = result.txnNumber || generateTxnNumber();
      var processTime = new Date();
      var withdrawalId = Math.floor(100000 + Math.random() * 900000).toString();
      await Withdrawal.create({ withdrawalId: withdrawalId, userId: userId, amount: amount, method: "AUTO_UPI_" + gw.name, details: upiId, status: "Approved", isGateway: true, gatewayName: gw.name, gatewayResponse: result.rawResponse || "", txnNumber: txnNumber, taxAmount: taxAmount, netAmount: payoutAmount, oldBalance: oldBalance, newBalance: user.balance, approvedBy: "Auto UPI", approvedAt: processTime });
      await LiveFund.findOneAndUpdate({ key: "main_fund" }, { $inc: { usedFund: amount } }, { upsert: true });
      var serverUrl = process.env.RENDER_EXTERNAL_URL || ("http://localhost:" + PORT);
      if (serverUrl.indexOf("http") !== 0) serverUrl = "https://" + serverUrl;
      var receiptUrl = serverUrl + "/receipt/" + withdrawalId;
      var successMsg = buildSuccessMessage(payoutAmount, maskedUPI, txnNumber, processTime, gw.name);
      await ctx.api.editMessageText(chatId, msgId, successMsg, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "✅ Check Status", url: receiptUrl, style: "success" }]] } }).catch(() => { });
      await restoreMainKeyboard(ctx, userId);
    } else {
      user.balance += amount;
      user.withdrawnTotal = Math.max(0, (user.withdrawnTotal || 0) - amount);
      await user.save();
      await logBalanceHistory(userId, "Auto UPI Failed (Refunded)", amount);
      await ctx.api.editMessageText(chatId, msgId, "❌ <b>Withdrawal Failed</b>\n\nAmount: " + RUPEE + amount.toFixed(2) + "\nGateway: " + gw.name + "\nReason: " + (result.message || "Gateway error") + "\n\n💵 Refunded: " + RUPEE + user.balance.toFixed(2), { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Menu", callback_data: "back_to_balance", style: "primary" }]] } }).catch(() => { });
    }
  } catch (e) { console.error("auto_upi_confirm error:", e.message); }
});

bot.callbackQuery(/^wd_bank_/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  var userId = ctx.from.id;
  var gwId = ctx.callbackQuery.data.replace("wd_bank_", "");
  var bank = await AutoBank.findOne({ gatewayId: gwId, status: "active" });
  if (!bank) return ctx.answerCallbackQuery({ text: "Not available", show_alert: true }).catch(() => { });
  var user = await getUser(userId);
  if (!user.bankAccNo || user.bankAccNo === "Not Set" || !user.bankIfsc || user.bankIfsc === "Not Set") {
    return ctx.editMessageText("❌ <b>Bank Not Linked</b>\n\nPlease link Bank from Payout Method first.", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Payout Method", callback_data: "btn_payout_back", style: "primary" }, { text: "Back", callback_data: "back_to_withdraw", style: "primary" }]] } }).catch(() => { });
  }
  userState[userId] = "MANUAL_AMOUNT_auto_bank_" + gwId;
  var kb = new Keyboard().text("Cancel").resized().oneTime();
  await ctx.reply("Enter Withdraw Amount", { reply_markup: kb }).catch(() => { });
});

bot.callbackQuery("auto_bank_cancel", async (ctx) => {
  ctx.answerCallbackQuery({ text: "Cancelled" }).catch(() => { });
  delete userState[ctx.from.id];
  await sendBalancePage(ctx, true, false);
});

bot.callbackQuery(/^auto_bank_confirm_/, async (ctx) => {
  try {
    var data = ctx.callbackQuery.data.replace("auto_bank_confirm_", "");
    var parts = data.split("_");
    var amount = parseFloat(parts.pop());
    var gwId = parts.join("_");
    await ctx.answerCallbackQuery({ text: "Processing..." }).catch(() => { });
    var userId = ctx.from.id;
    delete userState[userId];
    var user = await getUser(userId);
    var gw = await AutoBank.findOne({ gatewayId: gwId, status: "active" });
    if (!gw) return ctx.editMessageText("❌ Gateway not available", { parse_mode: "HTML" }).catch(() => { });
    if (user.balance < amount) return ctx.editMessageText("❌ Insufficient balance", { parse_mode: "HTML" }).catch(() => { });
    if (!user.bankAccNo || user.bankAccNo === "Not Set" || !user.bankIfsc || user.bankIfsc === "Not Set") return ctx.editMessageText("❌ Bank not linked", { parse_mode: "HTML" }).catch(() => { });
    var autoBankPolicy = await checkWithdrawalPolicy(userId, "auto_bank:" + gwId, "AUTO_BANK_" + gw.name, "Auto Bank (" + gw.name + ")");
    if (!autoBankPolicy.allowed) return ctx.editMessageText(escapeHtml(autoBankPolicy.message), { parse_mode: "HTML" }).catch(() => { });
    var taxAmount = calculateFixedTax(amount, gw.taxSlabs || []);
    var payoutAmount = amount - taxAmount;
    var oldBalance = user.balance;
    user.balance -= amount;
    user.withdrawnTotal = (user.withdrawnTotal || 0) + amount;
    await user.save();
    await logBalanceHistory(userId, "Withdrawn via " + gw.name + " (Auto Bank)", -amount);
    if (taxAmount > 0) {
      var ownerId = await getConfig("owner_id", MAIN_OWNER_ID);
      await User.findOneAndUpdate({ userId: ownerId }, { $inc: { balance: taxAmount } });
      await logBalanceHistory(ownerId, "Auto Bank Tax (" + gw.name + ")", taxAmount);
    }
    var msgId = ctx.callbackQuery.message.message_id;
    var chatId = ctx.chat.id;
    var animFrame = 0;
    var animInterval = setInterval(async function() {
      try { await ctx.api.editMessageText(chatId, msgId, "⏳ Processing " + buildProcessingDots(animFrame), { parse_mode: "HTML" }).catch(() => { }); } catch (e) { }
      animFrame++;
    }, 400);
    var result;
    try { result = await processAutoBankPayout({ bot: bot, userId: userId, amount: amount, payoutAmount: payoutAmount, gateway: gw, bankAccNo: user.bankAccNo, bankIfsc: user.bankIfsc }); } finally { clearInterval(animInterval); }
    var maskedBank = halfMaskBank(user.bankAccNo);
    if (result.status === "success") {
      var txnNumber = result.txnNumber || generateTxnNumber();
      var processTime = new Date();
      var withdrawalId = Math.floor(100000 + Math.random() * 900000).toString();
      await Withdrawal.create({ withdrawalId: withdrawalId, userId: userId, amount: amount, method: "AUTO_BANK_" + gw.name, details: user.bankAccNo + ", " + user.bankIfsc, status: "Approved", isGateway: true, gatewayName: gw.name, gatewayResponse: result.rawResponse || "", txnNumber: txnNumber, taxAmount: taxAmount, netAmount: payoutAmount, oldBalance: oldBalance, newBalance: user.balance, approvedBy: "Auto Bank", approvedAt: processTime });
      await LiveFund.findOneAndUpdate({ key: "main_fund" }, { $inc: { usedFund: amount } }, { upsert: true });
      var serverUrl = process.env.RENDER_EXTERNAL_URL || ("http://localhost:" + PORT);
      if (serverUrl.indexOf("http") !== 0) serverUrl = "https://" + serverUrl;
      var receiptUrl = serverUrl + "/receipt/" + withdrawalId;
      var successMsg = buildSuccessMessage(payoutAmount, maskedBank, txnNumber, processTime, gw.name);
      await ctx.api.editMessageText(chatId, msgId, successMsg, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "✅ Check Status", url: receiptUrl, style: "success" }]] } }).catch(() => { });
      await restoreMainKeyboard(ctx, userId);
    } else {
      user.balance += amount;
      user.withdrawnTotal = Math.max(0, (user.withdrawnTotal || 0) - amount);
      await user.save();
      await logBalanceHistory(userId, "Auto Bank Failed (Refunded)", amount);
      await ctx.api.editMessageText(chatId, msgId, "❌ <b>Withdrawal Failed</b>\n\nAmount: " + RUPEE + amount.toFixed(2) + "\nGateway: " + gw.name + "\nReason: " + (result.message || "Gateway error") + "\n\n💵 Refunded: " + RUPEE + user.balance.toFixed(2), { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Menu", callback_data: "back_to_balance", style: "primary" }]] } }).catch(() => { });
    }
  } catch (e) { console.error("auto_bank_confirm error:", e.message); }
});

bot.callbackQuery(/^wd_(upi|bank|amazon|redeem)$/, async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  var userId = ctx.from.id;
  var method = ctx.callbackQuery.data.replace("wd_", "");
  var user = await getUser(userId);
  var details = "";
  if (method === "upi") details = user.upiId;
  else if (method === "bank") details = (user.bankAccNo && user.bankAccNo !== "Not Set") ? (user.bankAccNo + ", " + user.bankIfsc) : "";
  else if (method === "amazon") details = user.amazonEmail;
  else if (method === "redeem") details = user.redeemCodeAddr;
  if (!details || details === "Not Set" || details.indexOf("Not Set") >= 0) {
    var stateKey = "";
    if (method === "upi") stateKey = "WD_ADD_UPI";
    else if (method === "bank") stateKey = "WD_ADD_BANK_ACCNO";
    else if (method === "amazon") stateKey = "WD_ADD_AMAZON";
    else if (method === "redeem") stateKey = "WD_ADD_REDEEM";
    userState[userId] = stateKey;
    var kb = new Keyboard().text("Cancel").resized().oneTime();
    return ctx.reply(method.toUpperCase() + " not linked!\n\nSend your " + method.toUpperCase() + " details:", { reply_markup: kb }).catch(() => { });
  }
  userState[userId] = "MANUAL_AMOUNT_" + method;
  var kb2 = new Keyboard().text("Cancel").resized().oneTime();
  await ctx.reply("Enter Withdraw Amount", { reply_markup: kb2 }).catch(() => { });
});

bot.callbackQuery(/^man_conf_yes_/, async (ctx) => {
  try {
    var data = ctx.callbackQuery.data.replace("man_conf_yes_", "");
    var parts = data.split("_");
    var amount = parseFloat(parts.pop());
    var method = parts.join("_").toLowerCase();
    await ctx.answerCallbackQuery({ text: "Processing..." }).catch(() => { });
    var userId = ctx.from.id;
    delete userState[userId];
    var user = await getUser(userId);
    var details = "";
    if (method === "upi") details = user.upiId;
    else if (method === "bank") details = (user.bankAccNo && user.bankAccNo !== "Not Set") ? (user.bankAccNo + ", " + user.bankIfsc) : "";
    else if (method === "amazon") details = user.amazonEmail;
    else if (method === "redeem") details = user.redeemCodeAddr;
    if (!details || details === "Not Set" || details.indexOf("Not Set") >= 0) return ctx.editMessageText("❌ Method not linked!", { parse_mode: "HTML" }).catch(() => { });
    var ws = await WithdrawSettings.findOne({ method: method }).lean();
    var manualPolicy = await checkWithdrawalPolicy(userId, method, method.toUpperCase(), method.toUpperCase());
    if (!manualPolicy.allowed) return ctx.editMessageText(escapeHtml(manualPolicy.message), { parse_mode: "HTML" }).catch(() => { });
    var minW = ws ? ws.minAmount : 0;
    var maxW = ws ? ws.maxAmount : 0;
    if (minW > 0 && amount < minW) return ctx.editMessageText("❌ Minimum: " + RUPEE + minW, { parse_mode: "HTML" }).catch(() => { });
    if (maxW > 0 && amount > maxW) return ctx.editMessageText("❌ Maximum: " + RUPEE + maxW, { parse_mode: "HTML" }).catch(() => { });
    if (user.balance < amount) return ctx.editMessageText("❌ Insufficient balance!", { parse_mode: "HTML" }).catch(() => { });
    var taxAmount = calculateFixedTax(amount, ws ? ws.taxSlabs : []);
    var netAmount = amount - taxAmount;
    var oldBalance = user.balance;
    user.balance -= amount;
    user.withdrawnTotal = (user.withdrawnTotal || 0) + amount;
    await user.save();
    await logBalanceHistory(userId, "Withdrawn via " + method.toUpperCase() + " (Bot)", -amount);
    if (taxAmount > 0) {
      var ownerId = await getConfig("owner_id", MAIN_OWNER_ID);
      await User.findOneAndUpdate({ userId: ownerId }, { $inc: { balance: taxAmount } });
      await logBalanceHistory(ownerId, "Withdrawal Tax (" + method + ")", taxAmount);
    }
    var approvedCount = await Withdrawal.countDocuments({ userId: userId, status: "Approved" });
    var userWithdrawalCount = approvedCount + 1;
    var withdrawalId = Math.floor(100000 + Math.random() * 900000).toString();
    var methodLabel = method.toUpperCase();
    var txnNumber = generateTxnNumber();
    var paymentRef = generatePaymentRef();
    await Withdrawal.create({ withdrawalId: withdrawalId, userId: userId, userWithdrawalCount: userWithdrawalCount, amount: amount, method: methodLabel, details: details, status: "Pending", isGateway: false, txnNumber: txnNumber, paymentRef: paymentRef, taxAmount: taxAmount, netAmount: netAmount, oldBalance: oldBalance, newBalance: user.balance });
    await ctx.editMessageText(buildManualPendingMessage(amount, methodLabel, halfMaskDetails(methodLabel, details), userWithdrawalCount, taxAmount, netAmount, user.balance), { parse_mode: "HTML" }).catch(() => { });
    var payoutChannel = await getMethodPayoutChannel(method, ws);
    if (payoutChannel && payoutChannel !== "Not Set") {
      try {
        var payoutRequest = await Withdrawal.findOne({ withdrawalId: withdrawalId });
        await sendPayoutChannelRequest(payoutChannel, payoutRequest);
      } catch (e) {
        console.error("Payout channel error:", e.message);
        await notifyPayoutChannelFailure(withdrawalId, payoutChannel, e);
      }
    }
    await restoreMainKeyboard(ctx, userId);
  } catch (e) { console.error("man_conf_yes error:", e.message); }
});

bot.callbackQuery("man_conf_no", async (ctx) => {
  ctx.answerCallbackQuery({ text: "Cancelled" }).catch(() => { });
  delete userState[ctx.from.id];
  await sendBalancePage(ctx, true, false);
});

bot.callbackQuery("qp_cancel", async (ctx) => {
  var userId = ctx.from.id;
  delete userState[userId];
  if (global.quickPayCache) delete global.quickPayCache[userId];
  await ctx.answerCallbackQuery({ text: "Cancelled!" }).catch(() => { });
  await ctx.editMessageText("Cancelled", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "back_to_balance", style: "primary" }]] } }).catch(() => { });
  await restoreMainKeyboard(ctx, userId);
});

bot.callbackQuery("qp_retry", async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  var userId = ctx.from.id;
  userState[userId] = "QP_WAIT_INPUT";
  var title = "💡" + toSmallCaps("Quick Pay To a Simple User Payment Send");
  var openingUsername = ctx.from.username ? "@" + ctx.from.username : "No Username";
  var adminId = await getConfig("owner_id", MAIN_OWNER_ID);
  var bodyText = toSmallCaps("You Can Also Use The Format Below:") + "\n\n<code>" + userId + " 5</code>     <code>" + openingUsername + " 5</code>\n<code>" + adminId + " 10</code>     <code>@username 10</code>";
  await ctx.editMessageText(title + "\n\n<blockquote>" + bodyText + "</blockquote>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "qp_cancel", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("qp_confirm_multi", async (ctx) => {
  try {
    var userId = ctx.from.id;
    var cacheObj = global.quickPayCache && global.quickPayCache[userId];
    if (!cacheObj || !cacheObj.payments || cacheObj.payments.length === 0) return ctx.answerCallbackQuery({ text: "Expired!", show_alert: true }).catch(() => { });
    var payments = cacheObj.payments;
    var totalAmount = payments.reduce(function(sum, p) { return sum + p.amount; }, 0);
    delete userState[userId];
    delete global.quickPayCache[userId];
    var sender = await getUser(userId);
    var isPrivileged = (await isAdmin(userId)) || (await isOwner(userId)) || (await isWhitelisted(userId));
    var unlimited = await getConfig("quick_pay_unlimited", true);
    var negativeAllowed = await getConfig("quick_pay_negative_balance", false);
    var skipBalance = isPrivileged && unlimited;
    if (!skipBalance && !negativeAllowed && sender.balance < totalAmount) return ctx.answerCallbackQuery({ text: "Insufficient!", show_alert: true }).catch(() => { });
    await ctx.answerCallbackQuery({ text: "Processing..." }).catch(() => { });
    var taxPercent = await getConfig("quick_pay_tax_percent", 0);
    var taxAmount = 0;
    if (taxPercent > 0) taxAmount = (totalAmount * taxPercent) / 100;
    var senderBefore = sender.balance;
    if (skipBalance) await logBalanceHistory(sender.userId, "Admin Quick Pay (" + payments.length + " payments) - Unlimited", 0);
    else { sender.balance -= totalAmount; await sender.save(); await logBalanceHistory(sender.userId, "Quick Pay (" + payments.length + " payments)", -totalAmount); }
    if (taxAmount > 0) {
      var ownerId = await getConfig("owner_id", MAIN_OWNER_ID);
      await User.findOneAndUpdate({ userId: ownerId }, { $inc: { balance: taxAmount } });
      await logBalanceHistory(ownerId, "Quick Pay Tax from " + userId, taxAmount);
    }
    var resultList = [];
    for (var i = 0; i < payments.length; i++) {
      var p = payments[i];
      var receiver = await User.findOne({ userId: p.receiver.userId });
      if (!receiver) continue;
      var addAmount = taxPercent > 0 ? (p.amount - (p.amount * taxPercent / 100)) : p.amount;
      var before = receiver.balance;
      receiver.balance += addAmount;
      await receiver.save();
      await logBalanceHistory(receiver.userId, "Quick Pay from " + (isPrivileged ? "Admin" : sender.userId), addAmount);
      resultList.push({ userId: receiver.userId, firstName: receiver.firstName || "User", amount: addAmount, before: before, after: receiver.balance });
      try {
        var senderName = sender.firstName || "User";
        var safeName = escapeHtml(senderName);
        var senderLink = '<a href="tg://user?id=' + sender.userId + '">' + safeName + "</a>";
        await ctx.api.sendMessage(receiver.userId, "💸 " + toSmallCaps("You Received") + " " + RUPEE + addAmount.toFixed(2) + " " + toSmallCaps("From") + " " + senderLink, { parse_mode: "HTML", link_preview_options: { is_disabled: true } }).catch(() => { });
      } catch (e) { }
    }
    var bodyText = "";
    resultList.forEach(function(r, i) { bodyText += (i + 1) + ". " + r.firstName + " (" + r.userId + ")\nAmount: " + RUPEE + r.amount.toFixed(2) + "\nBalance: " + RUPEE + r.after.toFixed(2) + "\n\n"; });
    bodyText += "Total Users: " + resultList.length + "\nTotal Sent: " + RUPEE + totalAmount.toFixed(2) + "\n";
    if (skipBalance) bodyText += "Mode: 👑 Admin/Owner (Unlimited)";
    else bodyText += "Your Balance: " + RUPEE + senderBefore.toFixed(2) + " → " + RUPEE + sender.balance.toFixed(2);
    await ctx.editMessageText("<b>" + toSmallCaps("Payment Successful") + "</b>\n\n<blockquote>" + bodyText + "</blockquote>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } }).catch(() => { });
    await restoreMainKeyboard(ctx, userId);
  } catch (e) { console.error("qp_confirm_multi error:", e.message); }
});

bot.callbackQuery("adm_quick_pay", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderQuickPaySettings(ctx);
});

async function renderQuickPaySettings(ctx) {
  var enabled = await getConfig("quick_pay_enabled", true);
  var unlimited = await getConfig("quick_pay_unlimited", true);
  var negative = await getConfig("quick_pay_negative_balance", false);
  var taxPercent = await getConfig("quick_pay_tax_percent", 0);
  var whitelist = await getConfig("quick_pay_whitelist", []);
  var wlCount = Array.isArray(whitelist) ? whitelist.length : 0;
  var text = "⚡ <b>Quick Pay Settings</b>\n\n📊 Global: " + (enabled ? "🟢 ON" : "🔴 OFF") + "\n♾️ Unlimited: " + (unlimited ? "🟢 ON" : "🔴 OFF") + "\n📉 Negative Balance: " + (negative ? "🟢 ON" : "🔴 OFF") + "\n📊 Tax: " + taxPercent + "%\n👥 Whitelist: " + wlCount + " users\n\n👇 Choose:";
  var kb = new InlineKeyboard()
    .row({ text: "📊 Global: " + (enabled ? "ON" : "OFF"), callback_data: "qp_toggle_global", style: "primary" })
    .row({ text: "♾️ Unlimited: " + (unlimited ? "ON" : "OFF"), callback_data: "qp_toggle_unlimited", style: "primary" })
    .row({ text: "📉 Negative: " + (negative ? "ON" : "OFF"), callback_data: "qp_toggle_negative", style: "primary" })
    .row({ text: "👥 Whitelist Users", callback_data: "qp_whitelist", style: "primary" })
    .row({ text: "📊 Set Tax %", callback_data: "qp_set_tax", style: "primary" })
    .row({ text: "Back", callback_data: "admin", style: "primary" });
  await ctx.editMessageText(text, { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

bot.callbackQuery("qp_toggle_global", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var cur = await getConfig("quick_pay_enabled", true);
  await setConfig("quick_pay_enabled", !cur);
  await logAdminAction(ctx.from.id, ctx.from.first_name || "Admin", "Quick Pay Global Toggle", !cur ? "ON" : "OFF", 0, null);
  await ctx.answerCallbackQuery({ text: !cur ? "🟢 ON" : "🔴 OFF" }).catch(() => { });
});

bot.callbackQuery("qp_toggle_unlimited", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var cur = await getConfig("quick_pay_unlimited", true);
  await setConfig("quick_pay_unlimited", !cur);
  await ctx.answerCallbackQuery({ text: !cur ? "🟢 ON" : "🔴 OFF" }).catch(() => { });
});

bot.callbackQuery("qp_toggle_negative", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var cur = await getConfig("quick_pay_negative_balance", false);
  await setConfig("quick_pay_negative_balance", !cur);
  await ctx.answerCallbackQuery({ text: !cur ? "🟢 ON" : "🔴 OFF" }).catch(() => { });
});

bot.callbackQuery("qp_whitelist", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  await renderQuickPayWhitelist(ctx);
});

async function renderQuickPayWhitelist(ctx) {
  var whitelist = await getConfig("quick_pay_whitelist", []);
  if (!Array.isArray(whitelist)) whitelist = [];
  var bodyText = "Total: " + whitelist.length + "\n\n";
  if (whitelist.length === 0) bodyText += "No whitelisted users.";
  else {
    for (var i = 0; i < whitelist.length; i++) {
      var uid = whitelist[i];
      var u = await User.findOne({ userId: uid }).lean();
      bodyText += (i + 1) + ". " + (u ? (u.firstName || "User") : "User") + " (" + uid + ")\n";
    }
  }
  var kb = new InlineKeyboard()
    .row({ text: "➕ Add User ID", callback_data: "qp_whitelist_add", style: "success" })
    .row({ text: "➖ Remove User ID", callback_data: "qp_whitelist_remove", style: "danger" })
    .row({ text: "Back", callback_data: "adm_quick_pay", style: "primary" });
  await ctx.editMessageText("👥 <b>Whitelist Users</b>\n\n<blockquote>" + bodyText + "</blockquote>", { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
}

bot.callbackQuery("qp_whitelist_add", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "QP_WHITELIST_ADD";
  await ctx.editMessageText("➕ <b>Add to Whitelist</b>\n\n📝 Send User ID:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "qp_whitelist", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("qp_whitelist_remove", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "QP_WHITELIST_REMOVE";
  await ctx.editMessageText("➖ <b>Remove from Whitelist</b>\n\n📝 Send User ID:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "qp_whitelist", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery("qp_set_tax", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  userState[ctx.from.id] = "QP_SET_TAX";
  var cur = await getConfig("quick_pay_tax_percent", 0);
  await ctx.editMessageText("📊 <b>Set Quick Pay Tax</b>\n\nCurrent: " + cur + "%\n\n📝 Send new tax % (0-50):", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_quick_pay", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^wd_app_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var wdId = ctx.callbackQuery.data.replace("wd_app_", "");
  var pending = await Withdrawal.findOne({ withdrawalId: wdId }).lean();
  if (!pending || pending.status !== "Pending") return ctx.answerCallbackQuery({ text: "Already processed", show_alert: true }).catch(() => { });
  var processTime = new Date();
  var adminTag = ctx.from.username ? "@" + ctx.from.username : (ctx.from.first_name || "Admin");
  var txnNumber = pending.txnNumber || generateTxnNumber();
  var wd = await Withdrawal.findOneAndUpdate({ withdrawalId: wdId, status: "Pending" }, {
    $set: { status: "Approved", txnNumber: txnNumber, approvedBy: adminTag, approvedAt: processTime }
  }, { new: true });
  if (!wd) return ctx.answerCallbackQuery({ text: "Already processed", show_alert: true }).catch(() => { });

  await LiveFund.findOneAndUpdate({ key: "main_fund" }, { $inc: { usedFund: wd.amount } }, { upsert: true });
  await logAdminAction(ctx.from.id, adminTag, "Withdrawal Approved", String(wd.withdrawalId), wd.amount, wd.userId);
  var receiptUrl = getServerBaseUrl() + "/receipt/" + wd.withdrawalId;
  var netAmount = Number(wd.netAmount);
  if (!Number.isFinite(netAmount)) netAmount = Number(wd.amount) - Number(wd.taxAmount || 0);
  try {
    await bot.api.sendMessage(wd.userId, buildSuccessMessage(netAmount, halfMaskDetails(wd.method, wd.details), wd.txnNumber, processTime, wd.method), {
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[{ text: "✅ Check Status", url: receiptUrl, style: "success" }]] }
    });
  } catch (e) { console.error("User notify fail:", e.message); }
  await updatePayoutChannelMessage(wd, "approved", adminTag, processTime, ctx);
  await ctx.answerCallbackQuery({ text: "✅ Approved!" }).catch(() => { });
});

bot.callbackQuery(/^wd_rej_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var wdId = ctx.callbackQuery.data.replace("wd_rej_", "");
  var pending = await Withdrawal.findOne({ withdrawalId: wdId }).lean();
  if (!pending || pending.status !== "Pending") return ctx.answerCallbackQuery({ text: "Already processed", show_alert: true }).catch(() => { });
  var processTime = new Date();
  var adminTag = ctx.from.username ? "@" + ctx.from.username : (ctx.from.first_name || "Admin");
  var wd = await Withdrawal.findOneAndUpdate({ withdrawalId: wdId, status: "Pending" }, {
    $set: { status: "Rejected", approvedBy: adminTag, approvedAt: processTime }
  }, { new: true });
  if (!wd) return ctx.answerCallbackQuery({ text: "Already processed", show_alert: true }).catch(() => { });
  var refundedUser = await refundPendingWithdrawal(wd, "Rejected");
  await logAdminAction(ctx.from.id, adminTag, "Withdrawal Rejected", String(wd.withdrawalId), wd.amount, wd.userId);
  await bot.api.sendMessage(wd.userId,
    "❌ <b>Withdrawal Rejected</b>\n\n💰 " + RUPEE + Number(wd.amount).toFixed(2) + "\n💵 Refunded balance: " + formatBalance(refundedUser.balance),
    { parse_mode: "HTML" }
  ).catch(() => { });
  await updatePayoutChannelMessage(wd, "rejected", adminTag, processTime, ctx);
  await ctx.answerCallbackQuery({ text: "❌ Rejected and refunded" }).catch(() => { });
});


bot.callbackQuery("adm_recent_actions", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var logs = await AdminLog.find({}).sort({ createdAt: -1 }).limit(15).lean();
  var bodyText = "";
  if (logs.length === 0) bodyText = "No actions yet.";
  else logs.forEach(function(log, i) { bodyText += (i + 1) + ". " + log.adminName + "\n   " + log.action + (log.details ? ": " + log.details : "") + "\n   " + formatDateTime(log.createdAt) + "\n\n"; });
  var kb = new InlineKeyboard().row({ text: "Refresh", callback_data: "adm_recent_actions", style: "primary" }).row({ text: "Back", callback_data: "admin", style: "primary" });
  await ctx.editMessageText("<b>Recent Admin Actions</b>\n\n<blockquote>" + bodyText + "</blockquote>", { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery("adm_user_notif", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  if (!(await isAdmin(ctx.from.id))) return;
  var enabled = await getConfig("new_user_notif", true);
  var kb = new InlineKeyboard().row({ text: enabled ? "Turn OFF" : "Turn ON", callback_data: "adm_toggle_notif", style: enabled ? "danger" : "success" }).row({ text: "Back", callback_data: "admin", style: "primary" });
  await ctx.editMessageText("<b>New User Notification</b>\n\n📊 Status: " + (enabled ? "🟢 ON" : "🔴 OFF"), { reply_markup: kb, parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery("adm_toggle_notif", async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var cur = await getConfig("new_user_notif", true);
  await setConfig("new_user_notif", !cur);
  await ctx.answerCallbackQuery({ text: !cur ? "ON" : "OFF" }).catch(() => { });
});

bot.command("admin", async (ctx) => {
  var userId = ctx.from.id;
  var disabled = await isAdminDisabled(userId);
  if (disabled) {
    var ownerId = await getConfig("owner_id", MAIN_OWNER_ID);
    var ownerUser = await User.findOne({ userId: ownerId }).lean();
    var ownerName = ownerUser ? (ownerUser.firstName || "Owner") : "Owner";
    return ctx.reply("❌ <b>ADMIN ACCESS DISABLED</b>\n\nYour admin permissions have been disabled by the Owner.\n\n📞 Contact Owner: " + ownerName + "\n🆔 Owner ID: " + ownerId, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back to Main Menu", callback_data: "back_to_balance", style: "primary" }]] } }).catch(() => { });
  }
  if (!(await isAdmin(userId))) return ctx.reply("❌ Not an admin!", { parse_mode: "HTML" }).catch(() => { });
  await sendAdminPanel(ctx, false);
});

async function submitTaskReferValue(ctx, taskId, referValue) {
  try {
  var userId = ctx.from.id;
  var task = await Task.findOne({ taskId: taskId });
  if (!task) return ctx.reply("❌ Task not found").catch(() => { });
  if (task.verifyMode === "auto_refer") return ctx.reply("Auto Refer tasks are verified with the Verify button. You do not need to send a referral link or number.", { reply_markup: { inline_keyboard: [[{ text: "✅ Verify", callback_data: "task_verify_" + taskId, style: "success" }]] } }).catch(() => { });
  if (task.expiresAt && new Date(task.expiresAt) <= new Date()) return ctx.reply("❌ Task expired!").catch(() => { });
  var cleanValue = String(referValue || "").trim().slice(0, 500);
  if (!cleanValue) return ctx.reply("❌ Send a referral link, user ID, number, or forward the confirmation message.").catch(() => { });
  var user = await getUser(userId);
  var result = await createTaskReferralSubmissions(task, userId, user.firstName || "User", cleanValue, user.username || ctx.from.username || "");
  if (result.error === "too_many") return ctx.reply("❌ Submit at most 20 IDs in one message.").catch(() => { });
  if (result.error === "multiple_ids_only") return ctx.reply("❌ For multiple IDs, send only numeric IDs, one per line.").catch(() => { });
  if (result.error === "duplicate_in_batch") return ctx.reply("❌ The same ID appears more than once in your message. Remove duplicates and try again.").catch(() => { });
  if (result.error || !result.records.length) return ctx.reply("❌ These ID(s) or referral were already submitted for this task. Send new ID(s).").catch(() => { });
  delete userState[userId];
  var alertChannel = task.alertChannel && task.alertChannel !== "Not Set" ? task.alertChannel : await getConfig("default_task_alert_channel", "Not Set");
  var reviewTarget = alertChannel && alertChannel !== "Not Set" ? alertChannel : await getConfig("owner_id", MAIN_OWNER_ID);
  if (reviewTarget) {
    var itemLines = result.records.map(function(record, itemIndex) {
      var value = String(record.photoFileId || "").replace(/^REFER:\s*/, "");
      return (itemIndex + 1) + ". <code>" + escapeHtml(value) + "</code> · Submission ID <code>" + escapeHtml(record.submissionId) + "</code>";
    });
    var header = result.batchId ? "<b>Task referral batch submitted</b> · " + result.records.length + " IDs · Batch <code>" + escapeHtml(result.batchId) + "</code>" : "<b>Task referral submitted</b>";
    var caption = header + "\n\nUser: <a href=\"tg://user?id=" + userId + "\">" + escapeHtml(user.firstName || "User") + " (" + userId + ")</a>\nUsername: " + (user.username || ctx.from.username ? "@" + escapeHtml(String(user.username || ctx.from.username).replace(/^@/, "")) : "Not set") + "\nUser ID: <code>" + userId + "</code>\nTask: " + escapeHtml(task.title) + "\nTask ID: <code>" + escapeHtml(task.taskId) + "</code>\nReward: " + taskRewardDisplay(task) + "\n\n<b>Submitted IDs / links:</b>\n" + itemLines.join("\n");
    await ctx.api.sendMessage(reviewTarget, caption, { parse_mode: "HTML", reply_markup: taskReviewKeyboard(result.records[0].submissionId, false, result.batchId, userId) }).catch(() => { });
  }
  var duplicateNote = result.duplicates ? "\nSkipped " + result.duplicates + " duplicate ID/referral(s)." : "";
  return ctx.reply("Task Submitted!\n\nTask: " + escapeHtml(task.title) + "\nItems submitted: " + result.records.length + duplicateNote + "\n\nWait for admin approval.", { parse_mode: "HTML", reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
  } catch (error) {
    console.error("Task referral submission error:", error && error.message || error);
    return ctx.reply("❌ We could not record your task submission. Please try again.").catch(() => { });
  }
}

async function renderTaskList(ctx) {
  var tasks = await Task.find({ isActive: { $ne: false }, isComplete: true }).sort({ createdAt: -1 }).lean();
  var taskButtons = [];
  (tasks || []).forEach(function(task) {
    taskButtons.push([{ text: task.title + " (" + taskRewardDisplay(task) + ")", callback_data: "do_task_" + task.taskId, style: "primary" }]);
  });
  taskButtons.push([{ text: "🔗 Connect More ID", callback_data: "cmi:open", style: "primary" }]);
  var text = tasks && tasks.length ? "<b>Available Tasks</b>" : "<b>Available Tasks</b>\n\nNo tasks available.";
  if (ctx.callbackQuery) return ctx.editMessageText(text, { reply_markup: { inline_keyboard: taskButtons }, parse_mode: "HTML" }).catch(() => { });
  return ctx.reply(text, { reply_markup: { inline_keyboard: taskButtons }, parse_mode: "HTML" }).catch(() => { });
}

const connectMoreId = registerConnectMoreId(bot, {
  User: User,
  userState: userState,
  isAdmin: isAdmin,
  onBack: renderTaskList
});

// These shortcuts run before the general text router; Gift Code still supports code redemption.
bot.hears(["Gift Code", "🎁 Gift Code"], async (ctx) => {
  await sendGiftBonusMenu(ctx, false);
});
bot.hears(["Daily Bonus", "🎁 Daily Bonus", "ഡെയിലി ബോണസ്"], async (ctx) => {
  await sendBonusStyleMenu(ctx, false);
});

bot.on("message:text", async (ctx, next) => {
  try {
    var text = ctx.message.text.trim();
    var userId = ctx.from.id;
    var state = userState[userId];
    if (text === toSmallCaps("Cancel") || text === "❌ Cancel" || text.toLowerCase() === "cancel") {
      delete userState[userId];
      if (global.quickPayCache) delete global.quickPayCache[userId];
      await ctx.reply("Cancelled", { reply_markup: await buildKeyboardFromLayout(userId), parse_mode: "HTML" }).catch(() => { });
      return;
    }
    if (state === "CMI_AWAIT_TARGET") return connectMoreId.handleConnectMoreText(ctx, text);
    if (state && (state.indexOf("TASK_SUBMIT_") === 0 || state.indexOf("TASK_REFER_") === 0) && text.charAt(0) !== "/" && text.toLowerCase() !== "back" && text !== "⬅️ Back") {
      var referralTaskId = state.indexOf("TASK_SUBMIT_") === 0 ? state.slice("TASK_SUBMIT_".length) : state.slice("TASK_REFER_".length);
      return submitTaskReferValue(ctx, referralTaskId, text);
    }
    if (state && await isAdmin(userId)) {
      try {
        var handled = await handleAdminTextInput(ctx, text, userId, state);
        if (handled) return;
      } catch (err) { console.error("Admin handler error:", err.message); }
    }
    if (text.toLowerCase() === "back" || text === "⬅️ Back") {
      delete userState[userId];
      if (global.quickPayCache) delete global.quickPayCache[userId];
      await ctx.reply("Back to menu", { reply_markup: await buildKeyboardFromLayout(userId), parse_mode: "HTML" }).catch(() => { });
      return;
    }
    if (state === "AWAITING_WITHDRAW_METHOD") {
      var activeKeyboardLayout = await getCurrentKeyboardLayoutForUser(userId);
      if (activeKeyboardLayout.some(function(button) { return mainKeyboardButtonMatches(button, text); })) {
        delete userState[userId];
        state = undefined;
      }
    }
    if (state) {
      if (state === "DEPOSIT_AMOUNT") {
        var amt = Number(text.replace(/[₹,\s]/g, ""));
        var min = Number(await getConfig("auto_upi_min", 5)) || 5;
        var max = Number(await getConfig("auto_upi_max", 200)) || 200;
        if (!Number.isFinite(amt) || amt <= 0 || amt < min || amt > max) return ctx.reply("Enter a valid deposit from " + RUPEE + min + " to " + RUPEE + max + ".");
        userState[userId] = "DEPOSIT_UTR_" + amt;
        return ctx.reply("Send the UTR / transaction ID (8–40 letters or numbers):");
      }
      if (state.indexOf("DEPOSIT_UTR_") === 0) {
        var amount = Number(state.slice("DEPOSIT_UTR_".length));
        var utr = text.trim();
        if (!/^[A-Za-z0-9]{8,40}$/.test(utr)) return ctx.reply("Invalid UTR. Send 8–40 letters or numbers.");
        var used = await UPIPayment.findOne({ utr: utr, status: { $in: ["Pending", "Approved"] } }).lean();
        if (used) return ctx.reply("This UTR has already been submitted. Please check it and send another.");
        userState[userId] = "DEPOSIT_PROOF_" + amount + "_" + utr;
        return ctx.reply("Now send a clear screenshot/photo of the payment as proof.");
      }
      if (state.indexOf("TASK_REFER_") === 0) {
        var referTaskIdText = state.replace("TASK_REFER_", "");
        delete userState[userId];
        await submitTaskReferValue(ctx, referTaskIdText, text);
        return;
      }
      if (state === "AWAITING_WITHDRAW_METHOD") {
        return ctx.reply("⚠️ Please select a withdraw method first", { parse_mode: "HTML", reply_markup: { inline_keyboard: await buildWithdrawMenu() } }).catch(() => { });
      }
      if (state === "SET_WALLET_NUMBER") {
        delete userState[userId];
        var number = text.trim();
        if (!validateWallet(number)) return ctx.reply("⛔️ <b>Invalid Wallet Number</b>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "btn_payout_back", style: "primary" }]] } }).catch(() => { });
        var user = await getUser(userId);
        user.walletNumber = number;
        await user.save();
        await ctx.reply("✅ <b>Wallet Added Successfully</b>\n\nWallet : <code>" + number + "</code>", { parse_mode: "HTML", reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        return;
      }
      if (state === "SET_UPI_ACC") {
        var upi = text.trim();
        if (!validateUPI(upi)) return ctx.reply("⛔️ <b>Invalid UPI/VPA Address</b>", { parse_mode: "HTML" }).catch(() => { });
        delete userState[userId];
        await User.findOneAndUpdate({ userId: userId }, { upiId: upi });
        await ctx.reply("✅ <b>UPI Added Successfully</b>\n\nUPI ID : <code>" + upi + "</code>", { parse_mode: "HTML", reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        return;
      }
      if (state === "SET_BANK_ACCNO") {
        var accNo = text.trim();
        if (!validateBankAcc(accNo)) return ctx.reply("⛔️ <b>Invalid Account Number</b>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "btn_payout_back", style: "primary" }]] } }).catch(() => { });
        userState[userId] = "SET_BANK_IFSC_" + accNo;
        return ctx.reply("📝 <b>Send Your IFSC Code</b>\n\nFormat: <code>SBIN0001234</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "btn_payout_back", style: "primary" }]] } }).catch(() => { });
      }
      if (state.indexOf("SET_BANK_IFSC_") === 0) {
        var accNo2 = state.replace("SET_BANK_IFSC_", "");
        var ifsc = text.trim().toUpperCase();
        if (!validateIFSC(ifsc)) return ctx.reply("⛔️ <b>Invalid IFSC Code</b>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "btn_payout_back", style: "primary" }]] } }).catch(() => { });
        delete userState[userId];
        await User.findOneAndUpdate({ userId: userId }, { bankAccNo: accNo2, bankIfsc: ifsc });
        await ctx.reply("✅ <b>Bank Added Successfully</b>\n\nBank : <code>" + accNo2 + " (" + ifsc + ")</code>", { parse_mode: "HTML", reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        return;
      }
      if (state.indexOf("GW_NUMBER_") === 0) {
        var gwName = state.replace("GW_NUMBER_", "");
        var num = text.trim();
        if (!validateWallet(num)) return ctx.reply("⛔️ <b>Invalid Wallet Number</b>", { parse_mode: "HTML" }).catch(() => { });
        var gateway = await Gateway.findOne({ name: gwName, isActive: true });
        if (!gateway) { delete userState[userId]; return ctx.reply("❌ Gateway not found.").catch(() => { }); }
        var u = await getUser(userId);
        u.walletNumber = num;
        await u.save();
        userState[userId] = "GW_AMOUNT_" + gwName;
        var kb = new Keyboard().text("Cancel").resized().oneTime();
        return ctx.reply("Enter Withdraw Amount", { reply_markup: kb }).catch(() => { });
      }
      if (state.indexOf("GW_AMOUNT_") === 0) {
        var gwName2 = state.replace("GW_AMOUNT_", "");
        delete userState[userId];
        var amount = parseFloat(text);
        if (isNaN(amount) || amount <= 0) return ctx.reply("❌ Invalid amount!", { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var user2 = await getUser(userId);
        var gateway2 = await Gateway.findOne({ name: gwName2, isActive: true });
        if (!gateway2) return ctx.reply("❌ Gateway not found.", { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var gatewayPolicy = await checkWithdrawalPolicy(userId, "gateway:" + gateway2.name, gwName2, gateway2.name);
        if (!gatewayPolicy.allowed) return ctx.reply(gatewayPolicy.message, { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var minW = gateway2.minAmount || 0;
        var maxW = gateway2.maxAmount || 0;
        if (minW > 0 && amount < minW) return ctx.reply("❌ Minimum: " + RUPEE + minW, { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        if (maxW > 0 && amount > maxW) return ctx.reply("❌ Maximum: " + RUPEE + maxW, { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        if (user2.balance < amount) return ctx.reply("❌ Insufficient balance! Your Balance: " + RUPEE + user2.balance.toFixed(2), { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var wallet = user2.walletNumber || "";
        if (!wallet) return ctx.reply("❌ Number not saved!", { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var taxAmount = calculateFixedTax(amount, gateway2.taxSlabs || []);
        var payoutAmount = amount - taxAmount;
        userState[userId] = "GW_CONFIRM_" + gwName2 + "_" + amount;
        return ctx.reply(buildWithdrawalConfirmMessage(amount, payoutAmount, taxAmount, wallet), { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Confirm ✅", callback_data: "gw_conf_yes_" + gwName2 + "_" + amount, style: "success" }, { text: "Cancel ❌", callback_data: "gw_conf_no", style: "danger" }]] } }).catch(() => { });
      }
      if (state.indexOf("MANUAL_AMOUNT_auto_upi_") === 0) {
        var gwId = state.replace("MANUAL_AMOUNT_auto_upi_", "");
        delete userState[userId];
        var amt = parseFloat(text);
        if (isNaN(amt) || amt <= 0) return ctx.reply("❌ Invalid amount!", { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var gw = await AutoUpi.findOne({ gatewayId: gwId, status: "active" });
        if (!gw) return ctx.reply("❌ Gateway not available", { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var autoUpiPolicy = await checkWithdrawalPolicy(userId, "auto_upi:" + gwId, "AUTO_UPI_" + gw.name, "Auto UPI (" + gw.name + ")");
        if (!autoUpiPolicy.allowed) return ctx.reply(autoUpiPolicy.message, { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var user3 = await getUser(userId);
        if (!user3.upiId || user3.upiId === "Not Set") return ctx.reply("❌ UPI not linked!", { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        if (gw.minAmount > 0 && amt < gw.minAmount) return ctx.reply("❌ Min: " + RUPEE + gw.minAmount, { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        if (gw.maxAmount > 0 && amt > gw.maxAmount) return ctx.reply("❌ Max: " + RUPEE + gw.maxAmount, { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        if (user3.balance < amt) return ctx.reply("❌ Insufficient balance!", { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var taxAmount2 = calculateFixedTax(amt, gw.taxSlabs || []);
        var payoutAmount2 = amt - taxAmount2;
        return ctx.reply(buildWithdrawalConfirmMessage(amt, payoutAmount2, taxAmount2, user3.upiId), { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Confirm ✅", callback_data: "auto_upi_confirm_" + gwId + "_" + amt, style: "success" }, { text: "Cancel ❌", callback_data: "auto_upi_cancel", style: "danger" }]] } }).catch(() => { });
      }
      if (state.indexOf("MANUAL_AMOUNT_auto_bank_") === 0) {
        var gwId2 = state.replace("MANUAL_AMOUNT_auto_bank_", "");
        delete userState[userId];
        var amt2 = parseFloat(text);
        if (isNaN(amt2) || amt2 <= 0) return ctx.reply("❌ Invalid amount!", { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var bank = await AutoBank.findOne({ gatewayId: gwId2, status: "active" });
        if (!bank) return ctx.reply("❌ Gateway not available", { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var autoBankPolicy = await checkWithdrawalPolicy(userId, "auto_bank:" + gwId2, "AUTO_BANK_" + bank.name, "Auto Bank (" + bank.name + ")");
        if (!autoBankPolicy.allowed) return ctx.reply(autoBankPolicy.message, { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var user4 = await getUser(userId);
        if (!user4.bankAccNo || user4.bankAccNo === "Not Set" || !user4.bankIfsc || user4.bankIfsc === "Not Set") return ctx.reply("❌ Bank not linked!", { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        if (bank.minAmount > 0 && amt2 < bank.minAmount) return ctx.reply("❌ Min: " + RUPEE + bank.minAmount, { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        if (bank.maxAmount > 0 && amt2 > bank.maxAmount) return ctx.reply("❌ Max: " + RUPEE + bank.maxAmount, { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        if (user4.balance < amt2) return ctx.reply("❌ Insufficient balance!", { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var taxAmount3 = calculateFixedTax(amt2, bank.taxSlabs || []);
        var payoutAmount3 = amt2 - taxAmount3;
        return ctx.reply(buildWithdrawalConfirmMessage(amt2, payoutAmount3, taxAmount3, halfMaskBank(user4.bankAccNo)), { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Confirm ✅", callback_data: "auto_bank_confirm_" + gwId2 + "_" + amt2, style: "success" }, { text: "Cancel ❌", callback_data: "auto_bank_cancel", style: "danger" }]] } }).catch(() => { });
      }
      if (state.indexOf("MANUAL_AMOUNT_") === 0) {
        var method = state.replace("MANUAL_AMOUNT_", "");
        delete userState[userId];
        var amt3 = parseFloat(text);
        if (isNaN(amt3) || amt3 <= 0) return ctx.reply("❌ Invalid amount!", { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var user5 = await getUser(userId);
        var details = "";
        if (method === "upi") details = user5.upiId;
        else if (method === "bank") details = (user5.bankAccNo && user5.bankAccNo !== "Not Set") ? (user5.bankAccNo + ", " + user5.bankIfsc) : "";
        else if (method === "amazon") details = user5.amazonEmail;
        else if (method === "redeem") details = user5.redeemCodeAddr;
        if (!details || details === "Not Set" || details.indexOf("Not Set") >= 0) return ctx.reply("❌ " + method.toUpperCase() + " not linked! Please add it first.", { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var ws = await WithdrawSettings.findOne({ method: method }).lean();
        var manualPolicy = await checkWithdrawalPolicy(userId, method, method.toUpperCase(), method.toUpperCase());
        if (!manualPolicy.allowed) return ctx.reply(manualPolicy.message, { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var minW2 = ws ? ws.minAmount : 0;
        var maxW2 = ws ? ws.maxAmount : 0;
        if (minW2 > 0 && amt3 < minW2) return ctx.reply("❌ Minimum: " + RUPEE + minW2, { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        if (maxW2 > 0 && amt3 > maxW2) return ctx.reply("❌ Maximum: " + RUPEE + maxW2, { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        if (user5.balance < amt3) return ctx.reply("❌ Insufficient balance! Your Balance: " + RUPEE + user5.balance.toFixed(2), { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var taxAmount4 = calculateFixedTax(amt3, ws ? ws.taxSlabs : []);
        var netAmount = amt3 - taxAmount4;
        userState[userId] = "MANUAL_CONFIRM_" + method + "_" + amt3;
        return ctx.reply(buildWithdrawalConfirmMessage(amt3, netAmount, taxAmount4, details), { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Confirm ✅", callback_data: "man_conf_yes_" + method + "_" + amt3, style: "success" }, { text: "Cancel ❌", callback_data: "man_conf_no", style: "danger" }]] } }).catch(() => { });
      }
      if (state === "WD_ADD_UPI") {
        var upi2 = text.trim();
        if (!validateUPI(upi2)) return ctx.reply("⛔️ <b>Invalid UPI/VPA Address</b>", { parse_mode: "HTML" }).catch(() => { });
        delete userState[userId];
        var user6 = await getUser(userId);
        user6.upiId = upi2;
        await user6.save();
        return ctx.reply("✅ UPI Saved!\n\n📌 <code>" + upi2 + "</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "back_to_withdraw", style: "primary" }]] } }).catch(() => { });
      }
      if (state === "WD_ADD_BANK_ACCNO") {
        var accNo3 = text.trim();
        if (!validateBankAcc(accNo3)) return ctx.reply("⛔️ <b>Invalid Account Number</b>", { parse_mode: "HTML" }).catch(() => { });
        userState[userId] = "WD_ADD_BANK_IFSC_" + accNo3;
        return ctx.reply("✅ Account: <code>" + accNo3 + "</code>\n\n📝 Send IFSC Code:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "back_to_withdraw", style: "danger" }]] } }).catch(() => { });
      }
      if (state.indexOf("WD_ADD_BANK_IFSC_") === 0) {
        var accNo4 = state.replace("WD_ADD_BANK_IFSC_", "");
        var ifsc2 = text.trim().toUpperCase();
        if (!validateIFSC(ifsc2)) return ctx.reply("⛔️ <b>Invalid IFSC Code</b>", { parse_mode: "HTML" }).catch(() => { });
        delete userState[userId];
        var user7 = await getUser(userId);
        user7.bankAccNo = accNo4;
        user7.bankIfsc = ifsc2;
        await user7.save();
        return ctx.reply("✅ Bank Saved!\n\n🏦 <code>" + accNo4 + "</code>\n🔢 <code>" + ifsc2 + "</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "back_to_withdraw", style: "primary" }]] } }).catch(() => { });
      }
      if (state === "WD_ADD_AMAZON") {
        var email = text.trim();
        if (email.indexOf("@") < 0) return ctx.reply("⛔️ <b>Invalid Email</b>", { parse_mode: "HTML" }).catch(() => { });
        delete userState[userId];
        var user8 = await getUser(userId);
        user8.amazonEmail = email;
        await user8.save();
        return ctx.reply("✅ Amazon Saved!\n\n📧 <code>" + email + "</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "back_to_withdraw", style: "primary" }]] } }).catch(() => { });
      }
      if (state === "WD_ADD_REDEEM") {
        var addr = text.trim();
        delete userState[userId];
        var user9 = await getUser(userId);
        user9.redeemCodeAddr = addr;
        await user9.save();
        return ctx.reply("✅ Redeem Saved!\n\n🎁 <code>" + addr + "</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "back_to_withdraw", style: "primary" }]] } }).catch(() => { });
      }
      if (state === "QP_WAIT_INPUT") {
        delete userState[userId];
        var lines = text.trim().split("\n").map(function(l) { return l.trim(); }).filter(function(l) { return l !== ""; });
        if (lines.length === 0) return ctx.reply("No data provided!", { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        if (lines.length > 20) return ctx.reply("Maximum 20 payments at once!", { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var parsed = [];
        var errors = [];
        for (var li = 0; li < lines.length; li++) {
          var parts2 = lines[li].split(/\s+/).filter(function(p) { return p !== ""; });
          if (parts2.length < 2) { errors.push(lines[li] + " (invalid format)"); continue; }
          var userInput = parts2[0].trim();
          var amtVal = parseFloat(parts2[parts2.length - 1]);
          if (isNaN(amtVal) || amtVal <= 0) { errors.push(lines[li] + " (invalid amount)"); continue; }
          var receiver = null;
          if (/^\d+$/.test(userInput)) receiver = await User.findOne({ userId: parseInt(userInput, 10) }).lean();
          else if (userInput.indexOf("@") === 0) { var cleanU = userInput.replace(/^@/, "").toLowerCase(); receiver = await User.findOne({ username: { $regex: new RegExp("^" + cleanU + "$", "i") } }).lean(); }
          else if (/^[a-zA-Z0-9_]{5,32}$/.test(userInput)) { var cleanU2 = userInput.toLowerCase(); receiver = await User.findOne({ username: { $regex: new RegExp("^" + cleanU2 + "$", "i") } }).lean(); }
          if (!receiver) { errors.push(userInput + " (user not found)"); continue; }
          if (receiver.userId === userId) { errors.push(userInput + " (cannot pay yourself)"); continue; }
          parsed.push({ receiver: receiver, amount: amtVal });
        }
        var aggregated = {};
        for (var pi = 0; pi < parsed.length; pi++) {
          var uid2 = parsed[pi].receiver.userId;
          if (aggregated[uid2]) aggregated[uid2].amount += parsed[pi].amount;
          else aggregated[uid2] = { receiver: parsed[pi].receiver, amount: parsed[pi].amount };
        }
        var finalPayments = Object.values(aggregated);
        if (errors.length > 0 && finalPayments.length === 0) return ctx.reply("<b>Errors</b>\n\n<blockquote>" + errors.join("\n") + "</blockquote>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Try Again", callback_data: "qp_retry", style: "primary" }]] } }).catch(() => { });
        if (finalPayments.length === 0) return ctx.reply("No valid payments!", { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var totalAmount = finalPayments.reduce(function(sum, p) { return sum + p.amount; }, 0);
        var sender = await getUser(userId);
        var isPriv = (await isAdmin(userId)) || (await isOwner(userId)) || (await isWhitelisted(userId));
        var unlimited2 = await getConfig("quick_pay_unlimited", true);
        var negativeAllowed = await getConfig("quick_pay_negative_balance", false);
        var skipBalance = isPriv && unlimited2;
        if (!skipBalance && !negativeAllowed && sender.balance < totalAmount) return ctx.reply("<b>Insufficient Balance!</b>\n\n<blockquote>Your: " + RUPEE + sender.balance.toFixed(2) + "\nRequired: " + RUPEE + totalAmount.toFixed(2) + "</blockquote>", { parse_mode: "HTML", reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        global.quickPayCache = global.quickPayCache || {};
        global.quickPayCache[userId] = { payments: finalPayments };
        var bodyText = "";
        finalPayments.forEach(function(p, i) { bodyText += (i + 1) + ". " + (p.receiver.firstName || "User") + "\nUser ID: " + p.receiver.userId + "\nUsername: " + (p.receiver.username ? "@" + p.receiver.username : "None") + "\nAmount: " + RUPEE + p.amount + "\n\n"; });
        bodyText += "Total Users: " + finalPayments.length + "\nTotal Amount: " + RUPEE + totalAmount.toFixed(2) + "\n";
        if (skipBalance) bodyText += "Mode: 👑 Admin/Owner (Unlimited)\n";
        else bodyText += "Your Balance: " + RUPEE + sender.balance.toFixed(2) + "\nAfter: " + RUPEE + (sender.balance - totalAmount).toFixed(2);
        userState[userId] = "QP_CONFIRM_MULTI";
        return ctx.reply("<b>Confirm Payment</b>\n\n<blockquote>" + bodyText + "</blockquote>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Confirm ✅", callback_data: "qp_confirm_multi", style: "success" }, { text: "Cancel ❌", callback_data: "qp_cancel", style: "danger" }]] } }).catch(() => { });
      }
      if (state.indexOf("QP_AMOUNT_") === 0) {
        var targetId = parseInt(state.replace("QP_AMOUNT_", ""), 10);
        delete userState[userId];
        var amountQP = parseFloat(text);
        if (isNaN(amountQP) || amountQP <= 0) return ctx.reply("❌ Invalid amount!", { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var target = await User.findOne({ userId: targetId }).lean();
        if (!target) return ctx.reply("❌ User not found", { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var senderQP = await getUser(userId);
        var isPriv2 = (await isAdmin(userId)) || (await isOwner(userId)) || (await isWhitelisted(userId));
        var unlimited3 = await getConfig("quick_pay_unlimited", true);
        var negAllowed = await getConfig("quick_pay_negative_balance", false);
        var skipBal = isPriv2 && unlimited3;
        if (!skipBal && !negAllowed && senderQP.balance < amountQP) return ctx.reply("❌ Insufficient! " + RUPEE + senderQP.balance.toFixed(2), { reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        global.quickPayCache = global.quickPayCache || {};
        global.quickPayCache[userId] = { payments: [{ receiver: target, amount: amountQP }] };
        var bodyText2 = "To: " + (target.firstName || "User") + "\nUser ID: " + target.userId + "\nUsername: " + (target.username ? "@" + target.username : "None") + "\nAmount: " + RUPEE + amountQP + "\n\nYour Balance: " + RUPEE + senderQP.balance.toFixed(2);
        userState[userId] = "QP_CONFIRM_MULTI";
        return ctx.reply("<b>Confirm Payment</b>\n\n<blockquote>" + bodyText2 + "</blockquote>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Confirm ✅", callback_data: "qp_confirm_multi", style: "success" }, { text: "Cancel ❌", callback_data: "qp_cancel", style: "danger" }]] } }).catch(() => { });
      }
      if (state === "WAITING_FOR_GIFT_REDEEM") {
        delete userState[userId];
        var giftResult = await claimGiftCode(userId, text, "Bot");
        if (giftResult.error) return ctx.reply("🚫 " + escapeHtml(giftResult.error), { parse_mode: "HTML", reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
        var claimMessage = giftResult.gift.claimMessage || "Code claimed successfully!";
        return ctx.reply(escapeHtml(claimMessage), { parse_mode: "HTML", reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
      }
      return;
    }
    if (text.indexOf("/") === 0) return next();
    var userF = await getUser(userId);
    var layout = await getCurrentKeyboardLayoutForUser(userId);
    var findKeyByName = function(name) {
      var btn = layout.find(function(button) { return mainKeyboardButtonMatches(button, name); });
      return btn ? btn.key : null;
    };
    var matchedKey = findKeyByName(text);
    var isAdminUser = await isAdmin(userId);
    if (matchedKey && !isAdminUser) {
      var isJoined = await checkForceJoin(ctx);
      if (!isJoined) return sendForceJoinMessage(ctx);
    }
    if (matchedKey === "btn_balance") {
      try { await sendBalancePage(ctx, false, true); } catch (err) { return ctx.reply("❌ Error: " + err.message).catch(() => { }); }
      return;
    } else if (matchedKey === "btn_tasks") {
      try { return await renderTaskList(ctx); }
      catch (e) { return ctx.reply("❌ Error loading tasks.", { parse_mode: "HTML" }).catch(() => { }); }
    } else if (matchedKey === "btn_gift") {
      return sendGiftBonusMenu(ctx, false);
    } else if (matchedKey === "btn_quickpay") {
      var qpEnabled = await getConfig("quick_pay_enabled", true);
      if (!qpEnabled) return ctx.reply("⚠️ Quick Pay is currently disabled.", { parse_mode: "HTML" }).catch(() => { });
      var title = "💡" + toSmallCaps("Quick Pay To a Simple User Payment Send");
      var openingUsername = ctx.from.username ? "@" + ctx.from.username : "No Username";
      var adminId = await getConfig("owner_id", MAIN_OWNER_ID);
      var bodyText3 = toSmallCaps("You Can Also Use The Format Below To Process Payments For One or Multiple Users:") + "\n\n" + toSmallCaps("Format") + " :\n<code>" + userId + " 5</code>     <code>" + openingUsername + " 5</code>\n<code>" + adminId + " 10</code>     <code>@username 10</code>";
      userState[userId] = "QP_WAIT_INPUT";
      var kbQP = new Keyboard().requestUsers(toSmallCaps("Select User"), 1, { user_is_bot: false, request_name: true, request_username: true }).row().text("❌ Cancel").resized();
      return ctx.reply(title + "\n\n<blockquote>" + bodyText3 + "</blockquote>", { parse_mode: "HTML", reply_markup: kbQP }).catch(() => { });
    } else if (matchedKey === "btn_payout") {
      return sendPayoutMethodPage(ctx, false);
    } else if (matchedKey === "btn_withdraw") {
      var withdrawEnabled = await getConfig("withdraw_enabled", true);
      if (!withdrawEnabled) {
        var isAdminU = await isAdmin(userId);
        if (!isAdminU) return ctx.reply("⚠️ Withdrawals are currently disabled", { parse_mode: "HTML" }).catch(() => { });
      }
      var buttons = await buildWithdrawMenu();
      if (buttons.length === 0) return ctx.reply("<b>Choose Withdraw Method</b>\n\n❌ No withdraw methods available.", { parse_mode: "HTML" }).catch(() => { });
      userState[userId] = "AWAITING_WITHDRAW_METHOD";
      return ctx.reply("<b>Choose Withdraw Method</b>", { reply_markup: { inline_keyboard: buttons }, parse_mode: "HTML" }).catch(() => { });
    } else {
      return sendUnknownCommand(ctx);
    }
  } catch (e) { console.error("message:text error:", e.message); }
});

async function handleAdminTextInput(ctx, text, userId, state) {
  try {
    if (!(await isAdmin(userId))) return false;
    if (state.indexOf("TAX_ADD_") === 0 || state.indexOf("TAX_EDIT_") === 0) {
      var handledTax = await handleAdminTaxInput(ctx, text, userId, state);
      if (handledTax) return true;
    }
    if (state === "USER_UPDATE_BROADCAST") return await handleUserUpdateBroadcast(ctx, text, userId);
    if (state === "AUTO_BANK_ADD" || state.indexOf("AUTO_BANK_PAYOUT_") === 0) {
      var handledAB = await handleAutoBankInput(ctx, text, userId, state);
      if (handledAB) return true;
    }
    if (state === "DEPOSIT_ADMIN_UPI") {
      var newUpi = text.trim();
      if (!/^[A-Za-z0-9._-]{2,100}@[A-Za-z0-9.-]{2,50}$/.test(newUpi)) { await ctx.reply("Invalid UPI ID. Example: name@bank"); return true; }
      await setConfig("auto_upi_id", newUpi); delete userState[userId]; await renderDepositAdmin(ctx); return true;
    }
    if (["DEPOSIT_ADMIN_MIN", "DEPOSIT_ADMIN_MAX", "DEPOSIT_ADMIN_TAX"].indexOf(state) >= 0) {
      var value = Number(text.trim());
      if (!Number.isFinite(value) || value < 0 || (["DEPOSIT_ADMIN_MIN", "DEPOSIT_ADMIN_MAX"].indexOf(state) >= 0 && value <= 0) || (state === "DEPOSIT_ADMIN_TAX" && value > 100)) { await ctx.reply("Enter a valid positive amount or a tax from 0 to 100%."); return true; }
      if (state === "DEPOSIT_ADMIN_MIN") { var currentMax = Number(await getConfig("auto_upi_max", 200)) || 200; if (value > currentMax) { await ctx.reply("Minimum cannot exceed maximum " + currentMax + "."); return true; } await setConfig("auto_upi_min", value); }
      if (state === "DEPOSIT_ADMIN_MAX") { var currentMin = Number(await getConfig("auto_upi_min", 5)) || 5; if (value < currentMin) { await ctx.reply("Maximum cannot be below minimum " + currentMin + "."); return true; } await setConfig("auto_upi_max", value); }
      if (state === "DEPOSIT_ADMIN_TAX") await setConfig("deposit_tax_percent", value);
      delete userState[userId]; await renderDepositAdmin(ctx); return true;
    }
    if (state === "DEPOSIT_ADMIN_CHANNEL") {
      var target = text.trim();
      try { await ctx.api.getChat(target); } catch (_) { await ctx.reply("Could not access that chat. Check the channel ID/username and add the bot."); return true; }
      await setConfig("deposit_notify_channel", target); delete userState[userId]; await renderDepositAdmin(ctx); return true;
    }
    if (state.indexOf("DEPOSIT_REJECT_REASON_") === 0) {
      var order = state.slice("DEPOSIT_REJECT_REASON_".length); var reason = text.trim().slice(0, 500);
      if (!reason) { await ctx.reply("Please send a rejection reason."); return true; }
      var rejected = await UPIPayment.findOneAndUpdate({ orderId: order, status: "Pending" }, { $set: { status: "Rejected", approvedBy: (ctx.from.first_name || "Admin") + " (" + userId + ")", rejectionReason: reason } }, { new: true });
      delete userState[userId];
      var review = global.depositReasonReview && global.depositReasonReview[userId]; if (global.depositReasonReview) delete global.depositReasonReview[userId];
      if (!rejected) { await ctx.reply("This deposit has already been processed."); return true; }
      await AddFund.updateOne({ requestId: order, status: "Pending" }, { $set: { status: "Rejected", approvedBy: rejected.approvedBy, rejectionReason: reason, approvedAt: new Date() } });
      await logAdminAction(userId, ctx.from.first_name || "Admin", "Deposit Rejected With Reason", order, rejected.amount, rejected.userId);
      await ctx.api.sendMessage(rejected.userId, "❌ <b>Deposit rejected</b>\n\nRequest: <code>" + escapeHtml(order) + "</code>\nReason: " + escapeHtml(reason), { parse_mode: "HTML" }).catch(() => { });
      if (review) {
        var ending = "\n\n❌ REJECTED — " + escapeHtml(reason);
        if (review.isPhoto) await ctx.api.editMessageCaption(review.chatId, review.messageId, (review.caption || "") + ending, { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } }).catch(() => { });
        else await ctx.api.editMessageText(review.chatId, review.messageId, (review.text || "") + ending, { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } }).catch(() => { });
      }
      await ctx.reply("Deposit rejected and user notified."); return true;
    }
    var adminOnlyPrefixes = ["BROADCAST_WAIT_MSG", "BROADCAST_ADD_BUTTONS", "BROADCAST_TO_CHANNELS", "WAITING_ADMIN_ADD", "WAITING_NEW_OWNER", "WAITING_TAX_PERCENT", "QP_SET_TAX", "BAN_USER_WAIT", "UNBAN_USER_WAIT", "BAN_WALLET_WAIT", "WAITING_FOR_ADD_BAL", "WAITING_FOR_REM_BAL", "WAITING_FOR_TRACKER_ID", "WAITING_FOR_USER_MESSAGE", "GIFT_DRAFT_CODE", "GIFT_DRAFT_AMOUNT", "GIFT_DRAFT_REFERRALS", "GIFT_DRAFT_LIMIT", "GIFT_DRAFT_MESSAGE", "GIFT_SET_CHANNEL", "TASK_FIELD_NAME", "TASK_FIELD_REWARD", "TASK_FIELD_BULK_THRESHOLD", "TASK_FIELD_BULK_REWARD", "TASK_FIELD_LINK", "TASK_FIELD_DESC", "TASK_FIELD_CUSTOM_TIME", "AUTO_REFER_DRAFT_TARGET", "AUTO_REFER_DRAFT_KEYWORDS", "AUTO_REFER_SET_TARGET_", "AUTO_REFER_SET_KEYWORDS_",  "TASK_EDIT_DESC_", "TASK_EDIT_TITLE_", "TASK_EDIT_REWARD_", "TASK_EDIT_LINK_", "TASK_EDIT_CHANNEL_", "WAITING_TASK_ALERT_CHANNEL", "TASK_SEARCH", "WAITING_REDEEM_CODES", "WAITING_AMAZON_CODES", "LIVEFUND_WAIT_AMOUNT", "CH_EDIT_LINK_", "SL_EDIT_", "EDIT_WELCOME_TEXT", "EDIT_FOOTER_TEXT", "EDIT_START_TITLE", "EDIT_START_LINK_PREFIX", "EDIT_START_LINK_CLICKABLE", "EDIT_START_URL", "SUPPORT_SET", "GW_WAIT_NAME_V2", "GW_WAIT_URL_V2_", "GW_EDIT_URL_", "GW_MIN_", "GW_MAX_", "GW_PAYOUT_", "ADD_CHANNEL_WAIT", "SET_PAYOUT_CHANNEL", "ADD_SOCIAL_LINK", "ADMWD_MIN_", "ADMWD_MAX_", "UADD_WAIT_", "UREM_WAIT_", "UMSG_WAIT_", "UNKNOWN_CMD_EDIT_TEXT", "KBC_EDIT_NAME_", "APC_EDIT_NAME_", "QP_WHITELIST_ADD", "QP_WHITELIST_REMOVE", "AUTO_UPI_SIMPLE_NAME", "AUTO_UPI_SIMPLE_URL_", "AUTO_UPI_ADVANCED_INPUT", "AUTO_UPI_EDIT_NAME_", "AUTO_UPI_EDIT_URL_", "AUTO_UPI_MIN_", "AUTO_UPI_MAX_", "AUTO_UPI_PAYOUT_"];
    var isAdminOnly = adminOnlyPrefixes.some(function(p) { return state === p || (p.slice(-1) === "_" && state.indexOf(p) === 0); });
    if (!isAdminOnly) return false;
    if (state === "BROADCAST_WAIT_MSG") {
      var html = entitiesToHtml(text, ctx.message.entities || []);
      global.broadcastCache = global.broadcastCache || {};
      global.broadcastCache[userId] = { type: "text", content: html, mode: "direct", buttonRows: null, fromChatId: ctx.chat.id, fromMessageId: ctx.message.message_id };
      delete userState[userId];
      await renderBroadcastConfirm(ctx, global.broadcastCache[userId]);
      return true;
    }
    if (state === "BROADCAST_ADD_BUTTONS") {
      delete userState[userId];
      var cacheObj = global.broadcastCache && global.broadcastCache[userId];
      if (!cacheObj) { await ctx.reply("❌ Session expired").catch(() => { }); return true; }
      var rows = parseInlineButtons(text);
      if (!rows || rows.length === 0) { await ctx.reply("❌ Invalid format!").catch(() => { }); return true; }
      cacheObj.buttonRows = rows;
      await renderBroadcastConfirm(ctx, cacheObj);
      return true;
    }
    if (state === "BROADCAST_TO_CHANNELS") {
      var html2 = entitiesToHtml(text, ctx.message.entities || []);
      var channels = await Channel.find({ isActive: true }).lean();
      var sent = 0, failed = 0;
      for (var ci = 0; ci < channels.length; ci++) {
        try { await bot.api.sendMessage(channels[ci].channelId, html2, { parse_mode: "HTML" }).catch(function() { throw new Error("x"); }); sent++; } catch (e) { failed++; }
      }
      delete userState[userId];
      await ctx.reply("<b>Broadcast Complete!</b>\n\n<blockquote>✅ Sent: " + sent + "\n❌ Failed: " + failed + "</blockquote>", { parse_mode: "HTML" }).catch(() => { });
      return true;
    }
    if (state.indexOf("KBC_EDIT_NAME_") === 0) {
      var btnKey = state.replace("KBC_EDIT_NAME_", "");
      delete userState[userId];
      var layout = configCache.data["keyboard_layout"] || DEFAULT_KEYBOARD_LAYOUT;
      var btn = layout.find(function(b) { return b.key === btnKey; });
      if (btn) { btn.name = text; configCache.data["keyboard_layout"] = layout; await setConfig("keyboard_layout", layout); }
      await ctx.reply("✅ Button name updated!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_keyboard_custom", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state.indexOf("APC_EDIT_NAME_") === 0) {
      var btnKey2 = state.replace("APC_EDIT_NAME_", "");
      delete userState[userId];
      var layout2 = configCache.data["admin_panel_layout"] || DEFAULT_ADMIN_PANEL_LAYOUT;
      var btn2 = layout2.find(function(b) { return b.key === btnKey2; });
      if (btn2) { btn2.name = text; configCache.data["admin_panel_layout"] = layout2; await setConfig("admin_panel_layout", layout2); }
      await ctx.reply("✅ Button name updated!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_panel_custom", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "UNKNOWN_CMD_EDIT_TEXT") {
      delete userState[userId];
      await setConfig("unknown_command_text", text);
      await ctx.reply("✅ Saved\n\nNew Text:\n" + escapeHtml(text), { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_unknown_cmd", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "WAITING_ADMIN_ADD") {
      delete userState[userId];
      var input = text.trim();
      var targetUser = null;
      if (/^\d+$/.test(input)) targetUser = await User.findOne({ userId: parseInt(input, 10) });
      else { var cu = input.replace(/^@/, "").toLowerCase(); targetUser = await User.findOne({ username: { $regex: new RegExp("^" + cu + "$", "i") } }); }
      if (!targetUser) { await ctx.reply("❌ User not found!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_permissions", style: "primary" }]] } }).catch(() => { }); return true; }
      await BotAdmin.findOneAndUpdate({ userId: targetUser.userId }, { addedAt: new Date(), addedBy: userId, isActive: true }, { upsert: true });
      await logAdminAction(userId, ctx.from.first_name || "Owner", "Admin Added", String(targetUser.userId), 0, targetUser.userId);
      await ctx.reply("✅ <b>Admin added successfully!</b>\n\n👤 " + (targetUser.firstName || "User") + "\n🆔 <code>" + targetUser.userId + "</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_permissions", style: "primary" }]] } }).catch(() => { });
      try { await ctx.api.sendMessage(targetUser.userId, "🎉 <b>Congratulations!</b>\nYou are now Admin!\n\nUse /admin to open Admin Panel.", { parse_mode: "HTML" }).catch(() => { }); } catch (e) { }
      return true;
    }
    if (state === "WAITING_NEW_OWNER") {
      delete userState[userId];
      var newOwnerId = parseInt(text.trim(), 10);
      if (isNaN(newOwnerId)) { await ctx.reply("❌ Invalid ID!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admin", style: "primary" }]] } }).catch(() => { }); return true; }
      var tu = await User.findOne({ userId: newOwnerId });
      if (!tu) { await ctx.reply("❌ User not found!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admin", style: "primary" }]] } }).catch(() => { }); return true; }
      await ctx.reply("⚠️ <b>Confirm Transfer?</b>\n\n👑 New Owner: " + (tu.firstName || "User") + "\n🆔 <code>" + newOwnerId + "</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Confirm ✅", callback_data: "admin_transfer_confirm_" + newOwnerId, style: "success" }], [{ text: "Cancel", callback_data: "admin", style: "danger" }]] } }).catch(() => { });
      return true;
    }
    if (state === "WAITING_TAX_PERCENT") {
      delete userState[userId];
      var amt = parseFloat(text);
      if (isNaN(amt) || amt < 0 || amt > 50) { await ctx.reply("❌ Tax must be 0-50%!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_set_wd_tax", style: "primary" }]] } }).catch(() => { }); return true; }
      await setConfig("tax_percent", amt);
      await ctx.reply("✅ Tax: " + amt + "%", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_set_wd_tax", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "QP_SET_TAX") {
      delete userState[userId];
      var amt2 = parseFloat(text);
      if (isNaN(amt2) || amt2 < 0 || amt2 > 50) { await ctx.reply("❌ Tax must be 0-50%!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_quick_pay", style: "primary" }]] } }).catch(() => { }); return true; }
      await setConfig("quick_pay_tax_percent", amt2);
      await ctx.reply("✅ Quick Pay Tax: " + amt2 + "%", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_quick_pay", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "QP_WHITELIST_ADD") {
      delete userState[userId];
      var tid = parseInt(text.trim(), 10);
      if (isNaN(tid)) { await ctx.reply("❌ Invalid User ID!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "qp_whitelist", style: "primary" }]] } }).catch(() => { }); return true; }
      var tu2 = await User.findOne({ userId: tid });
      if (!tu2) { await ctx.reply("❌ User not found! Ask them to /start first.", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "qp_whitelist", style: "primary" }]] } }).catch(() => { }); return true; }
      var wl = await getConfig("quick_pay_whitelist", []);
      if (!Array.isArray(wl)) wl = [];
      if (wl.indexOf(tid) >= 0) { await ctx.reply("⚠️ Already whitelisted!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "qp_whitelist", style: "primary" }]] } }).catch(() => { }); return true; }
      wl.push(tid);
      await setConfig("quick_pay_whitelist", wl);
      await ctx.reply("✅ User added to whitelist!\n\n👤 " + (tu2.firstName || "User") + "\n🆔 <code>" + tid + "</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "qp_whitelist", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "QP_WHITELIST_REMOVE") {
      delete userState[userId];
      var tid2 = parseInt(text.trim(), 10);
      if (isNaN(tid2)) { await ctx.reply("❌ Invalid User ID!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "qp_whitelist", style: "primary" }]] } }).catch(() => { }); return true; }
      var wl2 = await getConfig("quick_pay_whitelist", []);
      if (!Array.isArray(wl2)) wl2 = [];
      var idx = wl2.indexOf(tid2);
      if (idx === -1) { await ctx.reply("⚠️ Not in whitelist!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "qp_whitelist", style: "primary" }]] } }).catch(() => { }); return true; }
      wl2.splice(idx, 1);
      await setConfig("quick_pay_whitelist", wl2);
      await ctx.reply("✅ User removed from whitelist!\n\n🆔 <code>" + tid2 + "</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "qp_whitelist", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "BAN_USER_WAIT") {
      delete userState[userId];
      var tid3 = parseInt(text, 10);
      if (isNaN(tid3)) { await ctx.reply("❌ Invalid!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_manage_ban", style: "primary" }]] } }).catch(() => { }); return true; }
      var tu3 = await User.findOne({ userId: tid3 });
      if (!tu3) { await ctx.reply("❌ User not found!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_manage_ban", style: "primary" }]] } }).catch(() => { }); return true; }
      tu3.isBanned = true;
      await tu3.save();
      try { await ctx.api.sendMessage(tid3, "🚫 You have been banned from using this bot.").catch(() => { }); } catch (e) { }
      await ctx.reply("✅ User " + tid3 + " BANNED", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_manage_ban", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "UNBAN_USER_WAIT") {
      delete userState[userId];
      var tid4 = parseInt(text, 10);
      if (isNaN(tid4)) { await ctx.reply("❌ Invalid!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_manage_ban", style: "primary" }]] } }).catch(() => { }); return true; }
      var tu4 = await User.findOne({ userId: tid4 });
      if (!tu4) { await ctx.reply("❌ User not found!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_manage_ban", style: "primary" }]] } }).catch(() => { }); return true; }
      tu4.isBanned = false;
      await tu4.save();
      try { await ctx.api.sendMessage(tid4, "✅ You have been unbanned. Welcome back!").catch(() => { }); } catch (e) { }
      await ctx.reply("✅ User " + tid4 + " UNBANNED", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_manage_ban", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "BAN_WALLET_WAIT") {
      delete userState[userId];
      await setConfig("banned_wallet", text);
      await ctx.reply("✅ Wallet Banned: " + text, { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_manage_ban_wallet", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "WAITING_FOR_ADD_BAL") {
      delete userState[userId];
      var parts3 = text.trim().split(/\s+/).filter(function(p) { return p !== ""; });
      if (parts3.length < 2) { await ctx.reply("❌ Format: <code>UserID/@username Amount</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admin", style: "primary" }]] } }).catch(() => { }); return true; }
      var input3 = parts3[0].trim();
      var amount3 = parseFloat(parts3[parts3.length - 1]);
      if (isNaN(amount3) || amount3 <= 0) { await ctx.reply("❌ Invalid amount!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admin", style: "primary" }]] } }).catch(() => { }); return true; }
      var tu5 = null;
      if (/^\d+$/.test(input3)) tu5 = await User.findOne({ userId: parseInt(input3, 10) });
      else { var cu2 = input3.replace(/^@/, "").toLowerCase(); tu5 = await User.findOne({ username: { $regex: new RegExp("^" + cu2 + "$", "i") } }); }
      if (!tu5) { await ctx.reply("❌ User not found!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admin", style: "primary" }]] } }).catch(() => { }); return true; }
      tu5.balance += amount3;
      await tu5.save();
      await logBalanceHistory(tu5.userId, "Admin Added Balance", amount3);
      await logAdminAction(userId, ctx.from.first_name || "Admin", "Added Balance", "+" + RUPEE + amount3 + " to " + tu5.userId, amount3, tu5.userId);
      try { await ctx.api.sendMessage(tu5.userId, "💰 Admin Gave You A Increase In Balance By " + amount3).catch(() => { }); } catch (e) { }
      await ctx.reply("💸 Admin Added " + RUPEE + amount3.toFixed(2) + "\n\n👤 User: " + (tu5.firstName || "User") + " (<code>" + tu5.userId + "</code>)\n💰 Now Balance: " + formatBalance(tu5.balance), { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admin", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "WAITING_FOR_REM_BAL") {
      delete userState[userId];
      var parts4 = text.trim().split(/\s+/).filter(function(p) { return p !== ""; });
      if (parts4.length < 2) { await ctx.reply("❌ Format: <code>UserID/@username Amount</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admin", style: "primary" }]] } }).catch(() => { }); return true; }
      var input4 = parts4[0].trim();
      var amount4 = parseFloat(parts4[parts4.length - 1]);
      if (isNaN(amount4) || amount4 <= 0) { await ctx.reply("❌ Invalid amount!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admin", style: "primary" }]] } }).catch(() => { }); return true; }
      var tu6 = null;
      if (/^\d+$/.test(input4)) tu6 = await User.findOne({ userId: parseInt(input4, 10) });
      else { var cu3 = input4.replace(/^@/, "").toLowerCase(); tu6 = await User.findOne({ username: { $regex: new RegExp("^" + cu3 + "$", "i") } }); }
      if (!tu6) { await ctx.reply("❌ User not found!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admin", style: "primary" }]] } }).catch(() => { }); return true; }
      tu6.balance -= amount4;
      await tu6.save();
      await logBalanceHistory(tu6.userId, "Admin Removed Balance", -amount4);
      try { await ctx.api.sendMessage(tu6.userId, "💰 Admin Gave You A Decrease In Balance By " + amount4).catch(() => { }); } catch (e) { }
      await ctx.reply("💸 Admin Removed " + RUPEE + amount4.toFixed(2) + "\n\n👤 User: " + (tu6.firstName || "User") + " (<code>" + tu6.userId + "</code>)\n💰 Now Balance: " + formatBalance(tu6.balance), { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admin", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "WAITING_FOR_TRACKER_ID") {
      var rawUserId = text.trim();
      if (!/^\d+$/.test(rawUserId) || !Number.isSafeInteger(Number(rawUserId)) || Number(rawUserId) <= 0) {
        await ctx.reply("❌ Enter a valid numeric Telegram User ID.", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admin", style: "primary" }]] } }).catch(() => { });
        return true;
      }
      delete userState[userId];
      await showAdminUserDetails(ctx, Number(rawUserId), false);
      return true;
    }
    if (state === "WAITING_FOR_USER_MESSAGE") {
      delete userState[userId];
      var parts5 = text.split("|").map(function(p) { return p.trim(); });
      if (parts5.length < 2) { await ctx.reply("❌ Format: <code>UserID | Message</code>", { parse_mode: "HTML" }).catch(() => { }); return true; }
      var tid6 = parseInt(parts5[0], 10);
      var message = parts5.slice(1).join("|").trim();
      if (isNaN(tid6)) { await ctx.reply("❌ Invalid User ID!").catch(() => { }); return true; }
      try { await ctx.api.sendMessage(tid6, "📨 <b>Admin Message</b>\n\n" + message, { parse_mode: "HTML" }).catch(() => { }); await ctx.reply("✅ Sent to <code>" + tid6 + "</code>!", { parse_mode: "HTML" }).catch(() => { }); }
      catch (e) { await ctx.reply("❌ Failed: " + e.message).catch(() => { }); }
      return true;
    }
    if (state === "GIFT_DRAFT_CODE" || state === "GIFT_DRAFT_AMOUNT" || state === "GIFT_DRAFT_REFERRALS" || state === "GIFT_DRAFT_LIMIT" || state === "GIFT_DRAFT_MESSAGE") {
      global.giftCodeDrafts = global.giftCodeDrafts || {};
      var giftDraft = global.giftCodeDrafts[userId];
      if (!giftDraft) { delete userState[userId]; await ctx.reply("Gift code draft expired. Open Gift Code Manager and start again."); return true; }
      if (state === "GIFT_DRAFT_CODE") {
        var customGiftCode = normalizeGiftCode(text);
        if (!isValidGiftCode(customGiftCode)) { await ctx.reply("❌ Use 3–40 letters, numbers, hyphens, or underscores."); return true; }
        if (await GiftCode.exists({ code: { $regex: "^" + customGiftCode + "$", $options: "i" }, type: "redeem" })) { await ctx.reply("❌ That code already exists. Choose another."); return true; }
        giftDraft.code = customGiftCode;
      } else if (state === "GIFT_DRAFT_AMOUNT") {
        var giftAmount = Number(text.replace(/[₹,\s]/g, ""));
        if (!Number.isFinite(giftAmount) || giftAmount < 0 || giftAmount > 1000000000) { await ctx.reply("❌ Enter a valid reward amount (0 or more)."); return true; }
        giftDraft.amount = giftAmount;
        giftDraft.amountSet = true;
      } else if (state === "GIFT_DRAFT_REFERRALS") {
        var minReferrals = Number(text.trim());
        if (!Number.isSafeInteger(minReferrals) || minReferrals < 0 || minReferrals > 10000000) { await ctx.reply("❌ Send a whole number of referrals (0 or more)."); return true; }
        giftDraft.minReferrals = minReferrals;
      } else if (state === "GIFT_DRAFT_LIMIT") {
        var claimLimit = Number(text.trim());
        if (!Number.isSafeInteger(claimLimit) || claimLimit < 1 || claimLimit > 10000000) { await ctx.reply("❌ Claim limit must be a whole number of at least 1."); return true; }
        giftDraft.maxUses = claimLimit;
      } else {
        giftDraft.claimMessage = text.trim() === "-" ? "Code claimed successfully!" : text.trim().slice(0, 500);
      }
      global.giftCodeDrafts[userId] = giftDraft;
      delete userState[userId];
      return ctx.reply("<b>✨ Create Gift Code</b>\n\nConfigure code, reward, minimum referrals, claim limit, and the optional success message.", { parse_mode: "HTML", reply_markup: giftWizardKeyboard(giftDraft) }).catch(() => { });
    }
    if (state === "GIFT_SET_CHANNEL") {
      var channelInput = text.trim();
      if (channelInput === "-") {
        await setConfig("gift_code_channel_id", "");
        await setConfig("gift_code_channel_title", "Not set");
        await setConfig("gift_code_notify_enabled", false);
      } else {
        try {
          var giftChannel = await ctx.api.getChat(channelInput);
          if (giftChannel.type !== "channel" && giftChannel.type !== "group" && giftChannel.type !== "supergroup") throw new Error("Choose a Telegram channel or group.");
          var giftBotInfo = await ctx.api.getMe();
          var giftBotMember = await ctx.api.getChatMember(giftChannel.id, giftBotInfo.id);
          if (!giftBotMember || (giftBotMember.status !== "administrator" && giftBotMember.status !== "creator")) throw new Error("Make the bot an administrator in that channel/group first.");
          await setConfig("gift_code_channel_id", String(giftChannel.id));
          await setConfig("gift_code_channel_title", giftChannel.title || giftChannel.username || String(giftChannel.id));
        } catch (giftChannelError) {
          await ctx.reply("❌ " + escapeHtml(giftChannelError.message || "Could not access channel."), { parse_mode: "HTML" }).catch(() => { });
          return true;
        }
      }
      delete userState[userId];
      var giftSettingsNow = await getGiftSettings();
      return ctx.reply("📢 <b>Gift proof channel updated</b>\n\nChannel: " + escapeHtml(giftSettingsNow.channelTitle || "Not set") + " (<code>" + escapeHtml(giftSettingsNow.channelId || "None") + "</code>)\nNotifications: " + (giftSettingsNow.notifyEnabled ? "ON" : "OFF"), { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "gc_channel", style: "primary" }]] } }).catch(() => { });
    }
    if (state === "AUTO_REFER_DRAFT_TARGET") {
      var draftTarget = global.taskCreation && global.taskCreation[userId];
      if (!draftTarget || draftTarget.verifyMode !== "auto_refer") { delete userState[userId]; await ctx.reply("❌ Draft expired.").catch(() => { }); return true; }
      var normalizedDraftTarget = normalizeTaskTargetBot(text);
      if (!normalizedDraftTarget) { await ctx.reply("❌ Invalid bot username. Send @username or a t.me link.").catch(() => { }); return true; }
      draftTarget.targetBot = normalizedDraftTarget;
      delete userState[userId];
      await renderCreateTaskPanel(ctx);
      return true;
    }
    if (state === "AUTO_REFER_DRAFT_KEYWORDS") {
      var draftKeywords = global.taskCreation && global.taskCreation[userId];
      if (!draftKeywords || draftKeywords.verifyMode !== "auto_refer") { delete userState[userId]; await ctx.reply("❌ Draft expired.").catch(() => { }); return true; }
      draftKeywords.keywords = parseTaskKeywords(text);
      delete userState[userId];
      await renderCreateTaskPanel(ctx);
      return true;
    }
    if (state.indexOf("AUTO_REFER_SET_TARGET_") === 0) {
      var targetTaskId = state.replace("AUTO_REFER_SET_TARGET_", "");
      var normalizedTarget = normalizeTaskTargetBot(text);
      if (!normalizedTarget) { await ctx.reply("❌ Invalid bot username. Send @username or a t.me link.").catch(() => { }); return true; }
      await Task.updateOne({ taskId: targetTaskId, verifyMode: "auto_refer" }, { targetBot: normalizedTarget });
      delete userState[userId];
      await ctx.reply("✅ Target bot updated to @" + normalizedTarget, { reply_markup: { inline_keyboard: [[{ text: "Back to Auto Refer Settings", callback_data: "auto_refer_settings_" + targetTaskId, style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state.indexOf("AUTO_REFER_SET_KEYWORDS_") === 0) {
      var keywordTaskId = state.replace("AUTO_REFER_SET_KEYWORDS_", "");
      var parsedKeywords = parseTaskKeywords(text);
      await Task.updateOne({ taskId: keywordTaskId, verifyMode: "auto_refer" }, { keywords: parsedKeywords });
      delete userState[userId];
      await ctx.reply("✅ Keywords updated: " + escapeHtml(formatTaskKeywords(parsedKeywords)), { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back to Task Edit", callback_data: "task_edit_" + keywordTaskId, style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state.indexOf("TASK_EDIT_DESC_") === 0) {
      var descriptionTaskId = state.replace("TASK_EDIT_DESC_", "");
      await Task.updateOne({ taskId: descriptionTaskId }, { description: text.trim().slice(0, 2000) });
      delete userState[userId];
      await ctx.reply("✅ Description updated.", { reply_markup: { inline_keyboard: [[{ text: "Back to Task", callback_data: "view_task_" + descriptionTaskId, style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "TASK_FIELD_NAME") {
      delete userState[userId];
      var temp = global.taskCreation && global.taskCreation[userId];
      if (!temp) { await ctx.reply("❌ Session expired", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { }); return true; }
      temp.title = text.trim();
      await ctx.reply("✅ Task Name: " + text.trim(), { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "TASK_FIELD_REWARD") {
      delete userState[userId];
      var amtR = parseFloat(text);
      if (!Number.isFinite(amtR) || amtR <= 0) { await ctx.reply("❌ Invalid amount!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { }); return true; }
      var tempR = global.taskCreation && global.taskCreation[userId];
      if (!tempR) { await ctx.reply("❌ Session expired", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { }); return true; }
      tempR.reward = amtR;
      await ctx.reply("✅ Reward: " + RUPEE + amtR, { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "TASK_FIELD_BULK_THRESHOLD") {
      var tempBulk = global.taskCreation && global.taskCreation[userId];
      var threshold = Number(text.trim());
      if (!tempBulk) { delete userState[userId]; await ctx.reply("❌ Session expired").catch(() => { }); return true; }
      if (!Number.isInteger(threshold) || threshold < 0) { await ctx.reply("❌ Send a whole number (0 or greater). Try again."); return true; }
      if (threshold === 0) {
        tempBulk.bulkEnabled = false; tempBulk.bulkThreshold = 0; tempBulk.bulkReward = 0; delete userState[userId];
        await ctx.reply("✅ Bulk Rate turned off.", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { });
        return true;
      }
      tempBulk.bulkThreshold = threshold;
      userState[userId] = "TASK_FIELD_BULK_REWARD";
      await ctx.reply("Now send the higher reward amount in INR. It must be greater than the normal reward (" + RUPEE + Number(tempBulk.reward || 0).toFixed(2) + "). This rate starts from approved completion number " + threshold + ".");
      return true;
    }
    if (state === "TASK_FIELD_BULK_REWARD") {
      var tempBulkReward = global.taskCreation && global.taskCreation[userId];
      var bulkAmount = Number(text.trim());
      if (!tempBulkReward) { delete userState[userId]; await ctx.reply("❌ Session expired").catch(() => { }); return true; }
      if (!Number.isFinite(bulkAmount) || bulkAmount <= Number(tempBulkReward.reward || 0)) { await ctx.reply("❌ Bulk Rate must be a valid amount greater than the normal reward. Try again."); return true; }
      tempBulkReward.bulkReward = bulkAmount;
      delete userState[userId];
      await ctx.reply("✅ Bulk Rate: " + RUPEE + bulkAmount.toFixed(2) + " from completion #" + tempBulkReward.bulkThreshold + ".", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "TASK_FIELD_LINK") {
      delete userState[userId];
      var link = text.trim();
      if (link.indexOf("http") !== 0) { await ctx.reply("❌ Invalid link!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { }); return true; }
      var tempL = global.taskCreation && global.taskCreation[userId];
      if (!tempL) { await ctx.reply("❌ Session expired", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { }); return true; }
      tempL.link = link;
      await ctx.reply("✅ Link: " + link, { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "TASK_FIELD_DESC") {
      delete userState[userId];
      var tempD = global.taskCreation && global.taskCreation[userId];
      if (!tempD) { await ctx.reply("❌ Session expired", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { }); return true; }
      tempD.description = text.trim();
      await ctx.reply("✅ Description: " + text.trim(), { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "TASK_FIELD_CUSTOM_TIME") {
      delete userState[userId];
      var minutes = parseInt(text.trim(), 10);
      if (isNaN(minutes) || minutes <= 0) { await ctx.reply("❌ Invalid!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { }); return true; }
      var tempT = global.taskCreation && global.taskCreation[userId];
      if (!tempT) { await ctx.reply("❌ Session expired", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { }); return true; }
      tempT.expiryMinutes = minutes;
      await ctx.reply("✅ Time Limit: " + formatMinutes(minutes), { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "task_create_start", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state.indexOf("TASK_EDIT_TITLE_") === 0) { var t1 = state.replace("TASK_EDIT_TITLE_", ""); delete userState[userId]; await Task.updateOne({ taskId: t1 }, { title: text }); await ctx.reply("✅ Title updated!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "view_task_" + t1, style: "primary" }]] } }).catch(() => { }); return true; }
    if (state.indexOf("TASK_EDIT_REWARD_") === 0) { var t2 = state.replace("TASK_EDIT_REWARD_", ""); delete userState[userId]; var ar = parseFloat(text); if (isNaN(ar) || ar <= 0) { await ctx.reply("❌ Invalid!").catch(() => { }); return true; } await Task.updateOne({ taskId: t2 }, { reward: ar }); await ctx.reply("✅ Reward updated!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "view_task_" + t2, style: "primary" }]] } }).catch(() => { }); return true; }
    if (state.indexOf("TASK_EDIT_LINK_") === 0) { var t3 = state.replace("TASK_EDIT_LINK_", ""); delete userState[userId]; await Task.updateOne({ taskId: t3 }, { link: text }); await ctx.reply("✅ Link updated!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "view_task_" + t3, style: "primary" }]] } }).catch(() => { }); return true; }
    if (state.indexOf("TASK_EDIT_CHANNEL_") === 0) { var t4 = state.replace("TASK_EDIT_CHANNEL_", ""); delete userState[userId]; await Task.updateOne({ taskId: t4 }, { alertChannel: text }); await ctx.reply("✅ Alert Channel updated!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "view_task_" + t4, style: "primary" }]] } }).catch(() => { }); return true; }
    if (state === "WAITING_TASK_ALERT_CHANNEL") {
      delete userState[userId];
      var channelId = text.trim();
      if (channelId.indexOf("@") !== 0 && !/^-?\d+$/.test(channelId)) { await ctx.reply("❌ Invalid Channel!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_tasks_manager", style: "primary" }]] } }).catch(() => { }); return true; }
      try {
        await ctx.api.getChat(channelId);
        var botInfo = await ctx.api.getMe();
        var botMember = await ctx.api.getChatMember(channelId, botInfo.id);
        if (["administrator", "creator"].indexOf(botMember.status) < 0) { await ctx.reply("❌ Bot must be admin in channel!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_tasks_manager", style: "primary" }]] } }).catch(() => { }); return true; }
      } catch (e) { await ctx.reply("❌ Cannot access channel!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_tasks_manager", style: "primary" }]] } }).catch(() => { }); return true; }
      await setConfig("default_task_alert_channel", channelId);
      await ctx.reply("✅ Task Alert Channel set!\n\n📢 <code>" + channelId + "</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_tasks_manager", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "TASK_SEARCH") {
      delete userState[userId];
      var query = text.trim();
      var task = await Task.findOne({ $or: [{ taskId: query }, { title: { $regex: new RegExp("^" + query + "$", "i") } }, { title: { $regex: new RegExp(query, "i") } }] }).lean();
      if (!task) { await ctx.reply("❌ Task Not Found!", { reply_markup: { inline_keyboard: [[{ text: "Try Again", callback_data: "adm_search_task", style: "primary" }], [{ text: "Back", callback_data: "adm_tasks_manager", style: "primary" }]] } }).catch(() => { }); return true; }
      var bodyT = "Task ID: " + task.taskId + "\nName: " + task.title + "\nReward: " + RUPEE + task.reward + "\nLink: " + task.link + "\nStatus: " + (task.isActive !== false ? "🟢 ON" : "🔴 OFF");
      await ctx.reply("<b>Task Found!</b>\n\n<blockquote>" + bodyT + "</blockquote>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "View", callback_data: "view_task_" + task.taskId, style: "primary" }, { text: "Delete", callback_data: "del_task_" + task.taskId, style: "danger" }], [{ text: "Back", callback_data: "adm_tasks_manager", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "WAITING_REDEEM_CODES") { delete userState[userId]; await saveCodes(text, "redeem", ctx); return true; }
    if (state === "WAITING_AMAZON_CODES") { delete userState[userId]; await saveCodes(text, "amazon", ctx); return true; }
    if (state === "LIVEFUND_WAIT_AMOUNT") {
      delete userState[userId];
      var amtL = parseFloat(text);
      if (isNaN(amtL) || amtL < 0) { await ctx.reply("❌ Invalid amount!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "status_live_fund", style: "primary" }]] } }).catch(() => { }); return true; }
      await LiveFund.findOneAndUpdate({ key: "main_fund" }, { totalFund: amtL, usedFund: 0, updatedAt: new Date() }, { upsert: true });
      await ctx.reply("✅ Fund Set: " + RUPEE + amtL, { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "status_live_fund", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state.indexOf("CH_EDIT_LINK_") === 0) {
      var chId = state.replace("CH_EDIT_LINK_", "");
      delete userState[userId];
      var newLink = text.trim();
      if (newLink.indexOf("http") !== 0) { await ctx.reply("❌ Invalid link!").catch(() => { }); return true; }
      await Channel.updateOne({ channelId: chId }, { inviteLink: newLink });
      await ctx.reply("✅ Updated!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_manage_channels", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state.indexOf("SL_EDIT_") === 0) {
      var id = state.replace("SL_EDIT_", "");
      delete userState[userId];
      var parts6 = text.split("|").map(function(p) { return p.trim(); });
      if (parts6.length !== 2) { await ctx.reply("❌ Format: <code>Name | Link</code>", { parse_mode: "HTML" }).catch(() => { }); return true; }
      await SocialLink.findByIdAndUpdate(id, { name: parts6[0], link: parts6[1] });
      await ctx.reply("✅ Updated!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_manage_channels", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "EDIT_WELCOME_TEXT") { delete userState[userId]; var hw = entitiesToHtml(text, ctx.message.entities || []); await setConfig("balance_welcome_text", hw); await ctx.reply("✅ Welcome Message Updated!\n\n" + hw, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_edit_balance_text", style: "primary" }]] } }).catch(() => { }); return true; }
    if (state === "EDIT_FOOTER_TEXT") { delete userState[userId]; var hf = entitiesToHtml(text, ctx.message.entities || []); await setConfig("balance_footer_text", hf); await ctx.reply("✅ Footer Updated!\n\n❝ " + hf + " ❞", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_edit_balance_text", style: "primary" }]] } }).catch(() => { }); return true; }
    if (state === "EDIT_START_TITLE") { delete userState[userId]; var hst = entitiesToHtml(text, ctx.message.entities || []); await setConfig("start_title_text", hst); await ctx.reply("✅ Title Updated!\n\n" + hst, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_start_edit", style: "primary" }]] } }).catch(() => { }); return true; }
    if (state === "EDIT_START_LINK_PREFIX") { delete userState[userId]; var hsp = entitiesToHtml(text, ctx.message.entities || []); await setConfig("start_link_prefix", hsp); await ctx.reply("✅ Link Prefix Updated!", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_start_edit", style: "primary" }]] } }).catch(() => { }); return true; }
    if (state === "EDIT_START_LINK_CLICKABLE") { delete userState[userId]; var hsc = entitiesToHtml(text, ctx.message.entities || []); await setConfig("start_link_clickable", hsc); await ctx.reply("✅ Clickable Text Updated!", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_start_edit", style: "primary" }]] } }).catch(() => { }); return true; }
    if (state === "EDIT_START_URL") { delete userState[userId]; var inpu = text.trim(); if (!inpu) { await ctx.reply("❌ Invalid!").catch(() => { }); return true; } await setConfig("welcome_channel_link", inpu); var l = convertOwnerLink(inpu); await ctx.reply("✅ Link URL Updated!\n\n🔗 " + l, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_start_edit", style: "primary" }]] } }).catch(() => { }); return true; }
    if (state === "SUPPORT_SET") { delete userState[userId]; var input6 = text.trim(); if (!isValidTelegramID(input6)) { await ctx.reply("❌ INVALID INPUT!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_support", style: "primary" }]] } }).catch(() => { }); return true; } await setConfig("support_username", input6); var l2 = convertOwnerLink(input6); await ctx.reply("✅ Customer Support Set!\n\n🔗 " + l2, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_support", style: "primary" }]] } }).catch(() => { }); return true; }
    if (state === "GW_WAIT_NAME_V2") {
      var gwName3 = text.toUpperCase().replace(/\s+/g, "_");
      if (gwName3.length < 2) { await ctx.reply("❌ Name too short!").catch(() => { }); return true; }
      var existing = await Gateway.findOne({ name: gwName3 });
      if (existing) { delete userState[userId]; await ctx.reply("❌ Gateway already exists!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_gateway_list", style: "primary" }]] } }).catch(() => { }); return true; }
      userState[userId] = "GW_WAIT_URL_V2_" + gwName3;
      await ctx.reply("✅ Name: <b>" + gwName3 + "</b>\n\n🔗 Paste Your Gateway URL:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_gateway_list", style: "danger" }]] } }).catch(() => { });
      return true;
    }
    if (state.indexOf("GW_WAIT_URL_V2_") === 0) {
      var gwName4 = state.replace("GW_WAIT_URL_V2_", "");
      if (text.indexOf("http://") !== 0 && text.indexOf("https://") !== 0) { await ctx.reply("❌ URL must start with http", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_gateway_list", style: "primary" }]] } }).catch(() => { }); return true; }
      delete userState[userId];
      await Gateway.create({ name: gwName4, url: text.trim(), url_template: text.trim(), isActive: true, minAmount: 0, maxAmount: 0, taxPercent: 0, taxSlabs: [], createdBy: userId });
      await logAdminAction(userId, ctx.from.first_name || "Admin", "Gateway Added", gwName4, 0, null);
      await ctx.reply("✅ Gateway Created!\n\n📛 " + gwName4 + "\n🟢 ON", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_gateway_list", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state.indexOf("GW_EDIT_URL_") === 0) {
      var gwn = state.replace("GW_EDIT_URL_", "");
      delete userState[userId];
      if (text.indexOf("http") !== 0) { await ctx.reply("❌ Invalid URL!").catch(() => { }); return true; }
      await Gateway.findOneAndUpdate({ name: gwn }, { url: text.trim(), url_template: text.trim(), updatedAt: new Date() });
      await ctx.reply("✅ Gateway Updated!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "gw_view_" + gwn, style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state.indexOf("GW_MIN_") === 0) { var gwm = state.replace("GW_MIN_", ""); delete userState[userId]; var am = parseFloat(text); if (isNaN(am) || am < 0) { await ctx.reply("❌ Invalid!").catch(() => { }); return true; } await Gateway.updateOne({ name: gwm }, { minAmount: am, updatedAt: new Date() }); await ctx.reply("✅ Min: " + RUPEE + am, { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "gw_edit_" + gwm, style: "primary" }]] } }).catch(() => { }); return true; }
    if (state.indexOf("GW_MAX_") === 0) { var gwx = state.replace("GW_MAX_", ""); delete userState[userId]; var ax = parseFloat(text); if (isNaN(ax) || ax < 0) { await ctx.reply("❌ Invalid!").catch(() => { }); return true; } await Gateway.updateOne({ name: gwx }, { maxAmount: ax, updatedAt: new Date() }); await ctx.reply("✅ Max: " + RUPEE + ax, { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "gw_edit_" + gwx, style: "primary" }]] } }).catch(() => { }); return true; }
    if (state.indexOf("GW_PAYOUT_") === 0) {
      var gwp = state.replace("GW_PAYOUT_", "");
      delete userState[userId];
      try { await ctx.api.getChat(text.trim()); } catch (e) { await ctx.reply("❌ Cannot access channel!").catch(() => { }); return true; }
      await Gateway.updateOne({ name: gwp }, { payoutChannel: text.trim(), updatedAt: new Date() });
      await ctx.reply("✅ Payout Channel set!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "gw_view_" + gwp, style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "ADD_CHANNEL_WAIT") {
      delete userState[userId];
      var chId2 = text.trim();
      if (chId2.indexOf("@") !== 0 && !/^-?\d+$/.test(chId2)) { await ctx.reply("❌ Invalid Channel ID!").catch(() => { }); return true; }
      var existingCh = await Channel.findOne({ channelId: chId2 });
      if (existingCh) { await ctx.reply("❌ Channel already added!").catch(() => { }); return true; }
      try {
        var chatInfo = await ctx.api.getChat(chId2);
        var botInfo2 = await ctx.api.getMe();
        var botMember2 = await ctx.api.getChatMember(chId2, botInfo2.id);
        if (["administrator", "creator"].indexOf(botMember2.status) < 0) { await ctx.reply("❌ Bot must be admin in channel!").catch(() => { }); return true; }
        var inviteLink = "";
        try { if (chatInfo.invite_link) inviteLink = chatInfo.invite_link; else { var link = await ctx.api.createChatInviteLink(chId2, { name: "Auto", creates_join_request: false }); inviteLink = link.invite_link; } } catch (e) { }
        var maxOrder = await Channel.findOne({}).sort({ order: -1 }).lean();
        var newOrder = (maxOrder ? maxOrder.order : 0) + 1;
        await Channel.create({ channelId: chId2, inviteLink: inviteLink || ("https://t.me/" + chId2.replace("@", "")), displayName: chatInfo.title || chId2, isActive: true, isHidden: false, order: newOrder });
        await ctx.reply("✅ Added Successfully!\n\n📢 " + (chatInfo.title || chId2), { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_manage_channels", style: "primary" }]] } }).catch(() => { });
      } catch (e) { await ctx.reply("❌ Cannot access channel! " + e.message).catch(() => { }); return true; }
      return true;
    }
    if (state === "SET_PAYOUT_CHANNEL") {
      delete userState[userId];
      var pcId = text.trim();
      if (pcId.indexOf("@") !== 0 && !/^-?\d+$/.test(pcId)) { await ctx.reply("❌ Invalid!").catch(() => { }); return true; }
      try {
        await ctx.api.getChat(pcId);
        var bInfo = await ctx.api.getMe();
        var bMem = await ctx.api.getChatMember(pcId, bInfo.id);
        if (["administrator", "creator"].indexOf(bMem.status) < 0) { await ctx.reply("❌ Bot must be admin!").catch(() => { }); return true; }
      } catch (e) { await ctx.reply("❌ Cannot access: " + e.message).catch(() => { }); return true; }
      await setConfig("payout_channel", pcId);
      await ctx.reply("✅ Successfully Set!\n\n📢 Payout Channel:\n<code>" + pcId + "</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_manage_channels", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "ADD_SOCIAL_LINK") {
      delete userState[userId];
      var parts7 = text.split("|").map(function(p) { return p.trim(); });
      if (parts7.length !== 2) { await ctx.reply("❌ Format: <code>Name | Link</code>", { parse_mode: "HTML" }).catch(() => { }); return true; }
      await SocialLink.create({ name: parts7[0], link: parts7[1] });
      await ctx.reply("✅ Added!\n\n🔗 " + parts7[0], { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "adm_manage_channels", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state.indexOf("WDPOL_DAILY_") === 0) {
      var dailyKey = decodeWithdrawalPolicyKey(state.slice("WDPOL_DAILY_".length));
      var dailyCount = Number(String(text).trim());
      if (!dailyKey || !Number.isInteger(dailyCount) || dailyCount < 0 || dailyCount > 10000) {
        await ctx.reply("❌ Send a whole number from 0 to 10000. Use 0 to turn the daily limit OFF.").catch(() => { });
        return true;
      }
      await WithdrawSettings.updateOne({ method: dailyKey }, { $set: { dailyWithdrawalLimit: dailyCount, updatedAt: new Date() } }, { upsert: true, setDefaultsOnInsert: true });
      delete userState[userId];
      await logAdminAction(userId, ctx.from.first_name || "Admin", "Withdrawal Daily Limit Set", dailyKey + " -> " + (dailyCount > 0 ? dailyCount + "/day" : "OFF"), 0, null);
      await ctx.reply("✅ Daily withdrawal limit " + (dailyCount > 0 ? "set to " + dailyCount + " requests per user per IST day" : "turned OFF") + ".", { reply_markup: { inline_keyboard: [[getWithdrawalPolicyBackTarget(dailyKey)]] } }).catch(() => { });
      return true;
    }
    if (state.indexOf("WDPOL_GAP_") === 0) {
      var gapKey = decodeWithdrawalPolicyKey(state.slice("WDPOL_GAP_".length));
      var gapHours = Number(String(text).trim());
      if (!gapKey || !Number.isFinite(gapHours) || gapHours < 0 || gapHours > 8760) {
        await ctx.reply("❌ Send a number of hours from 0 to 8760. Use 0 to turn this gap OFF.").catch(() => { });
        return true;
      }
      var gapMinutes = gapHours > 0 ? Math.max(1, Math.round(gapHours * 60)) : 0;
      await WithdrawSettings.updateOne({ method: gapKey }, { $set: { withdrawalCooldownMinutes: gapMinutes, updatedAt: new Date() } }, { upsert: true, setDefaultsOnInsert: true });
      delete userState[userId];
      await logAdminAction(userId, ctx.from.first_name || "Admin", "Withdrawal Gap Set", gapKey + " -> " + (gapMinutes > 0 ? gapHours + " hours" : "OFF"), 0, null);
      await ctx.reply("✅ Withdrawal gap " + (gapMinutes > 0 ? "set to " + formatWithdrawalWait(gapMinutes) : "turned OFF") + ".", { reply_markup: { inline_keyboard: [[getWithdrawalPolicyBackTarget(gapKey)]] } }).catch(() => { });
      return true;
    }
    if (state.indexOf("ADMWD_MIN_") === 0) { var m1 = state.replace("ADMWD_MIN_", ""); delete userState[userId]; var av = parseFloat(text); if (isNaN(av) || av < 0) { await ctx.reply("❌ Invalid!").catch(() => { }); return true; } var ss = await WithdrawSettings.findOne({ method: m1 }); if (!ss) ss = await WithdrawSettings.create({ method: m1, isActive: false }); ss.minAmount = av; ss.updatedAt = new Date(); await ss.save(); await ctx.reply("✅ Min: " + RUPEE + av, { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admwd_edit_" + m1, style: "primary" }]] } }).catch(() => { }); return true; }
    if (state.indexOf("ADMWD_MAX_") === 0) { var m2 = state.replace("ADMWD_MAX_", ""); delete userState[userId]; var av2 = parseFloat(text); if (isNaN(av2) || av2 < 0) { await ctx.reply("❌ Invalid!").catch(() => { }); return true; } var ss2 = await WithdrawSettings.findOne({ method: m2 }); if (!ss2) ss2 = await WithdrawSettings.create({ method: m2, isActive: false }); ss2.maxAmount = av2; ss2.updatedAt = new Date(); await ss2.save(); await ctx.reply("✅ Max: " + RUPEE + av2, { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "admwd_edit_" + m2, style: "primary" }]] } }).catch(() => { }); return true; }
    if (state.indexOf("UADD_WAIT_") === 0) {
      var tidA = parseInt(state.replace("UADD_WAIT_", ""), 10);
      delete userState[userId];
      var avA = parseFloat(text);
      if (isNaN(avA) || avA <= 0) { await ctx.reply("❌ Invalid!").catch(() => { }); return true; }
      var tuA = await User.findOne({ userId: tidA });
      if (!tuA) { await ctx.reply("❌ User not found!").catch(() => { }); return true; }
      tuA.balance += avA;
      await tuA.save();
      await logBalanceHistory(tidA, "Admin Added Balance", avA);
      try { await ctx.api.sendMessage(tidA, "💰 Admin Gave You A Increase In Balance By " + avA).catch(() => { }); } catch (e) { }
      await ctx.reply("✅ Added " + RUPEE + avA + ". New: " + formatBalance(tuA.balance), { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "user_detail_" + tidA, style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state.indexOf("UREM_WAIT_") === 0) {
      var tidB = parseInt(state.replace("UREM_WAIT_", ""), 10);
      delete userState[userId];
      var avB = parseFloat(text);
      if (isNaN(avB) || avB <= 0) { await ctx.reply("❌ Invalid!").catch(() => { }); return true; }
      var tuB = await User.findOne({ userId: tidB });
      if (!tuB) { await ctx.reply("❌ User not found!").catch(() => { }); return true; }
      tuB.balance -= avB;
      await tuB.save();
      await logBalanceHistory(tidB, "Admin Removed Balance", -avB);
      try { await ctx.api.sendMessage(tidB, "💰 Admin Gave You A Decrease In Balance By " + avB).catch(() => { }); } catch (e) { }
      await ctx.reply("✅ Removed " + RUPEE + avB + ". New: " + formatBalance(tuB.balance), { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "user_detail_" + tidB, style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state.indexOf("UMSG_WAIT_") === 0) {
      var tidC = parseInt(state.replace("UMSG_WAIT_", ""), 10);
      delete userState[userId];
      try { await ctx.api.sendMessage(tidC, "📨 <b>Message from Admin</b>\n\n" + text, { parse_mode: "HTML" }).catch(() => { }); await ctx.reply("✅ Sent to " + tidC, { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "user_detail_" + tidC, style: "primary" }]] } }).catch(() => { }); }
      catch (e) { await ctx.reply("❌ Failed: " + e.message).catch(() => { }); }
      return true;
    }
    if (state === "AUTO_UPI_SIMPLE_NAME") {
      var nameA = text.trim().toUpperCase();
      if (nameA.length < 2) { await ctx.reply("❌ Name too short!").catch(() => { }); return true; }
      var existsA = await AutoUpi.findOne({ name: nameA });
      if (existsA) { await ctx.reply("❌ Auto UPI already exists!").catch(() => { }); return true; }
      userState[userId] = "AUTO_UPI_SIMPLE_URL_" + nameA;
      await ctx.reply("📝 <b>Simple Model</b>\n\n✅ Name: <b>" + nameA + "</b>\n\nStep 2 of 2\n\n📝 Send API URL:\n\nExample:\n<code>https://api.cashfree.com/payout</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "adm_auto_upi", style: "danger" }]] } }).catch(() => { });
      return true;
    }
    if (state.indexOf("AUTO_UPI_SIMPLE_URL_") === 0) {
      var nameB = state.replace("AUTO_UPI_SIMPLE_URL_", "");
      delete userState[userId];
      if (text.indexOf("http") !== 0) { await ctx.reply("❌ Invalid URL!").catch(() => { }); return true; }
      var gwIdA = "AUTO" + Date.now().toString().slice(-8);
      await AutoUpi.create({ gatewayId: gwIdA, name: nameB, apiUrl: text.trim(), method: "GET", status: "active", minAmount: 0, maxAmount: 0, taxPercent: 0, taxSlabs: [] });
      await ctx.reply("✅ <b>Auto UPI Added!</b>\n\n🌐 " + nameB + "\n🟢 ON\nMethod: GET\n\nURL:\n<code>" + text.trim() + "</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "View", callback_data: "auto_upi_view_" + gwIdA, style: "primary" }], [{ text: "Back", callback_data: "adm_auto_upi", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state === "AUTO_UPI_ADVANCED_INPUT") {
      delete userState[userId];
      var partsA = text.trim().split("::").map(function(p) { return p.trim(); });
      var nameC, methodA, urlA, apiKeyA = "";
      if (partsA.length === 4) { nameC = partsA[0].toUpperCase(); methodA = partsA[1].toUpperCase(); urlA = partsA[2]; apiKeyA = partsA[3]; }
      else if (partsA.length === 3) { nameC = partsA[0].toUpperCase(); methodA = partsA[1].toUpperCase(); urlA = partsA[2]; }
      else if (partsA.length === 2) { nameC = partsA[0].toUpperCase(); methodA = "GET"; urlA = partsA[1]; }
      else { await ctx.reply("❌ Invalid format!\nUse: <code>NAME::METHOD::URL::TOKEN</code>", { parse_mode: "HTML" }).catch(() => { }); return true; }
      if (!nameC || nameC.length < 2) { await ctx.reply("❌ Name too short!").catch(() => { }); return true; }
      if (["GET", "POST"].indexOf(methodA) < 0) methodA = "GET";
      if (urlA.indexOf("http") !== 0) { await ctx.reply("❌ Invalid URL!").catch(() => { }); return true; }
      var existsC = await AutoUpi.findOne({ name: nameC });
      if (existsC) { await ctx.reply("❌ Already exists!").catch(() => { }); return true; }
      var gwIdB = "AUTO" + Date.now().toString().slice(-8);
      await AutoUpi.create({ gatewayId: gwIdB, name: nameC, apiUrl: urlA, method: methodA, apiKey: apiKeyA, status: "active", minAmount: 0, maxAmount: 0, taxPercent: 0, taxSlabs: [] });
      await ctx.reply("✅ <b>Auto UPI Added!</b>\n\n🌐 " + nameC + "\n🟢 ON\nMethod: " + methodA + "\n" + (apiKeyA ? ("🔑 Token: <code>" + apiKeyA.substring(0, 8) + "...</code>\n") : "") + "\nURL:\n<code>" + urlA + "</code>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "View", callback_data: "auto_upi_view_" + gwIdB, style: "primary" }], [{ text: "Back", callback_data: "adm_auto_upi", style: "primary" }]] } }).catch(() => { });
      return true;
    }
    if (state.indexOf("AUTO_UPI_EDIT_NAME_") === 0) { var gId = state.replace("AUTO_UPI_EDIT_NAME_", ""); delete userState[userId]; var nn = text.trim().toUpperCase(); if (nn.length < 2) { await ctx.reply("❌ Too short!").catch(() => { }); return true; } await AutoUpi.updateOne({ gatewayId: gId }, { name: nn }); await ctx.reply("✅ Name updated: " + nn, { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "auto_upi_view_" + gId, style: "primary" }]] } }).catch(() => { }); return true; }
    if (state.indexOf("AUTO_UPI_EDIT_URL_") === 0) { var gId2 = state.replace("AUTO_UPI_EDIT_URL_", ""); delete userState[userId]; if (text.indexOf("http") !== 0) { await ctx.reply("❌ Invalid URL!").catch(() => { }); return true; } await AutoUpi.updateOne({ gatewayId: gId2 }, { apiUrl: text.trim() }); await ctx.reply("✅ URL updated", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "auto_upi_view_" + gId2, style: "primary" }]] } }).catch(() => { }); return true; }
    if (state.indexOf("AUTO_UPI_MIN_") === 0) { var gId3 = state.replace("AUTO_UPI_MIN_", ""); delete userState[userId]; var am3 = parseFloat(text); if (isNaN(am3) || am3 < 0) { await ctx.reply("❌ Invalid!").catch(() => { }); return true; } await AutoUpi.updateOne({ gatewayId: gId3 }, { minAmount: am3 }); await ctx.reply("✅ Min: " + RUPEE + am3, { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "auto_upi_edit_" + gId3, style: "primary" }]] } }).catch(() => { }); return true; }
    if (state.indexOf("AUTO_UPI_MAX_") === 0) { var gId4 = state.replace("AUTO_UPI_MAX_", ""); delete userState[userId]; var am4 = parseFloat(text); if (isNaN(am4) || am4 < 0) { await ctx.reply("❌ Invalid!").catch(() => { }); return true; } await AutoUpi.updateOne({ gatewayId: gId4 }, { maxAmount: am4 }); await ctx.reply("✅ Max: " + RUPEE + am4, { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "auto_upi_edit_" + gId4, style: "primary" }]] } }).catch(() => { }); return true; }
    if (state.indexOf("AUTO_UPI_PAYOUT_") === 0) {
      var gId5 = state.replace("AUTO_UPI_PAYOUT_", "");
      delete userState[userId];
      try { await ctx.api.getChat(text.trim()); } catch (e) { await ctx.reply("❌ Cannot access!").catch(() => { }); return true; }
      await AutoUpi.updateOne({ gatewayId: gId5 }, { payoutChannel: text.trim() });
      await ctx.reply("✅ Payout Channel set!", { reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "auto_upi_view_" + gId5, style: "primary" }]] } }).catch(() => { });
      return true;
    }
    return true;
  } catch (e) { console.error("handleAdminTextInput error:", e.message); return true; }
}

bot.on("message:photo", async (ctx, next) => {
  var userId = ctx.from.id;
  var state = userState[userId];
  if (state && state.indexOf("DEPOSIT_PROOF_") === 0) {
    if (!(await getAddFundEnabled())) { delete userState[userId]; return ctx.reply("Deposits are currently disabled."); }
    var proofParts = state.slice("DEPOSIT_PROOF_".length).split("_");
    var amount = Number(proofParts.shift()); var utr = proofParts.join("_");
    if (!Number.isFinite(amount) || !utr) { delete userState[userId]; return ctx.reply("Deposit session expired. Start again from Balance."); }
    var duplicate = await UPIPayment.findOne({ utr: utr, status: { $in: ["Pending", "Approved"] } }).lean();
    if (duplicate) { delete userState[userId]; return ctx.reply("This UTR has already been submitted."); }
    var orderId = "DEP" + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 1000);
    var photoId = ctx.message.photo[ctx.message.photo.length - 1].file_id;
    var user = await User.findOne({ userId: userId }).lean();
    var upiId = String(await getConfig("auto_upi_id", "") || "");
    await UPIPayment.create({ orderId: orderId, userId: userId, amount: amount, utr: utr, upiId: upiId, status: "Pending", source: "bot", proofFileId: photoId });
    await AddFund.create({ requestId: orderId, orderId: orderId, userId: userId, userName: (user && user.firstName) || ctx.from.first_name || "User", amount: amount, method: "UPI", proofFileId: photoId, utr: utr, status: "Pending" });
    delete userState[userId];
    await ctx.reply("✅ Deposit request submitted for admin approval.\nRequest: <code>" + orderId + "</code>", { parse_mode: "HTML" });
    var tax = Math.max(0, Number(await getConfig("deposit_tax_percent", 0)) || 0);
    var credit = Math.round(amount * (1 - tax / 100) * 100) / 100;
    var caption = "💳 <b>Deposit approval required</b>\n\n<b>User:</b> " + escapeHtml((user && user.firstName) || ctx.from.first_name || "User") + "\n<b>ID:</b> <code>" + userId + "</code>\n<b>Paid:</b> " + RUPEE + amount.toFixed(2) + "\n<b>Tax:</b> " + tax + "%\n<b>Credit on approval:</b> " + RUPEE + credit.toFixed(2) + "\n<b>UTR:</b> <code>" + escapeHtml(utr) + "</code>\n<b>Request:</b> <code>" + orderId + "</code>";
    var actions = { inline_keyboard: [[{ text: "✅ Approve", callback_data: "upi_app_" + orderId, style: "success" }, { text: "❌ Reject", callback_data: "upi_rej_" + orderId, style: "danger" }, { text: "Reject + reason", callback_data: "upi_reason_" + orderId, style: "danger" }]] };
    var notified = false; var mode = await getConfig("deposit_notify_mode", "admins");
    if (mode === "channel") {
      var channel = await getConfig("deposit_notify_channel", "");
      if (channel) notified = !!(await ctx.api.sendPhoto(channel, photoId, { caption: caption, parse_mode: "HTML", reply_markup: actions }).catch(() => null));
    }
    if (!notified) {
      var ids = new Set([Number(await getConfig("owner_id", MAIN_OWNER_ID)), Number(MAIN_OWNER_ID)]);
      var activeAdmins = await BotAdmin.find({ isActive: true }).select("userId").lean();
      activeAdmins.forEach(function(a) { ids.add(Number(a.userId)); });
      for (var adminId of ids) if (Number.isFinite(adminId) && adminId > 0) await ctx.api.sendPhoto(adminId, photoId, { caption: caption, parse_mode: "HTML", reply_markup: actions }).catch(() => { });
    }
    return;
  }
  var isWaitingTaskPhoto = state && state.indexOf("WAITING_TASK_PHOTO_") === 0;
  var isUnifiedTaskSubmit = state && state.indexOf("TASK_SUBMIT_") === 0;
  if (isWaitingTaskPhoto || isUnifiedTaskSubmit) {
    var taskId = isUnifiedTaskSubmit ? state.slice("TASK_SUBMIT_".length) : state.slice("WAITING_TASK_PHOTO_".length);
    var task = await Task.findOne({ taskId: taskId, isActive: { $ne: false }, isComplete: true });
    if (!task) { delete userState[userId]; return ctx.reply("Task not found!").catch(() => { }); }
    if (task.verifyMode === "auto_refer") { delete userState[userId]; return ctx.reply("This is an Auto Refer task. Use its Verify button.").catch(() => { }); }
    if (task.expiresAt && new Date(task.expiresAt) <= new Date()) { delete userState[userId]; return ctx.reply("Task expired!").catch(() => { }); }
    var photo = ctx.message.photo[ctx.message.photo.length - 1];
    var submissionId = crypto.randomBytes(4).toString("hex").toUpperCase() + Date.now().toString(36).toUpperCase();
    var user = await getUser(userId);
    var userName = user.firstName || ctx.from.first_name || "User";
    var createdSubmission = await createTaskSubmissionRecord({ submissionId: submissionId, userId: userId, userName: userName, username: String(ctx.from.username || user.username || "").replace(/^@/, ""), taskId: task.taskId, taskTitle: task.title, reward: task.reward, photoFileId: photo.file_id, status: "Pending" }, task, normalizeTaskProofKey(photo.file_id, "photo"));
    if (!createdSubmission) { delete userState[userId]; return ctx.reply("This screenshot was already submitted for this task.").catch(() => { }); }
    delete userState[userId];
    await ctx.reply("Task Submitted!\n\nTask: " + escapeHtml(task.title) + "\nReward: " + taskRewardDisplay(task) + "\n\n🕐 Wait for admin approval.", { parse_mode: "HTML", reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
    var alertChannel = task.alertChannel && task.alertChannel !== "Not Set" ? task.alertChannel : await getConfig("default_task_alert_channel", "Not Set");
    var reviewTarget = alertChannel && alertChannel !== "Not Set" ? alertChannel : await getConfig("owner_id", MAIN_OWNER_ID);
    if (reviewTarget) {
      var userLink = '<a href="tg://user?id=' + userId + '">' + escapeHtml(userName) + " (" + userId + ")</a>";
      var caption = "<b>Task screenshot submitted for review</b>\n\nSubmission ID: <code>" + escapeHtml(submissionId) + "</code>\nUser: " + userLink + "\nUsername: " + (ctx.from.username ? "@" + escapeHtml(ctx.from.username) : "Not set") + "\nUser ID: <code>" + userId + "</code>\nTask: " + escapeHtml(task.title) + "\nTask ID: <code>" + escapeHtml(task.taskId) + "</code>\nReward: " + taskRewardDisplay(task);
      var kb = taskReviewKeyboard(submissionId, true, "", userId);
      try { await ctx.api.sendPhoto(reviewTarget, photo.file_id, { caption: caption, parse_mode: "HTML", reply_markup: kb }).catch(() => { }); } catch (e) { }
    }
    return;
  }
  if (state === "BROADCAST_WAIT_MSG" && (await isAdmin(userId))) {
    var photo2 = ctx.message.photo[ctx.message.photo.length - 1];
    var caption2 = ctx.message.caption || "";
    var htmlCaption = entitiesToHtml(caption2, ctx.message.caption_entities || []);
    global.broadcastCache = global.broadcastCache || {};
    global.broadcastCache[userId] = { type: "photo", fileId: photo2.file_id, caption: htmlCaption, mode: "direct", buttonRows: null, fromChatId: ctx.chat.id, fromMessageId: ctx.message.message_id };
    delete userState[userId];
    return renderBroadcastConfirm(ctx, global.broadcastCache[userId]);
  }
  if (state === "BROADCAST_TO_CHANNELS" && (await isAdmin(userId))) {
    var photo3 = ctx.message.photo[ctx.message.photo.length - 1];
    var caption3 = ctx.message.caption || "";
    var channels = await Channel.find({ isActive: true }).lean();
    var sent = 0, failed = 0;
    for (var ci = 0; ci < channels.length; ci++) {
      try { await ctx.api.sendPhoto(channels[ci].channelId, photo3.file_id, { caption: caption3 }).catch(function() { throw new Error("x"); }); sent++; } catch (e) { failed++; }
    }
    delete userState[userId];
    return ctx.reply("<b>Broadcast Complete!</b>\n\n<blockquote>✅ Sent: " + sent + "\n❌ Failed: " + failed + "</blockquote>", { parse_mode: "HTML" }).catch(() => { });
  }
  return sendUnknownCommand(ctx);
});

bot.on("message:video", async (ctx, next) => {
  var userId = ctx.from.id;
  var state = userState[userId];
  if (state === "BROADCAST_WAIT_MSG" && (await isAdmin(userId))) {
    var video = ctx.message.video;
    var caption = ctx.message.caption || "";
    var htmlCaption = entitiesToHtml(caption, ctx.message.caption_entities || []);
    global.broadcastCache = global.broadcastCache || {};
    global.broadcastCache[userId] = { type: "video", fileId: video.file_id, caption: htmlCaption, mode: "direct", buttonRows: null, fromChatId: ctx.chat.id, fromMessageId: ctx.message.message_id };
    delete userState[userId];
    return renderBroadcastConfirm(ctx, global.broadcastCache[userId]);
  }
  return sendUnknownCommand(ctx);
});

bot.on("message:audio", async (ctx, next) => {
  var userId = ctx.from.id;
  var state = userState[userId];
  if (state === "BROADCAST_WAIT_MSG" && (await isAdmin(userId))) {
    var audio = ctx.message.audio;
    var caption = ctx.message.caption || "";
    var htmlCaption = entitiesToHtml(caption, ctx.message.caption_entities || []);
    global.broadcastCache = global.broadcastCache || {};
    global.broadcastCache[userId] = { type: "audio", fileId: audio.file_id, caption: htmlCaption, mode: "direct", buttonRows: null, fromChatId: ctx.chat.id, fromMessageId: ctx.message.message_id };
    delete userState[userId];
    return renderBroadcastConfirm(ctx, global.broadcastCache[userId]);
  }
  return sendUnknownCommand(ctx);
});

bot.on("message:document", async (ctx, next) => {
  var userId = ctx.from.id;
  var state = userState[userId];
  if (state === "BROADCAST_WAIT_MSG" && (await isAdmin(userId))) {
    var doc = ctx.message.document;
    var caption = ctx.message.caption || "";
    var htmlCaption = entitiesToHtml(caption, ctx.message.caption_entities || []);
    global.broadcastCache = global.broadcastCache || {};
    global.broadcastCache[userId] = { type: "document", fileId: doc.file_id, caption: htmlCaption, mode: "direct", buttonRows: null, fromChatId: ctx.chat.id, fromMessageId: ctx.message.message_id };
    delete userState[userId];
    return renderBroadcastConfirm(ctx, global.broadcastCache[userId]);
  }
  return sendUnknownCommand(ctx);
});

bot.on("message:sticker", async (ctx, next) => {
  var userId = ctx.from.id;
  var state = userState[userId];
  if (state === "BROADCAST_WAIT_MSG" && (await isAdmin(userId))) {
    var sticker = ctx.message.sticker;
    global.broadcastCache = global.broadcastCache || {};
    global.broadcastCache[userId] = { type: "sticker", fileId: sticker.file_id, mode: "direct", buttonRows: null, fromChatId: ctx.chat.id, fromMessageId: ctx.message.message_id };
    delete userState[userId];
    return renderBroadcastConfirm(ctx, global.broadcastCache[userId]);
  }
  return sendUnknownCommand(ctx);
});

bot.on("message:voice", async (ctx, next) => {
  var userId = ctx.from.id;
  var state = userState[userId];
  if (state === "BROADCAST_WAIT_MSG" && (await isAdmin(userId))) {
    var voice = ctx.message.voice;
    global.broadcastCache = global.broadcastCache || {};
    global.broadcastCache[userId] = { type: "voice", fileId: voice.file_id, mode: "direct", buttonRows: null, fromChatId: ctx.chat.id, fromMessageId: ctx.message.message_id };
    delete userState[userId];
    return renderBroadcastConfirm(ctx, global.broadcastCache[userId]);
  }
  return sendUnknownCommand(ctx);
});

bot.on("message:animation", async (ctx, next) => {
  var userId = ctx.from.id;
  var state = userState[userId];
  if (state === "BROADCAST_WAIT_MSG" && (await isAdmin(userId))) {
    var anim = ctx.message.animation;
    var caption = ctx.message.caption || "";
    var htmlCaption = entitiesToHtml(caption, ctx.message.caption_entities || []);
    global.broadcastCache = global.broadcastCache || {};
    global.broadcastCache[userId] = { type: "animation", fileId: anim.file_id, caption: htmlCaption, mode: "direct", buttonRows: null, fromChatId: ctx.chat.id, fromMessageId: ctx.message.message_id };
    delete userState[userId];
    return renderBroadcastConfirm(ctx, global.broadcastCache[userId]);
  }
  return sendUnknownCommand(ctx);
});

bot.on("message:users_shared", async (ctx) => {
  var userId = ctx.from.id;
  var state = userState[userId];
  if (state !== "QP_WAIT_INPUT") return;
  var shared = ctx.message.users_shared;
  if (!shared || !shared.users || shared.users.length === 0) return;
  var targetId = shared.users[0].user_id;
  var dbUser = await User.findOne({ userId: targetId }).lean();
  if (!dbUser) return ctx.reply("User not found in bot!\n\nAsk them to start the bot.", { parse_mode: "HTML" }).catch(() => { });
  if (targetId === userId) return ctx.reply("❌ Cannot pay yourself", { parse_mode: "HTML" }).catch(() => { });
  userState[userId] = "QP_AMOUNT_" + targetId;
  var bodyText = "Name: " + (dbUser.firstName || "User") + "\nUser ID: " + targetId + "\nUsername: " + (dbUser.username ? "@" + dbUser.username : "None");
  await ctx.reply("<b>User Selected</b>\n\n<blockquote>" + bodyText + "</blockquote>\n\nEnter Amount:", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel ❌", callback_data: "qp_cancel", style: "danger" }]] } }).catch(() => { });
});

bot.on("message", async (ctx, next) => {
  var userId = ctx.from.id;
  var state = userState[userId];
  if (state === "BROADCAST_WAIT_MSG" && (await isAdmin(userId))) {
    var msg = ctx.message;
    var isForwarded = msg.forward_origin || msg.forward_from || msg.forward_from_chat || msg.forward_sender_name;
    if (isForwarded) {
      global.broadcastCache = global.broadcastCache || {};
      global.broadcastCache[userId] = { type: "forward", mode: "forward", buttonRows: null, fromChatId: ctx.chat.id, fromMessageId: msg.message_id };
      delete userState[userId];
      return renderBroadcastConfirm(ctx, global.broadcastCache[userId]);
    }
  }
  var isTaskReferState = state && (state.indexOf("TASK_REFER_") === 0 || state.indexOf("TASK_SUBMIT_") === 0);
  if (!isTaskReferState) return next();
  var msg2 = ctx.message;
  var taskId = state.indexOf("TASK_SUBMIT_") === 0 ? state.slice("TASK_SUBMIT_".length) : state.slice("TASK_REFER_".length);
  var task = await Task.findOne({ taskId: taskId });
  if (!task) { delete userState[userId]; return ctx.reply("❌ Task not found").catch(() => { }); }
  var isForwarded2 = msg2.forward_origin || msg2.forward_from || msg2.forward_from_chat || msg2.forward_sender_name;
  var typedAutoRefer = task.verifyMode === "auto_refer" && typeof msg2.text === "string" && msg2.text.trim().length > 0;
  if (!isForwarded2 && !typedAutoRefer) return next();
  delete userState[userId];
  if (task.expiresAt && new Date(task.expiresAt) <= new Date()) return ctx.reply("❌ Task expired!").catch(() => { });
  var referValue = "";
  var forwardedContent = String(msg2.text || msg2.caption || "").trim();
  if (isForwarded2 && forwardedContent) referValue = forwardedContent.slice(0, 500);
  else if (msg2.forward_origin) {
    if (msg2.forward_origin.type === "channel") referValue = "Channel: " + (msg2.forward_origin.chat.title || msg2.forward_origin.chat.username || msg2.forward_origin.chat.id);
    else if (msg2.forward_origin.type === "user") referValue = "User: " + (msg2.forward_origin.sender_user.first_name || msg2.forward_origin.sender_user.id);
    else if (msg2.forward_origin.type === "hidden_user") referValue = "Hidden: " + msg2.forward_origin.sender_user_name;
  } else if (msg2.forward_from_chat) referValue = "Channel: " + (msg2.forward_from_chat.title || msg2.forward_from_chat.username || msg2.forward_from_chat.id);
  else if (msg2.forward_from) referValue = "User: " + (msg2.forward_from.first_name || msg2.forward_from.id);
  else if (msg2.forward_sender_name) referValue = "Sender: " + msg2.forward_sender_name;
  if (typedAutoRefer) referValue = "Auto Refer: " + msg2.text.trim().slice(0, 500);
  if (!referValue) referValue = "Forwarded message";
  if (task.verifyMode !== "auto_refer") return submitTaskReferValue(ctx, taskId, referValue);
  var submissionId = Math.floor(100000 + Math.random() * 900000).toString();
  var user = await getUser(userId);
  var createdSubmission = await createTaskSubmissionRecord({ submissionId: submissionId, userId: userId, userName: user.firstName || "User", username: String(ctx.from.username || user.username || "").replace(/^@/, ""), taskId: task.taskId, taskTitle: task.title, reward: task.reward, photoFileId: "REFER: " + referValue, status: "Pending" }, task, normalizeTaskProofKey(referValue, "referral"));
  if (!createdSubmission) return ctx.reply("❌ This ID or referral was already submitted for this task. Send a new one.").catch(() => { });
  var alertChannel = await getMiniAppTaskAlertTarget(task);
  if (alertChannel) {
    var forwardedMsgId = null;
    try { var fwd = await ctx.api.forwardMessage(alertChannel, ctx.chat.id, ctx.message.message_id); forwardedMsgId = fwd.message_id; } catch (e) { }
    var userLink = '<a href="tg://user?id=' + userId + '">' + escapeHtml(user.firstName || "User") + " (" + userId + ")</a>";
    var caption = "<b>Task referral submitted for review</b>\n\nSubmission ID: <code>" + escapeHtml(submissionId) + "</code>\nUser: " + userLink + "\nUsername: " + (ctx.from.username ? "@" + escapeHtml(ctx.from.username) : "Not set") + "\nUser ID: <code>" + userId + "</code>\nTask: " + escapeHtml(task.title) + "\nTask ID: <code>" + escapeHtml(task.taskId) + "</code>\nReward: " + taskRewardDisplay(task) + "\nReferral: <code>" + escapeHtml(referValue) + "</code>";
    var kb = taskReviewKeyboard(submissionId, false, "", userId);
    var sendOpts = { parse_mode: "HTML", reply_markup: kb };
    if (forwardedMsgId) sendOpts.reply_parameters = { message_id: forwardedMsgId };
    try { await ctx.api.sendMessage(alertChannel, caption, sendOpts).catch(() => { }); } catch (e) { }
  }
  return ctx.reply("Task Submitted!\n\nTask: " + task.title + "\nReward: " + RUPEE + task.reward + "\n\nWait for admin approval.", { parse_mode: "HTML", reply_markup: await buildKeyboardFromLayout(userId) }).catch(() => { });
});

bot.callbackQuery(/^do_task_/, async (ctx) => {
  var userId = ctx.from.id;
  var taskId = ctx.callbackQuery.data.replace("do_task_", "");
  var task = await Task.findOne({ taskId: taskId });
  if (!task) return ctx.answerCallbackQuery({ text: "Task not found", show_alert: true }).catch(() => { });
  if (task.expiresAt && new Date(task.expiresAt) <= new Date()) { await ctx.answerCallbackQuery({ text: "Task expired", show_alert: true }).catch(() => { }); return ctx.editMessageText("<b>Task Expired</b>", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back", callback_data: "back_to_tasks", style: "primary" }]] } }).catch(() => { }); }
  await ctx.answerCallbackQuery().catch(() => { });
  var autoRefer = task.verifyMode === "auto_refer";
  var userApprovedCount = await TaskSubmission.countDocuments({ taskId: task.taskId, userId: userId, status: "Approved" });
  var bulkProgress = Number(task.bulkThreshold || 0) > 0 && Number(task.bulkReward || 0) > Number(task.reward || 0)
    ? "\nApproved: " + userApprovedCount + "/" + Number(task.bulkThreshold) + (userApprovedCount < Number(task.bulkThreshold) ? " (" + (Number(task.bulkThreshold) - userApprovedCount) + " more needed for Bulk Rate)" : " (Bulk Rate active)")
    : "\nApproved: " + userApprovedCount + " times";
  var bodyText = "Task Name: " + escapeHtml(task.title) + "\nReward: " + taskRewardDisplay(task) + bulkProgress + "\n" + (autoRefer ? ("Verification: Auto Refer Verify\nTarget Bot: @" + escapeHtml(task.targetBot || "Not Set") + "\nKeywords: " + escapeHtml(formatTaskKeywords(task.keywords)) + "\nAfter tapping Verify, forward the original result from the target bot to this task's verification group/channel.") : ("Link: " + escapeHtml(task.link)));
  var taskButtons = [];
  if (autoRefer) {
    var startUrl = task.button && task.button.url ? task.button.url : task.link;
    taskButtons.push([{ text: (task.button && task.button.text) || "Start Bot", url: startUrl }]);
    taskButtons.push([{ text: "✅ Verify", callback_data: "task_verify_" + taskId, style: "success" }]);
  } else {
    taskButtons.push([{ text: "Task Link", url: task.link, style: "primary" }]);
    taskButtons.push([{ text: "Task Submit", callback_data: "task_submit_" + taskId, style: "success" }]);
  }
  taskButtons.push([{ text: "Back", callback_data: "back_to_tasks", style: "primary" }]);
  await ctx.editMessageText("<b>Task Details</b>\n\n<blockquote>" + bodyText + "</blockquote>", { parse_mode: "HTML", reply_markup: { inline_keyboard: taskButtons } }).catch(() => { });
});

bot.callbackQuery(/^task_verify_(.+)$/, async (ctx) => {
  var taskId = ctx.match[1];
  var task = await Task.findOne({ taskId: taskId, isComplete: true }).lean();
  if (!task || task.verifyMode !== "auto_refer") return ctx.answerCallbackQuery({ text: "Auto Refer task not found.", show_alert: true }).catch(() => { });
  if (task.isActive === false) return ctx.answerCallbackQuery({ text: "This task is not active.", show_alert: true }).catch(() => { });
  if (task.expiresAt && new Date(task.expiresAt) <= new Date()) return ctx.answerCallbackQuery({ text: "This task has expired.", show_alert: true }).catch(() => { });
  return ctx.answerCallbackQuery({ text: "Direct verification is not connected to the target bot yet.", show_alert: true }).catch(() => { });
});

bot.callbackQuery("back_to_tasks", async (ctx) => {
  ctx.answerCallbackQuery().catch(() => { });
  return renderTaskList(ctx);
});

bot.callbackQuery("canc_task", async (ctx) => {
  delete userState[ctx.from.id];
  ctx.answerCallbackQuery({ text: "Cancelled" }).catch(() => { });
  await ctx.editMessageText("Cancelled", { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Back to Tasks", callback_data: "back_to_tasks", style: "primary" }]] } }).catch(() => { });
});

bot.callbackQuery(/^task_submit_(.+)$/, async (ctx) => {
  var userId = ctx.from.id;
  var taskId = ctx.match[1];
  var task = await Task.findOne({ taskId: taskId, isActive: { $ne: false }, isComplete: true });
  if (!task) return ctx.answerCallbackQuery({ text: "Task not found", show_alert: true }).catch(() => { });
  if (task.verifyMode === "auto_refer") return ctx.answerCallbackQuery({ text: "Use the Verify button for this task.", show_alert: true }).catch(() => { });
  if (task.expiresAt && new Date(task.expiresAt) <= new Date()) return ctx.answerCallbackQuery({ text: "Task expired", show_alert: true }).catch(() => { });
  userState[userId] = "TASK_SUBMIT_" + taskId;
  await ctx.answerCallbackQuery().catch(() => { });
  await ctx.editMessageText("<b>Submit Task</b>\n\nSend your task screenshot, or send/forward a referral link or ID. For multiple referral IDs, send one numeric ID per line (up to 20).\n\nTask: " + escapeHtml(task.title) + "\nReward: " + taskRewardDisplay(task), { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "canc_task", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^task_upload_/, async (ctx) => {
  var userId = ctx.from.id;
  var taskId = ctx.callbackQuery.data.replace("task_upload_", "");
  var task = await Task.findOne({ taskId: taskId });
  if (!task) return ctx.answerCallbackQuery({ text: "Task not found", show_alert: true }).catch(() => { });
  if (task.verifyMode === "auto_refer") return ctx.answerCallbackQuery({ text: "This task uses Auto Refer Verify. Use the referral submission option.", show_alert: true }).catch(() => { });
  await ctx.answerCallbackQuery().catch(() => { });
  userState[userId] = "WAITING_TASK_PHOTO_" + taskId;
  await ctx.editMessageText("<b>Upload Screenshot</b>\n\nSend your task completion screenshot:\n\nTask: " + task.title + "\nReward: " + RUPEE + task.reward, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "canc_task", style: "danger" }]] } }).catch(() => { });
});

bot.callbackQuery(/^task_refer_/, async (ctx) => {
  var userId = ctx.from.id;
  var taskId = ctx.callbackQuery.data.replace("task_refer_", "");
  var task = await Task.findOne({ taskId: taskId });
  if (!task) return ctx.answerCallbackQuery({ text: "Task not found", show_alert: true }).catch(() => { });
  if (task.verifyMode === "auto_refer") return ctx.answerCallbackQuery({ text: "Use the Verify button for this task; no referral details are needed.", show_alert: true }).catch(() => { });
  await ctx.answerCallbackQuery().catch(() => { });
  userState[userId] = "TASK_REFER_" + taskId;
  var referPrompt = task.verifyMode === "auto_refer"
    ? "<b>Auto Refer Verify</b>\n\nOpen @" + escapeHtml(task.targetBot || "target bot") + " and complete the task. Then send the referral link, user ID, or number returned by that bot.\n\nKeyword filter: " + escapeHtml(formatTaskKeywords(task.keywords)) + "\n\nTask: " + escapeHtml(task.title) + "\nReward: " + RUPEE + task.reward
    : "<b>Send Refer Link / Number</b>\n\nSend a refer link or user ID. For multiple IDs, send one numeric ID per line (up to 20). An ID already submitted for this task cannot be reused.\n\nExamples:\n• https://t.me/yourlink\n• 9876543210\n• 9876543211\n9876543212\n\nTask: " + escapeHtml(task.title) + "\nReward: " + taskRewardDisplay(task);
  await ctx.editMessageText(referPrompt, { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "Cancel", callback_data: "canc_task", style: "danger" }]] } }).catch(() => { });
});

function normalizeTaskProofKey(value, kind) {
  var clean = String(value || "").trim().normalize("NFKC");
  if (!clean) return undefined;
  if (/^\d{5,15}$/.test(clean)) return "id:" + clean;
  if (kind === "photo") return "photo:" + clean;
  try {
    var parsed = new URL(/^https?:\/\//i.test(clean) ? clean : "https://" + clean);
    parsed.hash = "";
    parsed.hostname = parsed.hostname.toLowerCase();
    parsed.pathname = parsed.pathname.replace(/\/+$/, "").toLowerCase();
    return "url:" + parsed.toString().toLowerCase();
  } catch (e) {
    return "text:" + clean.replace(/\s+/g, " ").toLowerCase();
  }
}

function taskSubmissionRewardSnapshot(task) {
  return { bulkThreshold: Number(task.bulkThreshold || 0), bulkReward: Number(task.bulkReward || 0) };
}

function taskRewardDisplay(task) {
  var normal = Number(task && task.reward || 0);
  var threshold = Number(task && task.bulkThreshold || 0);
  var bulk = Number(task && task.bulkReward || 0);
  return RUPEE + normal.toFixed(2) + (threshold > 0 && bulk > normal ? " · Bulk " + RUPEE + bulk.toFixed(2) + " from #" + threshold : "");
}

async function createTaskReferralSubmissions(task, userId, userName, rawValue, username) {
  var lines = String(rawValue || "").trim().split(/\r?\n/).map(function(line) { return line.trim(); }).filter(Boolean);
  if (!lines.length) return { error: "empty" };
  var isMultiId = lines.length > 1 && lines.every(function(line) { return /^\d{5,15}$/.test(line); });
  if (lines.length > 1 && !isMultiId) return { error: "multiple_ids_only" };
  if (isMultiId && lines.length > 20) return { error: "too_many" };
  if (isMultiId && new Set(lines).size !== lines.length) return { error: "duplicate_in_batch" };
  var batchId = isMultiId ? "B" + Date.now().toString(36).toUpperCase() + crypto.randomBytes(3).toString("hex").toUpperCase() : "";
  var records = [], duplicates = 0;
  for (var i = 0; i < lines.length; i++) {
    var value = lines[i];
    var submissionId = crypto.randomBytes(4).toString("hex").toUpperCase() + Date.now().toString(36).toUpperCase();
    var record = await createTaskSubmissionRecord({
      submissionId: submissionId, userId: userId, userName: userName || "User", username: String(username || "").replace(/^@/, ""), taskId: task.taskId,
      taskTitle: task.title, reward: task.reward, photoFileId: "REFER: " + value, status: "Pending", batchId: batchId
    }, task, normalizeTaskProofKey(value, "referral"));
    if (record) records.push(record);
    else duplicates++;
  }
  return { records: records, batchId: batchId, duplicates: duplicates, requested: lines.length };
}

function taskProfileKeyboard(userId) {
  var id = String(userId || "");
  if (!/^\d+$/.test(id)) return { inline_keyboard: [] };
  return { inline_keyboard: [[{ text: "👤 View user profile", url: "tg://user?id=" + id }]] };
}

function taskReviewKeyboard(submissionId, hasScreenshot, batchId, userId) {
  var rows = [];
  if (batchId) {
    rows.push([{ text: "Approve all IDs", callback_data: "task_appbatch_" + submissionId, style: "success" }, { text: "Reject all IDs", callback_data: "task_rejbatch_" + submissionId, style: "danger" }]);
  } else {
    rows.push([{ text: "Approve ✅", callback_data: "task_app_" + submissionId, style: "success" }, { text: "Reject ❌", callback_data: "task_rej_" + submissionId, style: "danger" }]);
  }
  if (hasScreenshot) rows.push([{ text: "Approve Without Screenshot", callback_data: "task_app_nophoto_" + submissionId, style: "success" }]);
  if (userId) {
    rows.push([{ text: "Approve pending for this user/task", callback_data: "task_appall_" + submissionId, style: "success" }, { text: "Reject pending for this user/task", callback_data: "task_rejall_" + submissionId, style: "danger" }]);
    rows.push([{ text: "👤 View user profile", url: "tg://user?id=" + String(userId) }]);
  }
  return { inline_keyboard: rows };
}

var taskApprovalLocks = new Set();
async function approveTaskSubmission(submissionId, adminId, adminName) {
  var pending = await TaskSubmission.findOne({ submissionId: String(submissionId), status: "Pending" }).lean();
  if (!pending) return { error: "already_processed" };
  var lockKey = pending.taskId + ":" + pending.userId;
  if (taskApprovalLocks.has(lockKey)) return { error: "busy" };
  taskApprovalLocks.add(lockKey);
  try {
    var sub = await TaskSubmission.findOne({ submissionId: String(submissionId), status: "Pending" });
    if (!sub) return { error: "already_processed" };
    var task = await Task.findOne({ taskId: sub.taskId }).lean();
    var threshold = Number(sub.bulkThreshold || (task && task.bulkThreshold) || 0);
    var bulkReward = Number(sub.bulkReward || (task && task.bulkReward) || 0);
    var approvedBefore = await TaskSubmission.countDocuments({ taskId: sub.taskId, userId: sub.userId, status: "Approved" });
    var appliedReward = threshold > 0 && bulkReward > Number(sub.reward || 0) && approvedBefore + 1 >= threshold ? bulkReward : Number(sub.reward || 0);
    var claimed = await TaskSubmission.findOneAndUpdate(
      { submissionId: String(submissionId), status: "Pending" },
      { $set: { status: "Approved", reward: appliedReward, approvedCount: approvedBefore + 1, approvedBy: String(adminName || adminId || "Admin"), approvedAt: new Date() } },
      { new: true }
    );
    if (!claimed) return { error: "already_processed" };
    try {
      await getUser(claimed.userId);
      var creditedUser = await User.findOneAndUpdate({ userId: claimed.userId }, { $inc: { balance: appliedReward } }, { new: true });
      if (!creditedUser) throw new Error("Task submitter was not found");
    } catch (error) {
      await TaskSubmission.updateOne({ submissionId: String(submissionId), status: "Approved" }, { $set: { status: "Pending", reward: sub.reward, approvedCount: 0, approvedBy: "", approvedAt: null } }).catch(() => { });
      throw error;
    }
    await logBalanceHistory(claimed.userId, "Task Approved (" + claimed.taskTitle + ")", appliedReward).catch(function(error) { console.error("Task balance history failed:", error && error.message || error); });
    await Task.updateOne({ taskId: claimed.taskId }, { $addToSet: { completedUsers: claimed.userId } }).catch(function(error) { console.error("Task completion counter update failed:", error && error.message || error); });
    await logAdminAction(adminId, adminName || "Admin", "Task Approved", claimed.taskTitle, appliedReward, claimed.userId).catch(function(error) { console.error("Task admin log failed:", error && error.message || error); });
    await bot.api.sendMessage(claimed.userId, "<b>Task Approved!</b>\n\nTask: " + escapeHtml(claimed.taskTitle) + "\nApproved completion: " + (approvedBefore + 1) + "\nReward: " + RUPEE + appliedReward.toFixed(2), { parse_mode: "HTML" }).catch(() => { });
    return { submission: claimed, reward: appliedReward, approvedCount: approvedBefore + 1 };
  } finally {
    taskApprovalLocks.delete(lockKey);
  }
}

bot.callbackQuery(/^task_app_nophoto_(.+)$/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var subId = ctx.match[1];
  try {
    var result = await approveTaskSubmission(subId, ctx.from.id, ctx.from.first_name || "Admin");
    if (result.error) return ctx.answerCallbackQuery({ text: result.error === "busy" ? "Approval is processing; try again shortly." : "Already processed!", show_alert: true }).catch(() => { });
    await ctx.answerCallbackQuery({ text: "Approved without screenshot. Reward credited." }).catch(() => { });
    var msg = ctx.callbackQuery.message;
    var finalText = (msg.caption || msg.text || "") + "\n\n✅ APPROVED WITHOUT SCREENSHOT — " + RUPEE + result.reward.toFixed(2);
    if (msg.photo) await ctx.editMessageCaption({ caption: finalText, parse_mode: "HTML", reply_markup: taskProfileKeyboard(result.submission.userId) }).catch(() => { });
    else await ctx.editMessageText(finalText, { parse_mode: "HTML", reply_markup: taskProfileKeyboard(result.submission.userId) }).catch(() => { });
  } catch (error) {
    console.error("Task approval without screenshot failed:", error && error.message || error);
    await ctx.answerCallbackQuery({ text: "Approval failed. Please try again.", show_alert: true }).catch(() => { });
  }
});

bot.callbackQuery(/^task_appbatch_(.+)$/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var source = await TaskSubmission.findOne({ submissionId: ctx.match[1] }).lean();
  if (!source || !source.batchId) return ctx.answerCallbackQuery({ text: "Submission batch not found", show_alert: true }).catch(() => { });
  var pendingSubs = await TaskSubmission.find({ batchId: source.batchId, status: "Pending" }).sort({ createdAt: 1 }).limit(50).select("submissionId").lean();
  if (!pendingSubs.length) return ctx.answerCallbackQuery({ text: "No pending IDs in this submission", show_alert: true }).catch(() => { });
  var approved = 0, paid = 0;
  for (var pendingSub of pendingSubs) {
    try {
      var result = await approveTaskSubmission(pendingSub.submissionId, ctx.from.id, ctx.from.first_name || "Admin");
      if (!result.error) { approved += 1; paid += result.reward; }
    } catch (error) { console.error("Task ID batch approval failed:", error && error.message || error); }
  }
  var remaining = await TaskSubmission.countDocuments({ batchId: source.batchId, status: "Pending" });
  await ctx.answerCallbackQuery({ text: approved ? "Approved " + approved + " IDs · " + RUPEE + paid.toFixed(2) + " credited" : "Nothing was approved", show_alert: true }).catch(() => { });
  var msg = ctx.callbackQuery.message;
  var finalText = (msg.caption || msg.text || "") + "\n\n✅ Approved " + approved + " ID(s) in this submission batch. Total: " + RUPEE + paid.toFixed(2) + (remaining ? "\n" + remaining + " still pending; run the batch again." : "");
  var nextMarkup = remaining ? msg.reply_markup : taskProfileKeyboard(source.userId);
  if (msg.photo) await ctx.editMessageCaption({ caption: finalText, parse_mode: "HTML", reply_markup: nextMarkup }).catch(() => { });
  else await ctx.editMessageText(finalText, { parse_mode: "HTML", reply_markup: nextMarkup }).catch(() => { });
});

async function rejectTaskSubmissionSet(filter, adminId, adminName) {
  var pending = await TaskSubmission.find(Object.assign({}, filter, { status: "Pending" })).sort({ createdAt: 1 }).limit(50).lean();
  var rejected = [];
  for (var item of pending) {
    var claimed = await TaskSubmission.findOneAndUpdate({ submissionId: item.submissionId, status: "Pending" }, { $set: { status: "Rejected", approvedBy: String(adminName || adminId || "Admin"), approvedAt: new Date() } }, { new: true });
    if (claimed) rejected.push(claimed);
  }
  if (rejected.length) {
    var first = rejected[0];
    await logAdminAction(adminId, adminName || "Admin", "Task Submissions Rejected", first.taskTitle, 0, first.userId).catch(() => { });
    await bot.api.sendMessage(first.userId, "<b>Task submission rejected</b>\n\nTask: " + escapeHtml(first.taskTitle) + "\nRejected submissions: " + rejected.length, { parse_mode: "HTML" }).catch(() => { });
  }
  return { rejected: rejected.length, first: rejected[0] || null };
}

bot.callbackQuery(/^task_rejbatch_(.+)$/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var source = await TaskSubmission.findOne({ submissionId: ctx.match[1] }).lean();
  if (!source || !source.batchId) return ctx.answerCallbackQuery({ text: "Submission batch not found", show_alert: true }).catch(() => { });
  var result = await rejectTaskSubmissionSet({ batchId: source.batchId }, ctx.from.id, ctx.from.first_name || "Admin");
  if (!result.rejected) return ctx.answerCallbackQuery({ text: "No pending IDs to reject", show_alert: true }).catch(() => { });
  var remaining = await TaskSubmission.countDocuments({ batchId: source.batchId, status: "Pending" });
  await ctx.answerCallbackQuery({ text: "Rejected " + result.rejected + " ID(s)", show_alert: true }).catch(() => { });
  var msg = ctx.callbackQuery.message;
  var finalText = (msg.caption || msg.text || "") + "\n\n❌ Rejected " + result.rejected + " ID(s) in this batch." + (remaining ? "\n" + remaining + " still pending; reject the batch again." : "");
  var markup = remaining ? msg.reply_markup : taskProfileKeyboard(source.userId);
  if (msg.photo) await ctx.editMessageCaption({ caption: finalText, parse_mode: "HTML", reply_markup: markup }).catch(() => { });
  else await ctx.editMessageText(finalText, { parse_mode: "HTML", reply_markup: markup }).catch(() => { });
});

bot.callbackQuery(/^task_rejall_(.+)$/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var source = await TaskSubmission.findOne({ submissionId: ctx.match[1] }).lean();
  if (!source) return ctx.answerCallbackQuery({ text: "Submission not found", show_alert: true }).catch(() => { });
  var filter = { taskId: source.taskId, userId: source.userId };
  var result = await rejectTaskSubmissionSet(filter, ctx.from.id, ctx.from.first_name || "Admin");
  if (!result.rejected) return ctx.answerCallbackQuery({ text: "No pending submissions to reject", show_alert: true }).catch(() => { });
  var remaining = await TaskSubmission.countDocuments(Object.assign({}, filter, { status: "Pending" }));
  await ctx.answerCallbackQuery({ text: "Rejected " + result.rejected + " submission(s)", show_alert: true }).catch(() => { });
  var msg = ctx.callbackQuery.message;
  var finalText = (msg.caption || msg.text || "") + "\n\n❌ Rejected " + result.rejected + " pending submission(s) for this user/task." + (remaining ? "\n" + remaining + " still pending; reject the batch again." : "");
  var markup = remaining ? msg.reply_markup : taskProfileKeyboard(source.userId);
  if (msg.photo) await ctx.editMessageCaption({ caption: finalText, parse_mode: "HTML", reply_markup: markup }).catch(() => { });
  else await ctx.editMessageText(finalText, { parse_mode: "HTML", reply_markup: markup }).catch(() => { });
});

bot.callbackQuery(/^task_appall_(.+)$/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var source = await TaskSubmission.findOne({ submissionId: ctx.match[1] }).lean();
  if (!source) return ctx.answerCallbackQuery({ text: "Submission not found", show_alert: true }).catch(() => { });
  var pendingSubs = await TaskSubmission.find({ taskId: source.taskId, userId: source.userId, status: "Pending" }).sort({ createdAt: 1 }).limit(50).select("submissionId").lean();
  if (!pendingSubs.length) return ctx.answerCallbackQuery({ text: "No pending submissions for this user/task", show_alert: true }).catch(() => { });
  var approved = 0, paid = 0;
  for (var pendingSub of pendingSubs) {
    try {
      var result = await approveTaskSubmission(pendingSub.submissionId, ctx.from.id, ctx.from.first_name || "Admin");
      if (!result.error) { approved += 1; paid += result.reward; }
    } catch (error) { console.error("Bulk task approval failed:", error && error.message || error); }
  }
  var remaining = await TaskSubmission.countDocuments({ taskId: source.taskId, userId: source.userId, status: "Pending" });
  await ctx.answerCallbackQuery({ text: approved ? "Approved " + approved + " submission(s) · " + RUPEE + paid.toFixed(2) + " credited" : "Nothing was approved", show_alert: true }).catch(() => { });
  var msg = ctx.callbackQuery.message;
  var finalText = (msg.caption || msg.text || "") + "\n\n✅ Bulk approved " + approved + " pending submission(s) for this user/task. Total: " + RUPEE + paid.toFixed(2) + (remaining ? "\n" + remaining + " still pending; run the batch again." : "");
  var nextMarkup = remaining ? msg.reply_markup : taskProfileKeyboard(source.userId);
  if (msg.photo) await ctx.editMessageCaption({ caption: finalText, parse_mode: "HTML", reply_markup: nextMarkup }).catch(() => { });
  else await ctx.editMessageText(finalText, { parse_mode: "HTML", reply_markup: nextMarkup }).catch(() => { });
});

bot.callbackQuery(/^task_app_([A-Za-z0-9-]+)$/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var subId = ctx.match[1];
  try {
    var result = await approveTaskSubmission(subId, ctx.from.id, ctx.from.first_name || "Admin");
    if (result.error) return ctx.answerCallbackQuery({ text: result.error === "busy" ? "Approval is processing; try again shortly." : "Already processed!", show_alert: true }).catch(() => { });
    await ctx.answerCallbackQuery({ text: "Approved · " + RUPEE + result.reward.toFixed(2) }).catch(() => { });
    var msg = ctx.callbackQuery.message;
    var finalText = (msg.caption || msg.text || "") + "\n\n✅ APPROVED — " + RUPEE + result.reward.toFixed(2);
    if (msg.photo) await ctx.editMessageCaption({ caption: finalText, parse_mode: "HTML", reply_markup: taskProfileKeyboard(result.submission.userId) }).catch(() => { });
    else await ctx.editMessageText(finalText, { parse_mode: "HTML", reply_markup: taskProfileKeyboard(result.submission.userId) }).catch(() => { });
  } catch (error) {
    console.error("Task approval failed:", error && error.message || error);
    await ctx.answerCallbackQuery({ text: "Approval failed. Please try again.", show_alert: true }).catch(() => { });
  }
});

bot.callbackQuery(/^task_rej_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var subId = ctx.callbackQuery.data.replace("task_rej_", "");
  var sub = await TaskSubmission.findOneAndUpdate({ submissionId: subId, status: "Pending" }, { $set: { status: "Rejected", approvedBy: (ctx.from.first_name || "Admin") + " (" + ctx.from.id + ")", approvedAt: new Date() } }, { new: true });
  if (!sub) return ctx.answerCallbackQuery({ text: "Already processed!", show_alert: true }).catch(() => { });
  await ctx.answerCallbackQuery({ text: "Rejected!" }).catch(() => { });
  var msg = ctx.callbackQuery.message;
  var finalText = (msg.caption || msg.text || "") + "\n\n❌ REJECTED";
  if (msg.photo) await ctx.editMessageCaption({ caption: finalText, parse_mode: "HTML", reply_markup: taskProfileKeyboard(sub.userId) }).catch(() => { });
  else await ctx.editMessageText(finalText, { parse_mode: "HTML", reply_markup: taskProfileKeyboard(sub.userId) }).catch(() => { });
  await ctx.api.sendMessage(sub.userId, "<b>Task Rejected</b>\n\nTask: " + escapeHtml(sub.taskTitle) + "\nSubmission ID: <code>" + escapeHtml(sub.submissionId) + "</code>\nReward: " + RUPEE + Number(sub.reward || 0).toFixed(2), { parse_mode: "HTML" }).catch(() => { });
});

bot.callbackQuery(/^upi_app_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var id = ctx.callbackQuery.data.replace("upi_app_", "");
  var paired = await AddFund.findOne({ requestId: id }).lean();
  if (paired && paired.status !== "Pending") return ctx.answerCallbackQuery({ text: "Already processed", show_alert: true }).catch(() => { });
  var payment = await UPIPayment.findOneAndUpdate({ orderId: id, status: "Pending" }, { $set: { status: "Approved", verifiedAt: new Date(), approvedBy: (ctx.from.first_name || "Admin") + " (" + ctx.from.id + ")" } }, { new: true });
  if (!payment) return ctx.answerCallbackQuery({ text: "Already processed", show_alert: true }).catch(() => { });
  await AddFund.updateOne({ requestId: id, status: "Pending" }, { $set: { status: "Approved", approvedBy: payment.approvedBy, approvedAt: new Date() } }).catch(() => { });
  var tax = Math.max(0, Number(await getConfig("deposit_tax_percent", 0)) || 0);
  var credit = Math.round(payment.amount * (1 - tax / 100) * 100) / 100;
  var user = await User.findOneAndUpdate({ userId: payment.userId }, { $inc: { balance: credit } }, { new: true });
  if (!user) { await UPIPayment.updateOne({ orderId: id, status: "Approved" }, { $set: { status: "Pending" } }); return ctx.answerCallbackQuery({ text: "User not found; approval rolled back", show_alert: true }).catch(() => { }); }
  await logBalanceHistory(payment.userId, "UPI Deposit Approved (" + id + ")", credit);
  await logAdminAction(ctx.from.id, ctx.from.first_name || "Admin", "Deposit Approved", id, credit, payment.userId);
  await ctx.answerCallbackQuery({ text: "✅ Approved" }).catch(() => { });
  await ctx.api.sendMessage(payment.userId, "✅ <b>Deposit approved</b>\n\nPaid: " + RUPEE + payment.amount.toFixed(2) + "\nTax: " + tax + "%\nCredited: " + RUPEE + credit.toFixed(2) + "\nNew balance: " + RUPEE + Number(user.balance).toFixed(2) + "\nUTR: <code>" + escapeHtml(payment.utr) + "</code>", { parse_mode: "HTML" }).catch(() => { });
  await ctx.editMessageCaption((ctx.callbackQuery.message.caption || "") + "\n\n✅ APPROVED", { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } }).catch(async () => { await ctx.editMessageText("✅ <b>Approved</b> — " + RUPEE + credit.toFixed(2), { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } }).catch(() => { }); });
});

bot.callbackQuery(/^upi_rej_/, async (ctx) => {
  if (!(await isAdmin(ctx.from.id))) return ctx.answerCallbackQuery({ text: "Unauthorized", show_alert: true }).catch(() => { });
  var id = ctx.callbackQuery.data.replace("upi_rej_", "");
  var paired = await AddFund.findOne({ requestId: id }).lean();
  if (paired && paired.status !== "Pending") return ctx.answerCallbackQuery({ text: "Already processed", show_alert: true }).catch(() => { });
  var payment = await UPIPayment.findOneAndUpdate({ orderId: id, status: "Pending" }, { $set: { status: "Rejected", approvedBy: (ctx.from.first_name || "Admin") + " (" + ctx.from.id + ")" } }, { new: true });
  if (!payment) return ctx.answerCallbackQuery({ text: "Already processed", show_alert: true }).catch(() => { });
  await AddFund.updateOne({ requestId: id, status: "Pending" }, { $set: { status: "Rejected", approvedBy: payment.approvedBy, approvedAt: new Date() } }).catch(() => { });
  await logAdminAction(ctx.from.id, ctx.from.first_name || "Admin", "Deposit Rejected", id, payment.amount, payment.userId);
  await ctx.answerCallbackQuery({ text: "❌ Rejected" }).catch(() => { });
  await ctx.api.sendMessage(payment.userId, "❌ <b>Deposit rejected</b>\n\nAmount: " + RUPEE + payment.amount.toFixed(2) + "\nUTR: <code>" + escapeHtml(payment.utr) + "</code>\nNo balance was credited.", { parse_mode: "HTML" }).catch(() => { });
  await ctx.editMessageCaption((ctx.callbackQuery.message.caption || "") + "\n\n❌ REJECTED", { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } }).catch(async () => { await ctx.editMessageText("❌ <b>Rejected</b> — " + RUPEE + payment.amount.toFixed(2), { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } }).catch(() => { }); });
});

app.get("/receipt/:id", async (req, res) => {
  try {
    var wd = await Withdrawal.findOne({ withdrawalId: req.params.id });
    if (!wd) return res.status(404).send("<h2 style='color:white;background:#111;text-align:center;padding:50px;'>Receipt not found!</h2>");
    var ownerId = await getConfig("owner_id", MAIN_OWNER_ID);
    var ownerName = await getConfig("owner_display_name", null);
    var ownerLink = await getConfig("owner_display_link", null);
    if (!ownerName) {
      var ownerUser = await User.findOne({ userId: ownerId });
      ownerName = ownerUser ? (ownerUser.firstName || "Owner") : "Owner";
    }
    if (!ownerLink) ownerLink = ownerId.toString();
    var finalOwnerLink = convertOwnerLink(ownerLink);
    var isSuccess = wd.status === "Approved";
    var isFailed = wd.status === "Rejected" || wd.status === "Failed";
    var statusTitle = isSuccess ? "TRANSFER COMPLETE" : (isFailed ? "TRANSFER FAILED" : "TRANSFER PENDING");
    var statusSubtitle = isSuccess ? "FUNDS CREDITED" : (isFailed ? "TRANSACTION REJECTED" : "PROCESSING PAYMENT");
    var accentColor = isSuccess ? "#00ffcc" : (isFailed ? "#ff4d4d" : "#ffa500");
    var iconSvg = isSuccess ? "&#10003;" : (isFailed ? "&#10005;" : "&#8943;");
    var displayTxn = wd.txnNumber && wd.txnNumber !== "" ? wd.txnNumber : wd.withdrawalId;
    var gatewayDisplay = wd.gatewayName && wd.gatewayName !== "" ? wd.gatewayName : (wd.isGateway ? "GATEWAY" : "MANUAL");
    var approvedBy = wd.approvedBy && wd.approvedBy !== "" ? wd.approvedBy : "-";
    var safeAmount = wd.amount.toFixed(2);
    var safeDetails = escapeHtml(wd.details).replace(/'/g, "\\'");
    var safeTxn = escapeHtml(displayTxn).replace(/'/g, "\\'");
    var html = "<!DOCTYPE html><html><head><meta charset=\"UTF-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1.0\"><title>Receipt #" + escapeHtml(wd.withdrawalId) + "</title><style>body{background:#0b0e14;color:#fff;font-family:'Segoe UI',sans-serif;margin:0;padding:20px;display:flex;align-items:center;justify-content:center;min-height:100vh;}.container{background:#151a21;border-radius:20px;padding:30px;max-width:420px;width:100%;text-align:center;border:1px solid #222c37;}.icon-box{width:70px;height:70px;background:rgba(0,255,204,0.1);border-radius:50%;display:flex;align-items:center;justify-content:center;margin:0 auto 20px;font-size:32px;color:" + accentColor + ";border:2px solid " + accentColor + ";}.title{font-size:20px;font-weight:bold;color:" + accentColor + ";letter-spacing:1px;}.subtitle{font-size:12px;color:#8a9ba8;margin:5px 0 25px;}.card-box{background:#1e2530;border-radius:15px;padding:20px;margin-bottom:20px;}.amount-label{font-size:11px;color:#8a9ba8;text-transform:uppercase;}.amount-val{font-size:32px;font-weight:bold;margin-top:8px;cursor:pointer;user-select:all;}.info-row{background:#151a21;border-radius:10px;padding:12px 15px;margin-top:10px;display:flex;justify-content:space-between;font-size:13px;gap:10px;}.info-title{color:#8a9ba8;flex-shrink:0;}.info-value{color:#fff;font-weight:500;text-align:right;word-break:break-all;cursor:pointer;user-select:all;}.info-value.mono{font-family:'Courier New',monospace;color:#00ffcc;font-size:12px;}.status-badge{display:inline-block;padding:4px 12px;border-radius:20px;font-size:11px;font-weight:600;margin-top:5px;}.status-pending{background:rgba(255,165,0,0.15);color:#ffa500;border:1px solid #ffa500;}.status-approved{background:rgba(0,255,204,0.15);color:#00ffcc;border:1px solid #00ffcc;}.status-rejected,.status-failed{background:rgba(255,77,77,0.15);color:#ff4d4d;border:1px solid #ff4d4d;}.close-btn{background:#2a3443;color:#fff;border:none;width:100%;padding:14px;border-radius:12px;font-size:14px;font-weight:bold;cursor:pointer;margin-top:15px;}.provider-footer{margin-top:22px;padding-top:18px;border-top:1px solid #222c37;text-align:center;}.provider-text{font-size:13px;color:#8a9ba8;}.provider-name{color:#00ffcc;font-weight:700;text-decoration:none;border-bottom:1px dashed #00ffcc;padding-bottom:2px;}</style></head><body><div class=\"container\"><div class=\"icon-box\">" + iconSvg + "</div><div class=\"title\">" + statusTitle + "</div><div class=\"subtitle\">" + statusSubtitle + "</div><div class=\"card-box\"><div class=\"amount-label\">WITHDRAWAL AMOUNT</div><div class=\"amount-val\" data-copy=\"" + safeAmount + "\">₹ " + safeAmount + "</div></div><div class=\"info-row\"><span class=\"info-title\">METHOD</span><span class=\"info-value\">" + escapeHtml(wd.method.toUpperCase()) + "</span></div><div class=\"info-row\"><span class=\"info-title\">DESTINATION</span><span class=\"info-value\" data-copy=\"" + safeDetails + "\">" + escapeHtml(wd.details) + "</span></div><div class=\"info-row\"><span class=\"info-title\">TXN ID</span><span class=\"info-value mono\" data-copy=\"" + safeTxn + "\">" + escapeHtml(displayTxn) + "</span></div><div class=\"info-row\"><span class=\"info-title\">REF NO</span><span class=\"info-value mono\">TXN" + escapeHtml(wd.withdrawalId) + "</span></div><div class=\"info-row\"><span class=\"info-title\">GATEWAY</span><span class=\"info-value\">" + escapeHtml(gatewayDisplay) + "</span></div><div class=\"info-row\"><span class=\"info-title\">APPROVED BY</span><span class=\"info-value\">" + escapeHtml(approvedBy) + "</span></div><div style=\"margin-top:15px;\"><span class=\"status-badge status-" + wd.status.toLowerCase() + "\">" + wd.status.toUpperCase() + "</span></div><button class=\"close-btn\" onclick=\"window.close()\">CLOSE & RETURN</button><div class=\"provider-footer\"><div class=\"provider-text\">Provided by <a href=\"" + finalOwnerLink + "\" class=\"provider-name\" target=\"_blank\">" + escapeHtml(ownerName) + "</a></div></div></div><script>document.querySelectorAll('[data-copy]').forEach(el => { el.addEventListener('click', () => { navigator.clipboard.writeText(el.dataset.copy).then(() => { let t = document.createElement('div'); t.textContent = '✅ Copied!'; t.style.cssText = 'position:fixed;bottom:20px;left:50%;transform:translateX(-50%);background:#00ffcc;color:#000;padding:10px 20px;border-radius:10px;font-weight:bold;z-index:9999;'; document.body.appendChild(t); setTimeout(() => t.remove(), 1500); }); }); });</script></body></html>";
    res.send(html);
  } catch (e) { res.status(500).send("Error"); }
});

app.get("/", (req, res) => res.send("Bot Server Live!"));
app.get("/health", (req, res) => res.json({ status: "ok", uptime: process.uptime() }));
// ============================================================
// 📱 MINI APP PAGES
// ============================================================
app.get("/miniapp", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.get("/miniapp/withdraw", (req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.get("/miniapp/addfund", (req, res) => res.sendFile(path.join(__dirname, "public", "addfund.html")));
app.get("/miniapp/gift", (req, res) => res.sendFile(path.join(__dirname, "public", "gift.html")));
app.get("/miniapp/verify", (req, res) => res.sendFile(path.join(__dirname, "public", "verify.html")));
app.get("/miniapp/task", (req, res) => res.sendFile(path.join(__dirname, "public", "task.html")));
app.get("/miniapp/pay", (req, res) => res.sendFile(path.join(__dirname, "public", "pay.html")));
app.get("/miniapp/profile", (req, res) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.sendFile(path.join(__dirname, "public", "profile.html"));
});
app.get("/miniapp/admin", (req, res) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.sendFile(path.join(__dirname, "public", "admin.html"));
});
app.get("/miniapp/history", (req, res) => res.sendFile(path.join(__dirname, "public", "history.html")));

// ============================================================
// 🔐 MINI APP AUTH — Telegram initData verification (HMAC-SHA256)
// The shared frontend script (public/miniapp.js) sends the signed
// initData on every API call. When present it is verified here and
// the user id it contains is trusted. Legacy callers without
// initData still work (plain-browser preview / older clients),
// unless MINIAPP_STRICT_AUTH=true is set in the environment.
// ============================================================
function verifyTelegramInitData(initData) {
  try {
    if (!initData || typeof initData !== "string") return null;
    var params = new URLSearchParams(initData);
    var hash = params.get("hash");
    if (!hash) return null;
    params.delete("hash");
    var pairs = [];
    params.forEach(function(value, key) { pairs.push(key + "=" + value); });
    pairs.sort();
    var dataCheckString = pairs.join("\n");
    var secretKey = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
    var computed = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
    var bufA = Buffer.from(computed, "utf8");
    var bufB = Buffer.from(hash, "utf8");
    if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) return null;
    var authDate = parseInt(params.get("auth_date") || "0", 10);
    if (authDate > 0 && (Date.now() / 1000 - authDate) > 86400) return null;
    var userJson = params.get("user");
    if (!userJson) return null;
    return JSON.parse(userJson);
  } catch (e) { return null; }
}

function getVerifiedUserId(req) {
  try {
    var raw = req.headers["x-telegram-init-data"];
    if (!raw) return null;
    var user = verifyTelegramInitData(raw);
    return user && user.id ? parseInt(user.id, 10) : null;
  } catch (e) { return null; }
}

function parseMiniAppUserId(value) {
  var n = parseInt(value, 10);
  return isNaN(n) || n <= 0 ? null : n;
}

// Returns false (and sends an error response) when the signed
// Telegram user does not match the claimed user id.
function assertMiniAppOwnership(req, res, claimedUserId) {
  if (req.headers["x-telegram-init-data"]) {
    var verifiedId = getVerifiedUserId(req);
    if (!verifiedId) { res.status(401).json({ success: false, error: "Invalid Telegram session" }); return false; }
    if (claimedUserId != null && verifiedId !== claimedUserId) { res.status(403).json({ success: false, error: "User mismatch" }); return false; }
  } else if (process.env.MINIAPP_STRICT_AUTH === "true") {
    res.status(401).json({ success: false, error: "Telegram session required" });
    return false;
  }
  return true;
}

async function resolveMiniAppAdminId(req) {
  try {
    if (req.headers["x-telegram-init-data"] && !getVerifiedUserId(req)) return null;
    var candidates = [];
    var verifiedId = getVerifiedUserId(req);
    if (verifiedId) candidates.push(verifiedId);
    var headerId = parseMiniAppUserId(req.headers["x-user-id"]);
    if (headerId) candidates.push(headerId);
    var body = req.body || {};
    if (body.requesterId != null) candidates.push(parseMiniAppUserId(body.requesterId));
    if (body.adminId != null) candidates.push(parseMiniAppUserId(body.adminId));
    if (req.query && req.query.adminId != null) candidates.push(parseMiniAppUserId(req.query.adminId));
    if (req.__adminBodyUserId) { var bodyUserId = parseMiniAppUserId(body.userId); if (bodyUserId) candidates.push(bodyUserId); }
    for (var i = 0; i < candidates.length; i++) {
      if (candidates[i] && (await isAdmin(candidates[i]))) return candidates[i];
    }
    return null;
  } catch (e) { return null; }
}

async function requireMiniAppAdmin(req, res) {
  if (req.headers["x-telegram-init-data"] && !getVerifiedUserId(req)) {
    res.status(401).json({ success: false, error: "Invalid Telegram session" });
    return null;
  }
  if (!req.headers["x-telegram-init-data"] && process.env.MINIAPP_STRICT_AUTH === "true") {
    res.status(401).json({ success: false, error: "Telegram session required" });
    return null;
  }
  var adminId = await resolveMiniAppAdminId(req);
  if (!adminId) { res.status(403).json({ success: false, error: "Admin access required" }); return null; }
  return adminId;
}

// ============================================================
// 🧰 MINI APP HELPERS
// ============================================================
async function getUserPhotoUrl(userId) {
  try {
    var photos = await bot.api.getUserProfilePhotos(userId, { limit: 1 });
    if (!photos || photos.total_count === 0 || !photos.photos || !photos.photos[0] || !photos.photos[0][0]) return null;
    var file = await bot.api.getFile(photos.photos[0][0].file_id);
    return "https://api.telegram.org/file/bot" + BOT_TOKEN + "/" + file.file_path;
  } catch (e) { return null; }
}

var botPhotoCache = { url: null, at: 0 };
async function getBotPhotoUrl() {
  if (botPhotoCache.url && Date.now() - botPhotoCache.at < 10 * 60 * 1000) return botPhotoCache.url;
  try {
    var botId = bot.botInfo && bot.botInfo.id ? bot.botInfo.id : null;
    if (!botId) return null;
    var url = await getUserPhotoUrl(botId);
    if (url) botPhotoCache = { url: url, at: Date.now() };
    return url;
  } catch (e) { return null; }
}

function getLinkedInfo(user) {
  if (user.walletNumber) return "Wallet: " + user.walletNumber;
  if (user.walletAccount && user.walletAccount !== "Not Set") return "Wallet: " + user.walletAccount;
  if (user.upiId && user.upiId !== "Not Set") return "UPI: " + user.upiId;
  if (user.bankAccNo && user.bankAccNo !== "Not Set") return "Bank: " + user.bankAccNo;
  return "Not Linked";
}

async function getAddFundEnabled() {
  var v = await getConfig("add_fund_enabled", "__unset__");
  if (v === "__unset__" || v === undefined || v === null) v = await getConfig("deposit_enabled", false);
  return v === true;
}

async function buildMiniAppSettings(adminView) {
  var qpTaxPercent = Number(await getConfig("quick_pay_tax_percent", 0)) || 0;
  var qpTaxEnabledCfg = await getConfig("quick_pay_tax_enabled", "__unset__");
  var settings = {
    min_withdraw: Number(await getConfig("min_withdraw", 0)) || 0,
    max_withdraw: Number(await getConfig("max_withdraw", 0)) || 0,
    tax_percent: Number(await getConfig("tax_percent", 0)) || 0,
    auto_upi_min: Number(await getConfig("auto_upi_min", 5)) || 5,
    auto_upi_max: Number(await getConfig("auto_upi_max", 200)) || 200,
    auto_upi_id: (await getConfig("auto_upi_id", "")) || "",
    auto_upi_enabled: (await getConfig("auto_upi_enabled", true)) !== false,
    add_fund_enabled: await getAddFundEnabled(),
    deposit_enabled: await getAddFundEnabled(),
    withdraw_enabled: (await getConfig("withdraw_enabled", true)) !== false,
    quick_pay_tax_enabled: qpTaxEnabledCfg === "__unset__" ? qpTaxPercent > 0 : qpTaxEnabledCfg === true,
    quick_pay_tax_percent: qpTaxPercent,
    support_username: await getConfig("support_username", "Not Set")
  };
  if (adminView) {
    settings.auto_upi_verify = (await getConfig("auto_upi_verify", false)) === true;
    settings.deposit_message = await getConfig("deposit_message", "Deposit is currently unavailable. Please contact support.");
    settings.bot_active = (await getConfig("bot_active", true)) !== false;
    settings.bot_status = await getConfig("bot_status", "active");
    settings.quick_pay_enabled = (await getConfig("quick_pay_enabled", true)) !== false;
    settings.payout_channel = await getConfig("payout_channel", "Not Set");
    settings.verification_enabled = (await getConfig("verification_enabled", false)) === true;
    settings.owner_id = await getConfig("owner_id", MAIN_OWNER_ID);
  }
  return settings;
}

var MINIAPP_SETTING_KEYS = ["min_withdraw", "max_withdraw", "tax_percent", "auto_upi_min", "auto_upi_max", "auto_upi_id", "auto_upi_enabled", "auto_upi_verify", "add_fund_enabled", "deposit_enabled", "deposit_message", "withdraw_enabled", "bot_active", "bot_status", "quick_pay_enabled", "quick_pay_tax_enabled", "quick_pay_tax_percent", "quick_pay_unlimited", "quick_pay_negative_balance", "support_username", "payout_channel", "verification_enabled", "app_logo", "bot_username", "btn_home", "btn_task", "btn_pay", "btn_profile", "force_join_enabled", "new_user_notif", "show_mode", "miniapp_url"];
var MINIAPP_NUMERIC_SETTING_KEYS = ["min_withdraw", "max_withdraw", "tax_percent", "auto_upi_min", "auto_upi_max", "quick_pay_tax_percent"];

async function computeMiniAppWithdrawTax(amount, ws) {
  var tax = calculateFixedTax(amount, ws ? ws.taxSlabs : []);
  if (tax <= 0 && ws && Number(ws.taxPercent) > 0) tax = (amount * Number(ws.taxPercent)) / 100;
  if (tax <= 0) {
    var globalTaxPercent = Number(await getConfig("tax_percent", 0)) || 0;
    if (globalTaxPercent > 0) tax = (amount * globalTaxPercent) / 100;
  }
  tax = Math.round(tax * 100) / 100;
  if (tax > amount) tax = amount;
  if (tax < 0) tax = 0;
  return tax;
}

async function getMiniAppWithdrawLimits(ws) {
  var minW = ws && Number(ws.minAmount) > 0 ? Number(ws.minAmount) : (Number(await getConfig("min_withdraw", 10)) || 10);
  var maxW = ws && Number(ws.maxAmount) > 0 ? Number(ws.maxAmount) : (Number(await getConfig("max_withdraw", 10000)) || 10000);
  return { minW: minW, maxW: maxW };
}

async function getMiniAppWithdrawMethods() {
  if ((await getConfig("withdraw_enabled", true)) === false) return [];
  var methods = [];
  var manualSettings = await WithdrawSettings.find({
    method: { $in: ["upi", "bank", "amazon", "redeem"] },
    isActive: true
  }).lean();
  var manualInfo = {
    upi: { name: "UPI", icon: "zap", detailsKey: "upi" },
    bank: { name: "Bank", icon: "landmark", detailsKey: "bank" },
    amazon: { name: "Amazon Pay", icon: "shopping-bag", detailsKey: "amazon" },
    redeem: { name: "Redeem Code", icon: "gift", detailsKey: "redeem" }
  };
  manualSettings.forEach(function(setting) {
    var info = manualInfo[setting.method];
    if (!info) return;
    methods.push({
      key: setting.method,
      kind: "manual",
      name: info.name,
      icon: info.icon,
      detailsKey: info.detailsKey,
      useGlobalLimits: true,
      minAmount: Number(setting.minAmount) || 0,
      maxAmount: Number(setting.maxAmount) || 0
    });
  });
  if ((await getConfig("auto_upi_enabled", true)) !== false) {
    var autoUpis = await AutoUpi.find({ status: "active" }).sort({ order: 1, createdAt: 1 }).lean();
    autoUpis.forEach(function(gateway) {
      methods.push({
        key: "auto_upi:" + gateway.gatewayId,
        kind: "auto_upi",
        gatewayId: gateway.gatewayId,
        name: gateway.name + " · Auto UPI",
        icon: "zap",
        detailsKey: "upi",
        useGlobalLimits: false,
        minAmount: Number(gateway.minAmount) || 0,
        maxAmount: Number(gateway.maxAmount) || 0
      });
    });
  }
  return methods;
}

function getMiniAppPaymentDetail(user, detailsKey) {
  if (detailsKey === "upi") return user.upiId || "Not Set";
  if (detailsKey === "bank") return (user.bankAccNo && user.bankAccNo !== "Not Set") ? (user.bankAccNo + (user.bankIfsc && user.bankIfsc !== "Not Set" ? " (" + user.bankIfsc + ")" : "")) : "Not Set";
  if (detailsKey === "wallet") return user.walletNumber || user.walletAccount || "Not Set";
  if (detailsKey === "amazon") return user.amazonEmail || "Not Set";
  if (detailsKey === "redeem") return user.redeemCodeAddr || "Not Set";
  return "Not Set";
}

async function submitMiniAppAutoUpiWithdrawal(uid, amount, gatewayId) {
  if ((await getConfig("auto_upi_enabled", true)) === false) return { success: false, error: "Auto UPI withdrawals are currently disabled" };
  var gateway = await AutoUpi.findOne({ gatewayId: gatewayId, status: "active" }).lean();
  if (!gateway) return { success: false, error: "Auto UPI gateway is not active" };
  var user = await User.findOne({ userId: uid });
  if (!user) return { success: false, error: "User not found" };
  if (user.isBanned) return { success: false, error: "You are banned from using this bot." };
  if (!user.upiId || user.upiId === "Not Set") return { success: false, error: "UPI is not linked" };
  if (Number(gateway.minAmount) > 0 && amount < Number(gateway.minAmount)) return { success: false, error: "Minimum withdrawal is " + RUPEE + gateway.minAmount };
  if (Number(gateway.maxAmount) > 0 && amount > Number(gateway.maxAmount)) return { success: false, error: "Maximum withdrawal is " + RUPEE + gateway.maxAmount };
  var policyCheck = await checkWithdrawalPolicy(uid, "auto_upi:" + gatewayId, "AUTO_UPI_" + gateway.name, "Auto UPI (" + gateway.name + ")");
  if (!policyCheck.allowed) return { success: false, error: policyCheck.message };
  if (user.balance < amount) return { success: false, error: "Insufficient balance" };
  var taxAmount = calculateFixedTax(amount, gateway.taxSlabs || []);
  var payoutAmount = Math.round((amount - taxAmount) * 100) / 100;
  if (payoutAmount <= 0) return { success: false, error: "Tax must be less than the withdrawal amount" };
  var oldBalance = user.balance;
  var debitedUser = await User.findOneAndUpdate(
    { userId: uid, balance: { $gte: amount } },
    { $inc: { balance: -amount, withdrawnTotal: amount } },
    { new: true }
  ).lean();
  if (!debitedUser) return { success: false, error: "Insufficient balance" };
  user = debitedUser;
  await logBalanceHistory(uid, "Withdrawn via " + gateway.name + " (Auto UPI Mini App)", -amount);
  var ownerId = null;
  if (taxAmount > 0) {
    ownerId = await getConfig("owner_id", MAIN_OWNER_ID);
    await User.findOneAndUpdate({ userId: ownerId }, { $inc: { balance: taxAmount } });
    await logBalanceHistory(ownerId, "Auto UPI Tax (" + gateway.name + ")", taxAmount);
  }
  var payout;
  try {
    payout = await processAutoUpiPayout({ bot: bot, userId: uid, amount: amount, payoutAmount: payoutAmount, gateway: gateway, upiId: user.upiId });
  } catch (e) {
    payout = { status: "error", message: e.message };
  }
  if (!payout || payout.status !== "success") {
    await User.findOneAndUpdate({ userId: uid }, { $inc: { balance: amount, withdrawnTotal: -amount } });
    await logBalanceHistory(uid, "Auto UPI Failed (Refunded)", amount);
    if (taxAmount > 0 && ownerId) {
      await User.findOneAndUpdate({ userId: ownerId }, { $inc: { balance: -taxAmount } });
      await logBalanceHistory(ownerId, "Auto UPI Tax Reversed (" + gateway.name + ")", -taxAmount);
    }
    return { success: false, error: (payout && payout.message) || "Auto UPI gateway failed; your balance was refunded" };
  }
  user = await User.findOne({ userId: uid }).lean();
  if (!user) return { success: false, error: "User not found after payout" };
  var withdrawalId = Math.floor(100000 + Math.random() * 900000).toString();
  var txnNumber = payout.txnNumber || generateTxnNumber();
  var approvedCount = await Withdrawal.countDocuments({ userId: uid, status: "Approved" });
  await Withdrawal.create({
    withdrawalId: withdrawalId,
    userId: uid,
    userWithdrawalCount: approvedCount + 1,
    amount: amount,
    method: "AUTO_UPI_" + gateway.name,
    details: user.upiId,
    status: "Approved",
    isGateway: true,
    gatewayName: gateway.name,
    gatewayResponse: payout.rawResponse || "",
    txnNumber: txnNumber,
    taxAmount: taxAmount,
    netAmount: payoutAmount,
    oldBalance: oldBalance,
    newBalance: user.balance,
    approvedBy: "Auto UPI",
    approvedAt: new Date()
  });
  await LiveFund.findOneAndUpdate({ key: "main_fund" }, { $inc: { usedFund: amount } }, { upsert: true });
  return { success: true, withdrawalId: withdrawalId, amount: amount, taxAmount: taxAmount, netAmount: payoutAmount, newBalance: user.balance, status: "Approved", message: "Auto UPI withdrawal completed" };
}

function getWithdrawDetailsForMethod(user, methodKey) {
  if (methodKey === "upi") return user.upiId || "";
  if (methodKey === "bank") return (user.bankAccNo && user.bankAccNo !== "Not Set") ? (user.bankAccNo + ", " + (user.bankIfsc || "")) : "";
  if (methodKey === "wallet") return user.walletNumber || user.walletAccount || "";
  if (methodKey === "amazon") return user.amazonEmail || "";
  if (methodKey === "redeem") return user.redeemCodeAddr || "";
  return "";
}

function getServerBaseUrl() {
  var url = process.env.RENDER_EXTERNAL_URL || "";
  if (!url) return "http://localhost:" + PORT;
  if (url.indexOf("http") !== 0) url = "https://" + url;
  return url.replace(/\/+$/, "");
}

// ============================================================
// 🔐 OWNER-ONLY TELEGRAM ACCOUNT MANAGER
// ============================================================
const tgActiveClients = new Map();
const tgPendingAuth = new Map();
const tgLoginStatuses = new Map();
const tgLoginCooldowns = new Map();
const tgSessionKey = crypto.scryptSync(
  String(process.env.TG_ACCOUNT_ENCRYPTION_KEY || BOT_TOKEN),
  `earn-task-bot:tg-account-manager:v1:${MAIN_OWNER_ID}`,
  32
);

function encryptTgSecret(value, purpose) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", tgSessionKey, iv);
  cipher.setAAD(Buffer.from(`tg-account-manager:v1:${MAIN_OWNER_ID}:${purpose}`));
  const encrypted = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
  return ["v1", iv.toString("hex"), cipher.getAuthTag().toString("hex"), encrypted.toString("hex")].join(":");
}

function decryptTgSecret(payload, purpose) {
  const parts = String(payload || "").split(":");
  if (parts.length !== 4 || parts[0] !== "v1" || !/^[a-f0-9]{24}$/i.test(parts[1]) || !/^[a-f0-9]{32}$/i.test(parts[2]) || !/^(?:[a-f0-9]{2})+$/i.test(parts[3])) {
    throw new Error("Stored Telegram secret is invalid or uses an unsupported encryption version.");
  }
  const decipher = crypto.createDecipheriv("aes-256-gcm", tgSessionKey, Buffer.from(parts[1], "hex"));
  decipher.setAAD(Buffer.from(`tg-account-manager:v1:${MAIN_OWNER_ID}:${purpose}`));
  decipher.setAuthTag(Buffer.from(parts[2], "hex"));
  return Buffer.concat([decipher.update(Buffer.from(parts[3], "hex")), decipher.final()]).toString("utf8");
}

function verifyTgOwnerInitData(initData) {
  try {
    if (typeof initData !== "string" || !initData || !BOT_TOKEN) return null;
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");
    if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) return null;
    params.delete("hash");
    const authDate = Number(params.get("auth_date"));
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(authDate) || authDate <= 0 || authDate > now + 30 || now - authDate > 86400) return null;
    const fields = [...params.entries()].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    const checkString = fields.map(([key, value]) => `${key}=${value}`).join("\n");
    const secretKey = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
    const expected = crypto.createHmac("sha256", secretKey).update(checkString).digest();
    const received = Buffer.from(hash, "hex");
    if (received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) return null;
    const userRaw = params.get("user");
    if (!userRaw) return null;
    const user = JSON.parse(userRaw);
    return user && Number.isSafeInteger(Number(user.id)) ? user : null;
  } catch (e) { return null; }
}

function requireTgManagerOwner(req, res, next) {
  const initData = req.get("x-telegram-init-data") || "";
  const user = verifyTgOwnerInitData(initData);
  if (!user) {
    return res.status(401).json({ ok: false, error: "Owner authentication failed. Open this page inside the owner Telegram account." });
  }
  (async () => {
    try {
      const configuredOwnerId = Number(await getConfig("owner_id", MAIN_OWNER_ID));
      const userId = Number(user.id);
      if (userId !== Number(MAIN_OWNER_ID) && userId !== configuredOwnerId) {
        return res.status(401).json({ ok: false, error: "Owner authentication failed. Open this page inside the owner Telegram account." });
      }
      req.tgOwner = user;
      next();
    } catch (e) {
      console.error("TG owner auth error:", e.message);
      res.status(503).json({ ok: false, error: "Owner verification is temporarily unavailable." });
    }
  })();
}

async function getAdminTgApi(adminId = MAIN_OWNER_ID) {
  const row = await TgApiConfig.findOne({ adminId }).lean();
  if (!row) return null;
  return { apiId: row.apiId, apiHash: decryptTgSecret(row.apiHashEncrypted, "api-hash") };
}

async function saveLinkedTgAccount(me, phone, session) {
  const telegramUserId = String(me.id);
  const alreadyLinked = await LinkedTelegramAccount.exists({ adminId: MAIN_OWNER_ID, telegramUserId });
  if (!alreadyLinked && await LinkedTelegramAccount.countDocuments({ adminId: MAIN_OWNER_ID }) >= 20) {
    throw new Error("The owner account manager supports up to 20 linked Telegram accounts.");
  }
  const record = await LinkedTelegramAccount.findOneAndUpdate(
    { adminId: MAIN_OWNER_ID, telegramUserId },
    {
      $set: {
        phone: String(phone || me.phone || ""),
        username: String(me.username || ""),
        firstName: String(me.firstName || ""),
        sessionEncrypted: encryptTgSecret(session, `session:${telegramUserId}`),
        updatedAt: new Date()
      },
      $setOnInsert: { createdAt: new Date() }
    },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );
  return record;
}

function maskTgPhone(phone) {
  const raw = String(phone || "");
  const digits = raw.replace(/\D/g, "");
  if (!digits) return "phone hidden";
  return `${raw.startsWith("+") ? "+" : ""}••••••${digits.slice(-4)}`;
}

function setTgLoginStatus(step, message) {
  tgLoginStatuses.set(String(MAIN_OWNER_ID), { step, message: String(message || "").slice(0, 240), updatedAt: new Date().toISOString() });
}

async function disconnectTgClient(client) {
  if (!client) return;
  try { await client.disconnect(); } catch (e) { }
}

async function cancelTgLogin() {
  const key = String(MAIN_OWNER_ID);
  const auth = tgPendingAuth.get(key);
  if (!auth) return false;
  tgPendingAuth.delete(key);
  try { if (auth.rejectCode) auth.rejectCode(new Error("CANCELLED")); } catch (e) { }
  try { if (auth.rejectPassword) auth.rejectPassword(new Error("CANCELLED")); } catch (e) { }
  try { if (auth.rejectEmailAddress) auth.rejectEmailAddress(new Error("CANCELLED")); } catch (e) { }
  try { if (auth.rejectEmailVerification) auth.rejectEmailVerification(new Error("CANCELLED")); } catch (e) { }
  await disconnectTgClient(auth.client);
  setTgLoginStatus("idle", "Login cancelled.");
  return true;
}

app.get("/api/tg/state", requireTgManagerOwner, async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const [apiRow, rows] = await Promise.all([
      TgApiConfig.findOne({ adminId: MAIN_OWNER_ID }).lean(),
LinkedTelegramAccount.find({ adminId: MAIN_OWNER_ID }).sort({ createdAt: -1 }).limit(20).lean()
    ]);
    const status = tgLoginStatuses.get(String(MAIN_OWNER_ID)) || { step: "idle", message: "Ready." };
    res.json({
      ok: true,
      apiConfig: apiRow ? { apiId: apiRow.apiId, apiHashConfigured: !!apiRow.apiHashEncrypted } : null,
      login: status,
      accounts: rows.map(row => ({
        _id: String(row._id),
        username: row.username,
        firstName: row.firstName,
        phone: maskTgPhone(row.phone),
        active: tgActiveClients.has(String(row._id)),
        hidden: !!row.isHidden,
        createdAt: row.createdAt
      }))
    });
  } catch (e) {
    console.error("TG account state error:", e.message);
    res.status(500).json({ ok: false, error: "Could not load Telegram account manager state." });
  }
});

app.post("/api/tg/api", requireTgManagerOwner, async (req, res) => {
  try {
    const apiId = Number(req.body && req.body.apiId);
    const apiHash = String(req.body && req.body.apiHash || "").trim();
    if (!Number.isSafeInteger(apiId) || apiId < 1000 || apiId > 2147483647) {
      return res.status(400).json({ ok: false, error: "Enter a valid Telegram API ID." });
    }
    if (apiHash && !/^[a-f0-9]{32}$/i.test(apiHash)) {
      return res.status(400).json({ ok: false, error: "Telegram API Hash must be 32 hexadecimal characters." });
    }
    const current = await TgApiConfig.findOne({ adminId: MAIN_OWNER_ID }).lean();
    if (!apiHash && !current) return res.status(400).json({ ok: false, error: "Enter your Telegram API Hash." });
    if (tgPendingAuth.has(String(MAIN_OWNER_ID))) return res.status(409).json({ ok: false, error: "Cancel the current login before changing API credentials." });
    const update = { apiId, updatedAt: new Date() };
    if (apiHash) update.apiHashEncrypted = encryptTgSecret(apiHash, "api-hash");
    await TgApiConfig.findOneAndUpdate(
      { adminId: MAIN_OWNER_ID },
      { $set: update },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    res.json({ ok: true, apiConfig: { apiId, apiHashConfigured: true } });
  } catch (e) {
    console.error("TG API config save error:", e.message);
    res.status(500).json({ ok: false, error: "Could not save Telegram API credentials." });
  }
});

app.get("/api/tg/login/status", requireTgManagerOwner, (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ ok: true, ...(tgLoginStatuses.get(String(MAIN_OWNER_ID)) || { step: "idle", message: "Ready." }) });
});

app.post("/api/tg/login/start", requireTgManagerOwner, async (req, res) => {
  const ownerKey = String(MAIN_OWNER_ID);
  const phone = String(req.body && req.body.phone || "").trim();
  if (!/^\+[1-9]\d{6,14}$/.test(phone)) return res.status(400).json({ ok: false, error: "Enter a phone number in international format, such as +919876543210." });
  if (tgPendingAuth.has(ownerKey)) return res.status(409).json({ ok: false, error: "A login is already in progress. Continue it or cancel it first." });
  const lastStart = tgLoginCooldowns.get(ownerKey) || 0;
  if (Date.now() - lastStart < 30000) return res.status(429).json({ ok: false, error: "Please wait 30 seconds before requesting another login code." });

  let apiConfig;
  try { apiConfig = await getAdminTgApi(); }
  catch (e) { return res.status(500).json({ ok: false, error: "Saved API credentials could not be decrypted. Check TG_ACCOUNT_ENCRYPTION_KEY." }); }
  if (!apiConfig) return res.status(400).json({ ok: false, error: "Save your Telegram API ID and Hash first." });

  const client = new TelegramClient(new StringSession(""), apiConfig.apiId, apiConfig.apiHash, { connectionRetries: 5 });
  const auth = { client, phone, resolveCode: null, rejectCode: null, resolvePassword: null, rejectPassword: null, resolveEmailAddress: null, rejectEmailAddress: null, resolveEmailVerification: null, rejectEmailVerification: null, codeAttempts: 0, passwordAttempts: 0, emailAttempts: 0 };
  tgPendingAuth.set(ownerKey, auth);
  tgLoginCooldowns.set(ownerKey, Date.now());
  setTgLoginStatus("starting_login", "Requesting a Telegram login code…");

  (async () => {
    try {
      await client.start({
        phoneNumber: async () => phone,
        phoneCode: async () => {
          setTgLoginStatus("waiting_otp", "Telegram sent a login code. Enter it below.");
          return new Promise((resolve, reject) => { auth.resolveCode = resolve; auth.rejectCode = reject; });
        },
        password: async () => {
          setTgLoginStatus("waiting_2fa", "This account requires its Telegram 2-Step Verification password.");
          return new Promise((resolve, reject) => { auth.resolvePassword = resolve; auth.rejectPassword = reject; });
        },
        emailAddress: async () => {
          setTgLoginStatus("waiting_email_address", "Telegram requires an email address to continue login.");
          return new Promise((resolve, reject) => { auth.resolveEmailAddress = resolve; auth.rejectEmailAddress = reject; });
        },
        emailVerification: async () => {
          setTgLoginStatus("waiting_email_code", "Enter the verification code sent to your email.");
          return new Promise((resolve, reject) => { auth.resolveEmailVerification = resolve; auth.rejectEmailVerification = reject; });
        },
        onError: async err => {
          const message = String(err && (err.errorMessage || err.message) || "Telegram login failed");
          setTgLoginStatus("starting_login", `Telegram connection: ${message}`);
          return true;
        }
      });
      const me = await client.getMe();
      if (!me || !me.id) throw new Error("Telegram did not return an authorized account.");
      const record = await saveLinkedTgAccount(me, phone, client.session.save());
      const accountKey = String(record._id);
      const previous = tgActiveClients.get(accountKey);
      if (previous && previous !== client) await disconnectTgClient(previous);
      tgActiveClients.set(accountKey, client);
      tgPendingAuth.delete(ownerKey);
      setTgLoginStatus("done", `Connected: ${me.username ? "@" + me.username : (me.firstName || "Telegram account")}`);
    } catch (err) {
      if (tgPendingAuth.get(ownerKey) === auth) tgPendingAuth.delete(ownerKey);
      await disconnectTgClient(client);
      const cancelled = err && err.message === "CANCELLED";
      if (!cancelled) {
        const message = String(err && (err.errorMessage || err.message) || "Telegram login failed").slice(0, 200);
        console.error("TG login error:", message);
        setTgLoginStatus("error", message);
      }
    }
  })();
  res.json({ ok: true, message: "Login started. Check Telegram for the login code." });
});

app.post("/api/tg/login/otp", requireTgManagerOwner, async (req, res) => {
  const auth = tgPendingAuth.get(String(MAIN_OWNER_ID));
  const code = String(req.body && req.body.code || "").replace(/\s+/g, "");
  if (!auth || !auth.resolveCode) return res.status(400).json({ ok: false, error: "There is no waiting Telegram code request." });
  if (!/^[A-Za-z0-9-]{3,16}$/.test(code)) return res.status(400).json({ ok: false, error: "Enter the login code exactly as Telegram sent it." });
  if (++auth.codeAttempts > 5) {
    await cancelTgLogin();
    return res.status(429).json({ ok: false, error: "Too many code attempts. Start the login again." });
  }
  const resolve = auth.resolveCode;
  auth.resolveCode = null;
  auth.rejectCode = null;
  resolve(code);
  setTgLoginStatus("verifying_otp", "Verifying login code…");
  res.json({ ok: true });
});

app.post("/api/tg/login/2fa", requireTgManagerOwner, async (req, res) => {
  const auth = tgPendingAuth.get(String(MAIN_OWNER_ID));
  const password = String(req.body && req.body.password || "");
  if (!auth || !auth.resolvePassword) return res.status(400).json({ ok: false, error: "There is no waiting 2-Step Verification request." });
  if (!password || password.length > 256) return res.status(400).json({ ok: false, error: "Enter your Telegram 2-Step Verification password." });
  if (++auth.passwordAttempts > 5) {
    await cancelTgLogin();
    return res.status(429).json({ ok: false, error: "Too many password attempts. Start the login again." });
  }
  const resolve = auth.resolvePassword;
  auth.resolvePassword = null;
  auth.rejectPassword = null;
  resolve(password);
  setTgLoginStatus("verifying_2fa", "Verifying 2-Step Verification…");
  res.json({ ok: true });
});

app.post("/api/tg/login/email-address", requireTgManagerOwner, (req, res) => {
  const auth = tgPendingAuth.get(String(MAIN_OWNER_ID));
  const email = String(req.body && req.body.email || "").trim();
  if (!auth || !auth.resolveEmailAddress) return res.status(400).json({ ok: false, error: "There is no waiting email-address request." });
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ ok: false, error: "Enter a valid email address." });
  const resolve = auth.resolveEmailAddress;
  auth.resolveEmailAddress = null;
  auth.rejectEmailAddress = null;
  resolve(email);
  setTgLoginStatus("verifying_email", "Submitting email address…");
  res.json({ ok: true });
});

app.post("/api/tg/login/email-code", requireTgManagerOwner, async (req, res) => {
  const auth = tgPendingAuth.get(String(MAIN_OWNER_ID));
  const code = String(req.body && req.body.code || "").replace(/\s+/g, "");
  if (!auth || !auth.resolveEmailVerification) return res.status(400).json({ ok: false, error: "There is no waiting email verification request." });
  if (!/^[A-Za-z0-9-]{3,16}$/.test(code)) return res.status(400).json({ ok: false, error: "Enter the email verification code." });
  if (++auth.emailAttempts > 5) {
    await cancelTgLogin();
    return res.status(429).json({ ok: false, error: "Too many email-code attempts. Start the login again." });
  }
  const resolve = auth.resolveEmailVerification;
  auth.resolveEmailVerification = null;
  auth.rejectEmailVerification = null;
  resolve(code);
  setTgLoginStatus("verifying_email", "Verifying email code…");
  res.json({ ok: true });
});

app.post("/api/tg/login/cancel", requireTgManagerOwner, async (req, res) => {
  await cancelTgLogin();
  res.json({ ok: true });
});

app.post("/api/tg/import", requireTgManagerOwner, async (req, res) => {
  const session = String(req.body && req.body.session || "").trim();
  if (!session || session.length > 10000) return res.status(400).json({ ok: false, error: "Paste a valid StringSession (maximum 10,000 characters)." });
  let apiConfig;
  try { apiConfig = await getAdminTgApi(); }
  catch (e) { return res.status(500).json({ ok: false, error: "Saved API credentials could not be decrypted. Check TG_ACCOUNT_ENCRYPTION_KEY." }); }
  if (!apiConfig) return res.status(400).json({ ok: false, error: "Save your Telegram API ID and Hash first." });

  const client = new TelegramClient(new StringSession(session), apiConfig.apiId, apiConfig.apiHash, { connectionRetries: 5 });
  try {
    await client.connect();
    if (!await client.isUserAuthorized()) throw new Error("This StringSession is not authorized or has expired.");
    const me = await client.getMe();
    if (!me || !me.id) throw new Error("Telegram did not return an authorized account.");
    const record = await saveLinkedTgAccount(me, me.phone || "", client.session.save());
    const accountKey = String(record._id);
    const previous = tgActiveClients.get(accountKey);
    if (previous && previous !== client) await disconnectTgClient(previous);
    tgActiveClients.set(accountKey, client);
    res.json({ ok: true, message: `Imported and connected ${me.username ? "@" + me.username : (me.firstName || "Telegram account")}.` });
  } catch (e) {
    await disconnectTgClient(client);
    res.status(400).json({ ok: false, error: String(e && e.message || "Could not import this session.").slice(0, 220) });
  }
});

app.post("/api/tg/auto-import", requireTgManagerOwner, async (req, res) => {
  try {
    const apiConfig = await getAdminTgApi();
    if (!apiConfig) return res.status(400).json({ ok: false, error: "Save your Telegram API ID and Hash first." });
    const rows = await LinkedTelegramAccount.find({ adminId: MAIN_OWNER_ID }).sort({ createdAt: -1 }).limit(20).lean();
    let connected = 0;
    const failures = [];
    for (const row of rows) {
      const accountKey = String(row._id);
      if (tgActiveClients.has(accountKey)) continue;
      let client;
      try {
        const session = decryptTgSecret(row.sessionEncrypted, `session:${row.telegramUserId}`);
        client = new TelegramClient(new StringSession(session), apiConfig.apiId, apiConfig.apiHash, { connectionRetries: 3 });
        await client.connect();
        if (!await client.isUserAuthorized()) throw new Error("Session expired; sign in again.");
        tgActiveClients.set(accountKey, client);
        connected++;
      } catch (e) {
        await disconnectTgClient(client);
        failures.push(`${row.username ? "@" + row.username : row.firstName || "Account"}: ${String(e && e.message || "Failed").slice(0, 100)}`);
      }
    }
    res.json({ ok: true, connected, failures, message: connected ? `Activated ${connected} saved account${connected === 1 ? "" : "s"}.` : "No saved accounts needed activation." });
  } catch (e) {
    console.error("TG auto-import error:", e.message);
    res.status(500).json({ ok: false, error: "Could not activate saved Telegram sessions." });
  }
});

app.post("/api/tg/accounts/:id/visibility", requireTgManagerOwner, async (req, res) => {
  const id = String(req.params.id || "");
  if (!/^[a-f0-9]{24}$/i.test(id)) return res.status(400).json({ ok: false, error: "Invalid account ID." });
  const hidden = req.body && req.body.hidden;
  if (typeof hidden !== "boolean") return res.status(400).json({ ok: false, error: "Choose whether the account should be hidden." });
  try {
    const account = await LinkedTelegramAccount.findOneAndUpdate(
      { _id: id, adminId: MAIN_OWNER_ID }, { $set: { isHidden: hidden, updatedAt: new Date() } }, { new: true }
    ).lean();
    if (!account) return res.status(404).json({ ok: false, error: "Linked account was not found." });
    res.json({ ok: true, hidden: !!account.isHidden });
  } catch (e) {
    res.status(500).json({ ok: false, error: "Could not update account visibility." });
  }
});

app.delete("/api/tg/accounts/:id", requireTgManagerOwner, async (req, res) => {
  const id = String(req.params.id || "");
  if (!/^[a-f0-9]{24}$/i.test(id)) return res.status(400).json({ ok: false, error: "Invalid account ID." });
  try {
    const client = tgActiveClients.get(id);
    if (client) await disconnectTgClient(client);
    tgActiveClients.delete(id);
    const result = await LinkedTelegramAccount.deleteOne({ _id: id, adminId: MAIN_OWNER_ID });
    if (!result.deletedCount) return res.status(404).json({ ok: false, error: "Linked account was not found." });
    res.json({ ok: true });
  } catch (e) {
    console.error("TG account removal error:", e.message);
    res.status(500).json({ ok: false, error: "Could not remove the linked account." });
  }
});

// ============================================================
// 📱 MINI APP APIs — USER
// ============================================================
app.get("/miniapp/api/user/:userId", async (req, res) => {
  try {
    var uid = parseMiniAppUserId(req.params.userId);
    if (!uid) return res.json({ success: false, error: "User not found" });
    if (!assertMiniAppOwnership(req, res, uid)) return;
    var user = await User.findOne({ userId: uid }).lean();
    if (!user) return res.json({ success: false, error: "User not found" });
    user.linkedInfo = getLinkedInfo(user);
    user.joined = user.createdAt;
    user.totalTasks = await TaskSubmission.countDocuments({ userId: uid, status: "Approved" }).catch(() => 0);
    user.totalReferrals = 0;
    user.referredBy = user.referredBy || null;
    res.json({ success: true, user: user });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

async function miniAppUserHistory(req, res) {
  try {
    var uid = parseMiniAppUserId(req.params.userId);
    if (!uid) return res.json({ success: false, error: "User not found" });
    if (!assertMiniAppOwnership(req, res, uid)) return;
    var limit = parseInt(req.query.limit || "50", 10);
    if (isNaN(limit) || limit < 1) limit = 50;
    if (limit > 200) limit = 200;
    var history = await BalanceHistory.find({ userId: uid }).sort({ createdAt: -1 }).limit(limit).lean();
    history.forEach(function(h) { h.status = "success"; });
    res.json({ success: true, history: history });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
}
app.get("/miniapp/api/user/:userId/history", miniAppUserHistory);
app.get("/miniapp/api/user-history/:userId", miniAppUserHistory);

function stripMiniAppNotificationMarkup(value) {
  return String(value || "")
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<\/(p|div|li|blockquote)>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .trim()
    .slice(0, 4000);
}
app.get("/miniapp/api/user/:userId/notifications", async (req, res) => {
  try {
    var uid = parseMiniAppUserId(req.params.userId);
    if (!uid) return res.status(400).json({ success: false, error: "Invalid user" });
    if (!assertMiniAppOwnership(req, res, uid)) return;
    var results = await Promise.all([
      MiniAppNotificationState.findOne({ userId: uid }).lean(),
      Broadcast.find({ status: { $in: ["Completed", "Partial"] }, sentCount: { $gt: 0 }, notificationsStored: { $ne: true } }).sort({ createdAt: -1 }).limit(30).lean(),
      MiniAppNotification.find({ userId: uid }).sort({ createdAt: -1 }).limit(150).lean()
    ]);
    var state = results[0] || { readIds: [], dismissedIds: [] };
    var broadcasts = results[1] || [];
    var credits = results[2] || [];
    var readIds = new Set(state.readIds || []);
    var dismissedIds = new Set(state.dismissedIds || []);
    var notifications = [];
    broadcasts.forEach(function(item) {
      var id = "broadcast:" + String(item.broadcastId);
      if (dismissedIds.has(id)) return;
      var message = stripMiniAppNotificationMarkup(item.content || "");
      if (!message) message = item.messageType === "forward" ? "A new message was shared from the bot." : "A new " + String(item.messageType || "") + " announcement was sent by the bot.";
      notifications.push({ id: id, type: "broadcast", title: "Bot announcement", message: message, amount: null, createdAt: item.createdAt, read: readIds.has(id) });
    });
    credits.forEach(function(item) {
      var id = "notice:" + String(item._id);
      if (dismissedIds.has(id)) return;
      notifications.push({ id: id, type: item.type === "broadcast" ? "broadcast" : "balance", title: stripMiniAppNotificationMarkup(item.title || "Balance received"), message: stripMiniAppNotificationMarkup(item.message || "Balance was added to your account."), amount: Number(item.amount) || 0, createdAt: item.createdAt, read: readIds.has(id) });
    });
    notifications.sort(function(a, b) { return new Date(b.createdAt || 0) - new Date(a.createdAt || 0); });
    notifications = notifications.slice(0, 250);
    res.json({ success: true, notifications: notifications, unreadCount: notifications.filter(function(item) { return !item.read; }).length });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/user/:userId/notifications/action", async (req, res) => {
  try {
    var uid = parseMiniAppUserId(req.params.userId);
    if (!uid) return res.status(400).json({ success: false, error: "Invalid user" });
    if (!assertMiniAppOwnership(req, res, uid)) return;
    var body = req.body || {};
    var action = String(body.action || "");
    if (action !== "read" && action !== "dismiss") return res.status(400).json({ success: false, error: "Invalid notification action" });
    var ids = (Array.isArray(body.ids) ? body.ids : [body.id]).map(function(id) { return String(id || ""); }).filter(function(id) { return /^(notice:[a-f0-9]{24}|broadcast:[A-Za-z0-9_-]{1,40})$/i.test(id); }).slice(0, 250);
    if (!ids.length) return res.status(400).json({ success: false, error: "No valid notifications selected" });
    var additions = { readIds: { $each: ids } };
    if (action === "dismiss") additions.dismissedIds = { $each: ids };
    await MiniAppNotificationState.findOneAndUpdate(
      { userId: uid },
      { $setOnInsert: { userId: uid }, $set: { updatedAt: new Date() }, $addToSet: additions },
      { upsert: true, new: true }
    );
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get("/miniapp/api/config", async (req, res) => {
  try {
    var cfgMin = Number(await getConfig("min_withdraw", 0)) || 0;
    var cfgMax = Number(await getConfig("max_withdraw", 0)) || 0;
    var configuredTaskButton = String(await getConfig("btn_task", "Task") || "Task").trim();
    if (configuredTaskButton.toUpperCase() === "TASK") configuredTaskButton = "Task";
    var config = {
      appLogo: await getConfig("app_logo", "Task Earn Bot"),
      appName: await getConfig("app_logo", "Task Earn Bot"),
      botUsername: (bot.botInfo && bot.botInfo.username) || (await getConfig("bot_username", "")),
      minWithdraw: cfgMin > 0 ? cfgMin : 10,
      maxWithdraw: cfgMax > 0 ? cfgMax : 10000,
      supportUsername: await getConfig("support_username", "Not Set"),
      ownerId: await getConfig("owner_id", MAIN_OWNER_ID),
      addFundEnabled: await getAddFundEnabled(),
      withdrawEnabled: (await getConfig("withdraw_enabled", true)) !== false,
      withdrawMethods: [],
      botFund: null,
      btn_home: await getConfig("btn_home", "HOME"),
      btn_task: configuredTaskButton,
      btn_pay: await getConfig("btn_pay", "PAY"),
      btn_profile: await getConfig("btn_profile", "PROFILE")
    };
    config.withdrawMethods = await getMiniAppWithdrawMethods();
    var liveFund = await LiveFund.findOne({ key: "main_fund" }).lean();
    if (liveFund && liveFund.isActive) {
      config.botFund = {
        running: Math.max(0, (Number(liveFund.totalFund) || 0) - (Number(liveFund.usedFund) || 0))
      };
    }
    res.json({ success: true, config: config });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.get("/miniapp/api/tasks", async (req, res) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate");
  try {
    var tasks = await Task.find({ isActive: { $ne: false }, isComplete: true }).sort({ createdAt: -1 }).lean();
    // TaskSubmission is the approval source of truth. Merge approved submissions
    // into completedUsers so bot/channel approvals are reflected even if an older
    // partial failure skipped the denormalized Task update.
    if (tasks.length) {
      var taskIds = tasks.map(function(task) { return task.taskId; });
      var approved = await TaskSubmission.find({ taskId: { $in: taskIds }, status: "Approved" }).select("taskId userId").lean();
      var completedByTask = new Map();
      approved.forEach(function(submission) {
        var ids = completedByTask.get(submission.taskId) || new Set();
        ids.add(Number(submission.userId));
        completedByTask.set(submission.taskId, ids);
      });
      tasks.forEach(function(task) {
        var ids = completedByTask.get(task.taskId);
        if (ids) task.completedUsers = Array.from(new Set([...(task.completedUsers || []).map(Number), ...ids]));
      });
    }
    res.json({ success: true, tasks: tasks });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get("/miniapp/api/is-admin/:userId", async (req, res) => {
  try {
    var uid = parseMiniAppUserId(req.params.userId);
    if (!uid) return res.json({ success: false, isAdmin: false, isOwner: false });
    res.json({ success: true, isAdmin: await isAdmin(uid), isOwner: await isOwner(uid) });
  } catch (e) { res.json({ success: false, isAdmin: false }); }
});

app.get("/miniapp/api/profile-photo/:userId", async (req, res) => {
  try {
    var uid = parseMiniAppUserId(req.params.userId);
    if (!uid) return res.json({ success: false });
    if (!assertMiniAppOwnership(req, res, uid)) return;
    var photoUrl = await getUserPhotoUrl(uid);
    if (!photoUrl) return res.json({ success: false });
    res.json({ success: true, photoUrl: photoUrl });
  } catch (e) { res.json({ success: false }); }
});

app.get("/miniapp/api/payment-methods/:userId", async (req, res) => {
  try {
    var uid = parseMiniAppUserId(req.params.userId);
    if (!uid) return res.json({ success: false, error: "User not found" });
    if (!assertMiniAppOwnership(req, res, uid)) return;
    var user = await User.findOne({ userId: uid }).lean();
    if (!user) return res.json({ success: false, error: "User not found" });
    var activeMethods = await getMiniAppWithdrawMethods();
    var methods = activeMethods.map(function(method) {
      return {
        name: method.name,
        icon: method.icon,
        key: method.key,
        detailsKey: method.detailsKey,
        value: getMiniAppPaymentDetail(user, method.detailsKey)
      };
    });
    res.json({ success: true, methods: methods });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get("/miniapp/api/check-user/:userId", async (req, res) => {
  try {
    var uid = parseMiniAppUserId(req.params.userId);
    if (!uid) return res.json({ success: false, error: "User not found" });
    var user = await User.findOne({ userId: uid }).lean();
    if (!user) return res.json({ success: false, error: "User not found" });
    var photoUrl = await getUserPhotoUrl(uid);
    res.json({
      success: true,
      user: { userId: user.userId, firstName: user.firstName || "", username: user.username || "", balance: user.balance || 0, photoUrl: photoUrl }
    });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get("/miniapp/api/total-balance", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var agg = await User.aggregate([{ $group: { _id: null, totalBalance: { $sum: "$balance" }, totalUsers: { $sum: 1 } } }]);
    var row = agg && agg[0] ? agg[0] : { totalBalance: 0, totalUsers: 0 };
    res.json({ success: true, totalBalance: row.totalBalance || 0, totalUsers: row.totalUsers || 0 });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ============================================================
// 📱 MINI APP APIs — SETTINGS & GATEWAYS (read)
// ============================================================
app.get("/miniapp/api/admin/settings", async (req, res) => {
  try {
    var adminId = await resolveMiniAppAdminId(req);
    var settings = await buildMiniAppSettings(!!adminId);
    res.json({ success: true, settings: settings });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.get("/miniapp/api/gateways", async (req, res) => {
  try {
    var adminId = await resolveMiniAppAdminId(req);
    var gateways = await Gateway.find({}).sort({ createdAt: -1 }).lean();
    var safeGateways = gateways.map(function(gw) {
      var item = { name: gw.name, isActive: gw.isActive !== false, minAmount: gw.minAmount || 0, maxAmount: gw.maxAmount || 0, taxPercent: gw.taxPercent || 0 };
      if (adminId) { item.url = gw.url || ""; item.url_template = gw.url_template || ""; }
      return item;
    });
    res.json({ success: true, gateways: safeGateways });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.get("/miniapp/api/upi-settings", async (req, res) => {
  try {
    var settings = await buildMiniAppSettings(false);
    res.json({
      success: true,
      min: settings.auto_upi_min,
      max: settings.auto_upi_max,
      upiId: settings.auto_upi_id || "",
      enabled: settings.add_fund_enabled
    });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

// ============================================================
// 📱 MINI APP APIs — USER ACTIONS
// ============================================================
app.post("/miniapp/api/update-payment", async (req, res) => {
  try {
    var body = req.body || {};
    var uid = parseMiniAppUserId(body.userId);
    if (!uid) return res.json({ success: false, error: "Invalid user" });
    if (!assertMiniAppOwnership(req, res, uid)) return;
    var field = String(body.field || "");
    var value = String(body.value == null ? "" : body.value).trim();
    var allowed = ["walletAccount", "walletNumber", "upiId", "bankAccNo", "bankIfsc", "amazonEmail", "redeemCodeAddr"];
    if (allowed.indexOf(field) < 0) return res.json({ success: false, error: "Invalid field" });
    if (value.length > 200) return res.json({ success: false, error: "Value too long" });
    if (field === "upiId" && value && value.indexOf("@") < 0) return res.json({ success: false, error: "Invalid UPI ID" });
    if (field === "bankAccNo" && value && !/^\d{6,20}$/.test(value)) return res.json({ success: false, error: "Invalid bank account number" });
    if (field === "bankIfsc" && value && !/^[A-Za-z]{4}0[A-Za-z0-9]{6}$/.test(value.toUpperCase())) return res.json({ success: false, error: "Invalid IFSC code" });
    var update = {};
    update[field] = value;
    if (field === "walletAccount") update.walletNumber = value;
    if (field === "walletNumber") update.walletAccount = value;
    await User.findOneAndUpdate({ userId: uid }, update);
    res.json({ success: true, message: "Updated!" });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/withdraw", async (req, res) => {
  try {
    var body = req.body || {};
    var uid = parseMiniAppUserId(body.userId);
    var amt = parseFloat(body.amount);
    var rawMethodKey = String(body.method || "").trim();
    var methodKey = rawMethodKey.toLowerCase();
    if (!uid) return res.json({ success: false, error: "Invalid user" });
    if (!assertMiniAppOwnership(req, res, uid)) return;
    if (isNaN(amt) || amt <= 0) return res.json({ success: false, error: "Invalid amount" });
    var withdrawEnabled = await getConfig("withdraw_enabled", true);
    if (withdrawEnabled === false && !(await isAdmin(uid))) return res.json({ success: false, error: "Withdrawals are currently disabled" });
    if (methodKey.indexOf("auto_upi:") === 0) {
      var autoResult = await submitMiniAppAutoUpiWithdrawal(uid, amt, rawMethodKey.substring("auto_upi:".length));
      return res.json(autoResult);
    }
    var methodMap = { upi: "upi", bank: "bank", amazon: "amazon", redeem: "redeem" };
    var mappedKey = methodMap[methodKey];
    if (!mappedKey) return res.json({ success: false, error: "Invalid method" });
    var user = await User.findOne({ userId: uid });
    if (!user) return res.json({ success: false, error: "User not found" });
    if (user.isBanned) return res.json({ success: false, error: "You are banned from using this bot." });
    if (isNaN(amt) || amt <= 0) return res.json({ success: false, error: "Invalid amount" });
    var ws = null;
    ws = await WithdrawSettings.findOne({ method: mappedKey }).lean();
    if (!ws || ws.isActive !== true) return res.json({ success: false, error: mappedKey.toUpperCase() + " withdrawals are disabled" });
    var manualPolicy = await checkWithdrawalPolicy(uid, mappedKey, mappedKey.toUpperCase(), mappedKey.toUpperCase());
    if (!manualPolicy.allowed) return res.json({ success: false, error: manualPolicy.message });
    var limits = await getMiniAppWithdrawLimits(ws);
    if (limits.minW > 0 && amt < limits.minW) return res.json({ success: false, error: "Minimum withdrawal is " + RUPEE + limits.minW });
    if (limits.maxW > 0 && amt > limits.maxW) return res.json({ success: false, error: "Maximum withdrawal is " + RUPEE + limits.maxW });
    if ((user.balance || 0) < amt) return res.json({ success: false, error: "Insufficient balance" });
    var details = getWithdrawDetailsForMethod(user, mappedKey);
    if (!details || details === "Not Set" || details.indexOf("Not Set") >= 0) return res.json({ success: false, error: mappedKey.toUpperCase() + " not linked!" });
    var methodLabel = mappedKey.toUpperCase();
    var taxAmount = await computeMiniAppWithdrawTax(amt, ws);
    var txnNumber = generateTxnNumber();
    var paymentRef = generatePaymentRef();
    var result = await atomicWithdraw(uid, amt, taxAmount, methodLabel, details, txnNumber, paymentRef, false, "", "");
    if (!result) return res.json({ success: false, error: "Insufficient balance" });
    var updatedUser = await User.findOne({ userId: uid }).lean();
    var netAmount = Math.round((amt - taxAmount) * 100) / 100;
    var payoutChannel = await getMethodPayoutChannel(mappedKey, ws);
    if (payoutChannel && payoutChannel !== "Not Set") {
      try {
        var payoutRequest = await Withdrawal.findOne({ withdrawalId: result.withdrawalId });
        await sendPayoutChannelRequest(payoutChannel, payoutRequest);
      } catch (e) {
        console.error("Mini App payout channel error:", e.message);
        await notifyPayoutChannelFailure(result.withdrawalId, payoutChannel, e);
      }
    }
    res.json({ success: true, withdrawalId: result.withdrawalId, amount: amt, taxAmount: taxAmount, netAmount: netAmount, newBalance: updatedUser ? updatedUser.balance : result.newBalance, status: "Pending", message: "Withdrawal of " + RUPEE + amt + " submitted!" });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/quick-pay", async (req, res) => {
  try {
    var body = req.body || {};
    var sId = parseMiniAppUserId(body.senderId);
    var rId = parseMiniAppUserId(body.receiverId);
    var amt = parseFloat(body.amount);
    if (!sId || !rId) return res.json({ success: false, error: "Invalid user" });
    if (!assertMiniAppOwnership(req, res, sId)) return;
    if (sId === rId) return res.json({ success: false, error: "Cannot send to yourself!" });
    if (isNaN(amt) || amt <= 0) return res.json({ success: false, error: "Invalid amount" });
    var qpEnabled = await getConfig("quick_pay_enabled", true);
    if (qpEnabled === false && !(await isAdmin(sId))) return res.json({ success: false, error: "Quick Pay is currently disabled" });
    var sender = await User.findOne({ userId: sId });
    var receiver = await User.findOne({ userId: rId });
    if (!sender) return res.json({ success: false, error: "Sender not found" });
    if (!receiver) return res.json({ success: false, error: "Receiver not found" });
    if (sender.isBanned) return res.json({ success: false, error: "You are banned from using this bot." });
    var privileged = (await isAdmin(sId)) || (await isWhitelisted(sId));
    var unlimited = await getConfig("quick_pay_unlimited", true);
    var negativeAllowed = await getConfig("quick_pay_negative_balance", false);
    var skipBalance = privileged && unlimited !== false;
    if (!skipBalance && negativeAllowed !== true && (sender.balance || 0) < amt) return res.json({ success: false, error: "Insufficient balance" });
    var taxPercent = Number(await getConfig("quick_pay_tax_percent", 0)) || 0;
    var taxAmount = taxPercent > 0 ? Math.round(((amt * taxPercent) / 100) * 100) / 100 : 0;
    var receivedAmount = Math.round((amt - taxAmount) * 100) / 100;
    if (!skipBalance) {
      sender.balance -= amt;
      await sender.save();
      await logBalanceHistory(sId, "Quick Pay to " + rId + " (MiniApp)", -amt);
    } else {
      await logBalanceHistory(sId, "Admin Quick Pay to " + rId + " (MiniApp) - Unlimited", 0);
    }
    receiver.balance = (receiver.balance || 0) + receivedAmount;
    await receiver.save();
    await logBalanceHistory(rId, "Quick Pay from " + sId + " (MiniApp)", receivedAmount);
    if (taxAmount > 0) {
      var ownerId = await getConfig("owner_id", MAIN_OWNER_ID);
      await User.findOneAndUpdate({ userId: ownerId }, { $inc: { balance: taxAmount } });
      await logBalanceHistory(ownerId, "Quick Pay Tax from " + sId + " (MiniApp)", taxAmount);
    }
    try {
      var senderLink = '<a href="tg://user?id=' + sId + '">' + escapeHtml(sender.firstName || "User") + "</a>";
      await bot.api.sendMessage(rId, "💸 " + toSmallCaps("You Received") + " " + RUPEE + receivedAmount.toFixed(2) + " " + toSmallCaps("From") + " " + senderLink, { parse_mode: "HTML", link_preview_options: { is_disabled: true } }).catch(() => { });
    } catch (e) { }
    res.json({ success: true, message: "Payment sent!", newBalance: skipBalance ? sender.balance : sender.balance, taxAmount: taxAmount, receivedAmount: receivedAmount });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

async function getMiniAppTaskAlertTarget(task) {
  if (task && task.alertChannel && task.alertChannel !== "Not Set") return task.alertChannel;
  var defaultChannel = await getConfig("default_task_alert_channel", "Not Set");
  if (defaultChannel && defaultChannel !== "Not Set") return defaultChannel;
  return await getConfig("owner_id", MAIN_OWNER_ID);
}

async function checkMiniAppTaskSubmission(taskId, uid) {
  var task = await Task.findOne({ taskId: taskId }).lean();
  if (!task || task.isActive === false || task.isComplete !== true) return { error: "Task not found" };
  if (task.expiresAt && new Date(task.expiresAt) <= new Date()) return { error: "Task expired" };
  return { task: task };
}

app.post("/miniapp/api/submit-task", async (req, res) => {
  var submissionId = "";
  var alertSent = false;
  try {
    var body = req.body || {};
    var uid = parseMiniAppUserId(body.userId);
    var taskId = String(body.taskId || "");
    if (!uid) return res.json({ success: false, error: "Invalid user" });
    if (!assertMiniAppOwnership(req, res, uid)) return;
    var check = await checkMiniAppTaskSubmission(taskId, uid);
    if (check.error) return res.json({ success: false, error: check.error });
    var task = check.task;
    var base64 = String(body.photoBase64 || "").replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");
    var buffer = null;
    try { buffer = Buffer.from(base64, "base64"); } catch (e) { }
    if (!buffer || buffer.length < 100) return res.json({ success: false, error: "Invalid screenshot" });
    if (buffer.length > 8 * 1024 * 1024) return res.json({ success: false, error: "Screenshot too large" });
    var user = await User.findOne({ userId: uid }).lean();
    var userName = (user && user.firstName) || "User";
    submissionId = Math.floor(100000 + Math.random() * 900000).toString() + Date.now().toString().slice(-4);
    var photoProofKey = "photo:" + crypto.createHash("sha256").update(buffer).digest("hex");
    var createdSubmission = await createTaskSubmissionRecord({ submissionId: submissionId, userId: uid, userName: userName, username: String((user && user.username) || "").replace(/^@/, ""), taskId: task.taskId, taskTitle: task.title, reward: task.reward, photoFileId: "MINIAPP_PENDING:" + submissionId, status: "Pending" }, task, photoProofKey);
    if (!createdSubmission) return res.json({ success: false, error: "This screenshot was already submitted for this task." });
    var target = await getMiniAppTaskAlertTarget(task);
    var userLink = '<a href="tg://user?id=' + uid + '">' + escapeHtml(userName) + " (" + uid + ")</a>";
    var caption = "<b>Task screenshot submitted for review (Mini App)</b>\n\nSubmission ID: <code>" + escapeHtml(submissionId) + "</code>\nUser: " + userLink + "\nUsername: " + (user && user.username ? "@" + escapeHtml(String(user.username).replace(/^@/, "")) : "Not set") + "\nUser ID: <code>" + uid + "</code>\nTask: " + escapeHtml(task.title) + "\nTask ID: <code>" + escapeHtml(task.taskId) + "</code>\nReward: " + taskRewardDisplay(task);
    var kb = taskReviewKeyboard(submissionId, true, "", uid);
    var sent = null;
    try { sent = await bot.api.sendPhoto(target, new InputFile(buffer, "task-screenshot.jpg"), { caption: caption, parse_mode: "HTML", reply_markup: kb }); } catch (e) { }
    if (!sent) {
      var ownerId = await getConfig("owner_id", MAIN_OWNER_ID);
      if (String(target) !== String(ownerId)) {
        try { sent = await bot.api.sendPhoto(ownerId, new InputFile(buffer, "task-screenshot.jpg"), { caption: caption, parse_mode: "HTML", reply_markup: kb }); } catch (e) { }
      }
    }
    alertSent = !!(sent && sent.photo && sent.photo.length);
    if (!alertSent) {
      await TaskSubmission.deleteOne({ submissionId: submissionId, status: "Pending" }).catch(() => { });
      return res.json({ success: false, error: "Failed to submit screenshot. Please try again from the bot." });
    }
    var photoFileId = sent.photo[sent.photo.length - 1].file_id;
    await TaskSubmission.updateOne({ submissionId: submissionId, status: "Pending" }, { $set: { photoFileId: photoFileId } });
    res.json({ success: true, submissionId: submissionId, message: "Submitted!" });
  } catch (e) {
    if (submissionId && !alertSent) await TaskSubmission.deleteOne({ submissionId: submissionId, status: "Pending" }).catch(() => { });
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/miniapp/api/submit-refer", async (req, res) => {
  try {
    var body = req.body || {};
    var uid = parseMiniAppUserId(body.userId);
    var taskId = String(body.taskId || "");
    var referValue = String(body.referValue || "").trim();
    if (!uid) return res.json({ success: false, error: "Invalid user" });
    if (!assertMiniAppOwnership(req, res, uid)) return;
    if (!referValue) return res.json({ success: false, error: "Enter refer link or ID" });
    if (referValue.length > 500) return res.json({ success: false, error: "Refer value too long" });
    var check = await checkMiniAppTaskSubmission(taskId, uid);
    if (check.error) return res.json({ success: false, error: check.error });
    var task = check.task;
    var user = await User.findOne({ userId: uid }).lean();
    var userName = (user && user.firstName) || "User";
    var result = await createTaskReferralSubmissions(task, uid, userName, referValue, (user && user.username) || "");
    if (result.error === "too_many") return res.json({ success: false, error: "Submit at most 20 IDs in one message" });
    if (result.error === "multiple_ids_only") return res.json({ success: false, error: "For multiple IDs, send only numeric IDs, one per line" });
    if (result.error === "duplicate_in_batch") return res.json({ success: false, error: "The same ID appears more than once in your message" });
    if (result.error || !result.records.length) return res.json({ success: false, error: "This ID or referral was already submitted for this task" });
    var target = await getMiniAppTaskAlertTarget(task);
    var itemLines = result.records.map(function(record, itemIndex) {
      var value = String(record.photoFileId || "").replace(/^REFER:\s*/, "");
      return (itemIndex + 1) + ". <code>" + escapeHtml(value) + "</code> · Submission ID <code>" + escapeHtml(record.submissionId) + "</code>";
    });
    var header = result.batchId ? "<b>Task referral batch submitted (Mini App)</b> · " + result.records.length + " IDs · Batch <code>" + escapeHtml(result.batchId) + "</code>" : "<b>Task referral submitted (Mini App)</b>";
    var userLink = '<a href="tg://user?id=' + uid + '">' + escapeHtml(userName) + " (" + uid + ")</a>";
    var msgText = header + "\n\nUser: " + userLink + "\nUsername: " + (user && user.username ? "@" + escapeHtml(String(user.username).replace(/^@/, "")) : "Not set") + "\nUser ID: <code>" + uid + "</code>\nTask: " + escapeHtml(task.title) + "\nTask ID: <code>" + escapeHtml(task.taskId) + "</code>\nReward: " + taskRewardDisplay(task) + "\n\n<b>Submitted IDs / links:</b>\n" + itemLines.join("\n");
    try { await bot.api.sendMessage(target, msgText, { parse_mode: "HTML", reply_markup: taskReviewKeyboard(result.records[0].submissionId, false, result.batchId, uid) }).catch(() => { }); } catch (e) { }
    res.json({ success: true, submissionId: result.batchId || result.records[0].submissionId, submissionIds: result.records.map(function(record) { return record.submissionId; }), items: result.records.length, duplicates: result.duplicates, message: "Refer submitted!" });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/gift/redeem", async (req, res) => {
  try {
    var body = req.body || {};
    var uid = parseMiniAppUserId(body.userId);
    var code = String(body.code || "").trim();
    if (!uid) return res.json({ success: false, error: "Invalid user" });
    if (!assertMiniAppOwnership(req, res, uid)) return;
    if (!code) return res.json({ success: false, error: "Enter a gift code" });
    var result = await claimGiftCode(uid, code, "Mini App");
    if (result.error) return res.json({ success: false, error: result.error });
    res.json({ success: true, message: result.gift.claimMessage || "Code claimed successfully!" });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/upi/verify", async (req, res) => {
  try {
    var body = req.body || {};
    var uid = parseMiniAppUserId(body.userId);
    var amt = parseFloat(body.amount);
    var cleanUtr = String(body.utr || "").trim();
    var payUpiId = String(body.upiId || "").trim();
    if (!uid) return res.json({ success: false, error: "Invalid user" });
    if (!assertMiniAppOwnership(req, res, uid)) return;
    if (!(await getAddFundEnabled())) return res.json({ success: false, error: "Deposit is currently unavailable. Please contact support." });
    var minAmt = Number(await getConfig("auto_upi_min", 5)) || 5;
    var maxAmt = Number(await getConfig("auto_upi_max", 200)) || 200;
    if (isNaN(amt) || amt < minAmt || amt > maxAmt) return res.json({ success: false, error: "Amount must be " + RUPEE + minAmt + "-" + RUPEE + maxAmt });
    if (!cleanUtr || !/^[0-9A-Za-z]{8,}$/.test(cleanUtr)) return res.json({ success: false, error: "Invalid UTR" });
    var existing = await UPIPayment.findOne({ utr: cleanUtr, status: { $in: ["Pending", "Approved"] } }).lean();
    if (existing) return res.json({ success: false, error: "UTR already used" });
    var user = await User.findOne({ userId: uid }).lean();
    var orderId = "ORD" + Date.now() + Math.floor(Math.random() * 1000);
    // SECURITY: auto-credit only when an admin explicitly enables
    // auto_upi_verify. By default deposits wait for manual approval.
    var autoVerify = (await getConfig("auto_upi_verify", false)) === true;
    var now = new Date();
    var finalUpiId = payUpiId || (await getConfig("auto_upi_id", "")) || "";
    await UPIPayment.create({
      orderId: orderId, userId: uid, amount: amt, utr: cleanUtr, upiId: finalUpiId,
      status: autoVerify ? "Approved" : "Pending", source: "miniapp",
      verifiedAt: autoVerify ? now : null, approvedBy: autoVerify ? "Auto (MiniApp)" : ""
    });
    await AddFund.create({
      requestId: orderId, orderId: orderId, userId: uid, userName: (user && user.firstName) || "User",
      amount: amt, method: "UPI", proofFileId: cleanUtr, utr: cleanUtr,
      status: autoVerify ? "Approved" : "Pending", approvedBy: autoVerify ? "Auto (MiniApp)" : "", approvedAt: autoVerify ? now : null
    });
    var payoutChannel = await getConfig("payout_channel", null);
    var notifyTarget = (payoutChannel && payoutChannel !== "Not Set") ? payoutChannel : (await getConfig("owner_id", MAIN_OWNER_ID));
    if (autoVerify) {
      var taxPercent = Math.max(0, Number(await getConfig("deposit_tax_percent", 0)) || 0);
      var creditAmount = Math.round(amt * (1 - taxPercent / 100) * 100) / 100;
      var creditedUser = await getUser(uid);
      creditedUser.balance = (creditedUser.balance || 0) + creditAmount;
      await creditedUser.save();
      await logBalanceHistory(uid, "UPI Deposit (UTR: " + cleanUtr + ") (MiniApp)", creditAmount);
      try {
        await bot.api.sendMessage(notifyTarget, "💰 <b>New UPI Deposit (MiniApp)</b>\n\n<b>User:</b> " + escapeHtml((user && user.firstName) || "User") + "\n<b>ID:</b> <code>" + uid + "</code>\n<b>Paid:</b> " + RUPEE + amt.toFixed(2) + "\n<b>Tax:</b> " + taxPercent + "%\n<b>Credited:</b> " + RUPEE + creditAmount.toFixed(2) + "\n<b>UTR:</b> <code>" + escapeHtml(cleanUtr) + "</code>\n<b>Status:</b> Auto-Approved\n<b>Date:</b> " + formatDateTime(now), { parse_mode: "HTML" }).catch(() => { });
        await bot.api.sendMessage(uid, "✅ <b>Deposit Auto-Approved!</b>\n\n💰 Added: " + RUPEE + creditAmount.toFixed(2) + "\n🔐 UTR: <code>" + escapeHtml(cleanUtr) + "</code>", { parse_mode: "HTML" }).catch(() => { });
      } catch (e) { }
      return res.json({ success: true, message: "Deposit approved", newBalance: creditedUser.balance, orderId: orderId, status: "Approved" });
    }
    var kb = { inline_keyboard: [[{ text: "✅ Approve", callback_data: "upi_app_" + orderId, style: "success" }, { text: "❌ Reject", callback_data: "upi_rej_" + orderId, style: "danger" }]] };
    try {
      await bot.api.sendMessage(notifyTarget, "💰 <b>UPI Deposit Request (MiniApp)</b>\n\n<b>User:</b> " + escapeHtml((user && user.firstName) || "User") + "\n<b>ID:</b> <code>" + uid + "</code>\n<b>Amount:</b> " + RUPEE + amt.toFixed(2) + "\n<b>UTR:</b> <code>" + escapeHtml(cleanUtr) + "</code>\n<b>Order:</b> <code>" + orderId + "</code>", { parse_mode: "HTML", reply_markup: kb }).catch(() => { });
    } catch (e) { }
    res.json({ success: true, message: "Pending admin approval", newBalance: 0, orderId: orderId, status: "Pending" });
  } catch (e) { console.error("UPI verify error:", e.message); res.json({ success: false, error: e.message }); }
});

// ============================================================
// 📱 MINI APP APIs — DEVICE VERIFICATION
// ============================================================
app.get("/miniapp/api/verify/:userId", async (req, res) => {
  try {
    var uid = parseMiniAppUserId(req.params.userId);
    if (!uid) return res.json({ success: false, error: "User not found" });
    if (!assertMiniAppOwnership(req, res, uid)) return;
    var verifyEnabled = (await getConfig("verification_enabled", false)) === true;
    var rec = await Verification.findOne({ userId: uid }).lean();
    var botName = (bot.botInfo && bot.botInfo.username) ? "@" + bot.botInfo.username : (await getConfig("bot_username", ""));
    res.json({
      success: true,
      verified: rec ? rec.verified === true : false,
      verifyEnabled: verifyEnabled,
      botName: botName || "",
      botPhotoUrl: await getBotPhotoUrl()
    });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/verify/submit", async (req, res) => {
  try {
    var body = req.body || {};
    var uid = parseMiniAppUserId(body.userId);
    var deviceHash = String(body.deviceHash || "").trim();
    if (!uid) return res.json({ success: false, error: "Invalid user" });
    if (!assertMiniAppOwnership(req, res, uid)) return;
    var user = await getUser(uid);
    if (!deviceHash) return res.json({ success: true, verified: false, reason: "Device info missing. Please reopen the Mini App." });
    await Verification.findOneAndUpdate(
      { userId: uid },
      { $set: { deviceHash: deviceHash, verified: true, verifiedAt: new Date(), reason: "" } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    res.json({ success: true, verified: true });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

// ============================================================
// 👑 MINI APP APIs — ADMIN
// ============================================================
app.get("/miniapp/api/admin/pending-withdrawals", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var wds = await Withdrawal.find({ status: "Pending" }).sort({ createdAt: -1 }).limit(100).lean();
    res.json({ success: true, withdrawals: wds });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/admin/approve-wd/:id", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var pending = await Withdrawal.findOne({ withdrawalId: req.params.id }).lean();
    if (!pending || pending.status !== "Pending") return res.json({ success: false, error: "Already processed" });
    var processTime = new Date();
    var adminTag = "MiniApp Admin (" + adminId + ")";
    var txnNumber = pending.txnNumber || generateTxnNumber();
    var wd = await Withdrawal.findOneAndUpdate({ withdrawalId: req.params.id, status: "Pending" }, {
      $set: { status: "Approved", txnNumber: txnNumber, approvedBy: adminTag, approvedAt: processTime }
    }, { new: true });
    if (!wd) return res.json({ success: false, error: "Already processed" });
    await LiveFund.findOneAndUpdate({ key: "main_fund" }, { $inc: { usedFund: wd.amount } }, { upsert: true });
    await logAdminAction(adminId, "MiniApp Admin", "Withdrawal Approved", String(wd.withdrawalId), wd.amount, wd.userId);
    var receiptUrl = getServerBaseUrl() + "/receipt/" + wd.withdrawalId;
    var netAmount = Number(wd.netAmount);
    if (!Number.isFinite(netAmount)) netAmount = Number(wd.amount) - Number(wd.taxAmount || 0);
    await bot.api.sendMessage(wd.userId, buildSuccessMessage(netAmount, halfMaskDetails(wd.method, wd.details), wd.txnNumber, processTime, wd.method), {
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[{ text: "✅ Check Status", url: receiptUrl, style: "success" }]] }
    }).catch(() => { });
    await updatePayoutChannelMessage(wd, "approved", adminTag, processTime);
    res.json({ success: true });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/admin/reject-wd/:id", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var pending = await Withdrawal.findOne({ withdrawalId: req.params.id }).lean();
    if (!pending || pending.status !== "Pending") return res.json({ success: false, error: "Already processed" });
    var processTime = new Date();
    var adminTag = "MiniApp Admin (" + adminId + ")";
    var wd = await Withdrawal.findOneAndUpdate({ withdrawalId: req.params.id, status: "Pending" }, {
      $set: { status: "Rejected", approvedBy: adminTag, approvedAt: processTime }
    }, { new: true });
    if (!wd) return res.json({ success: false, error: "Already processed" });
    var user = await refundPendingWithdrawal(wd, "Rejected");
    await logAdminAction(adminId, "MiniApp Admin", "Withdrawal Rejected", String(wd.withdrawalId), wd.amount, wd.userId);
    await bot.api.sendMessage(wd.userId,
      "❌ <b>Withdrawal Rejected</b>\n\n💰 " + RUPEE + Number(wd.amount).toFixed(2) + "\n💵 Refunded balance: " + formatBalance(user.balance),
      { parse_mode: "HTML" }
    ).catch(() => { });
    await updatePayoutChannelMessage(wd, "rejected", adminTag, processTime);
    res.json({ success: true });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.get("/miniapp/api/admin/pending-addfunds", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var afs = await AddFund.find({ status: "Pending" }).sort({ createdAt: -1 }).limit(100).lean();
    var knownIds = afs.map(function(a) { return a.requestId; });
    var upis = await UPIPayment.find({ status: "Pending", orderId: { $nin: knownIds } }).sort({ createdAt: -1 }).limit(100).lean();
    var merged = afs.slice();
    for (var i = 0; i < upis.length; i++) {
      var u = upis[i];
      var ownerUser = await User.findOne({ userId: u.userId }).lean();
      merged.push({ requestId: u.orderId, orderId: u.orderId, userId: u.userId, userName: (ownerUser && ownerUser.firstName) || "User", amount: u.amount, method: "UPI", proofFileId: u.utr || "", utr: u.utr || "", status: u.status, createdAt: u.createdAt });
    }
    merged.sort(function(a, b) { return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(); });
    res.json({ success: true, addFunds: merged.slice(0, 100) });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

async function findAddFundById(id) {
  var af = await AddFund.findOne({ requestId: id });
  var upi = await UPIPayment.findOne({ orderId: id });
  return { af: af, upi: upi };
}

app.post("/miniapp/api/admin/approve-af/:id", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var found = await findAddFundById(req.params.id);
    var af = found.af, upi = found.upi;
    if (!af && !upi) return res.json({ success: false, error: "Request not found" });
    if (af && af.status !== "Pending") return res.json({ success: false, error: "Already processed" });
    var now = new Date(); var tag = "MiniApp Admin (" + adminId + ")"; var claim;
    if (upi) claim = await UPIPayment.findOneAndUpdate({ orderId: req.params.id, status: "Pending" }, { $set: { status: "Approved", verifiedAt: now, approvedBy: tag } }, { new: true });
    else claim = await AddFund.findOneAndUpdate({ requestId: req.params.id, status: "Pending" }, { $set: { status: "Approved", approvedBy: tag, approvedAt: now } }, { new: true });
    if (!claim) return res.json({ success: false, error: "Already processed" });
    var amount = Number(af ? af.amount : upi.amount); var uid = af ? af.userId : upi.userId;
    if (af && upi) await AddFund.updateOne({ requestId: req.params.id, status: "Pending" }, { $set: { status: "Approved", approvedBy: tag, approvedAt: now } });
    var tax = upi ? Math.max(0, Number(await getConfig("deposit_tax_percent", 0)) || 0) : 0;
    var credit = Math.round(amount * (1 - tax / 100) * 100) / 100;
    var user = await User.findOneAndUpdate({ userId: uid }, { $inc: { balance: credit } }, { new: true });
    if (!user) return res.json({ success: false, error: "User missing; request marked processed" });
    await logBalanceHistory(uid, "Add Fund Approved (#" + req.params.id + ")", credit);
    await logAdminAction(adminId, "MiniApp Admin", "Add Fund Approved", String(req.params.id), credit, uid);
    await bot.api.sendMessage(uid, "✅ <b>Add Fund Approved!</b>\n\n💰 " + RUPEE + credit.toFixed(2) + " added\n💵 New Balance: " + RUPEE + Number(user.balance).toFixed(2), { parse_mode: "HTML" }).catch(() => { });
    res.json({ success: true, newBalance: user.balance });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/admin/reject-af/:id", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var found = await findAddFundById(req.params.id); var af = found.af, upi = found.upi;
    if (!af && !upi) return res.json({ success: false, error: "Request not found" });
    if (af && af.status !== "Pending") return res.json({ success: false, error: "Already processed" });
    var tag = "MiniApp Admin (" + adminId + ")"; var claim;
    if (upi) claim = await UPIPayment.findOneAndUpdate({ orderId: req.params.id, status: "Pending" }, { $set: { status: "Rejected", approvedBy: tag } }, { new: true });
    else claim = await AddFund.findOneAndUpdate({ requestId: req.params.id, status: "Pending" }, { $set: { status: "Rejected", approvedBy: tag, approvedAt: new Date() } }, { new: true });
    if (!claim) return res.json({ success: false, error: "Already processed" });
    var amount = Number(af ? af.amount : upi.amount); var uid = af ? af.userId : upi.userId;
    if (af && upi) await AddFund.updateOne({ requestId: req.params.id, status: "Pending" }, { $set: { status: "Rejected", approvedBy: tag, approvedAt: new Date() } });
    await logAdminAction(adminId, "MiniApp Admin", "Add Fund Rejected", String(req.params.id), amount, uid);
    await bot.api.sendMessage(uid, "❌ <b>Add Fund Rejected</b>\n\n💰 " + RUPEE + amount.toFixed(2), { parse_mode: "HTML" }).catch(() => { });
    res.json({ success: true });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.get("/miniapp/api/admin/pending-submissions", async (req, res) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate");
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var subs = await TaskSubmission.find({ status: "Pending" }).sort({ createdAt: -1 }).limit(100).lean();
    res.json({ success: true, submissions: subs });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/admin/approve-sub/:id", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var result = await approveTaskSubmission(req.params.id, adminId, "MiniApp Admin");
    if (result.error) return res.json({ success: false, error: result.error === "busy" ? "Approval is processing; try again." : "Already processed" });
    var user = await User.findOne({ userId: result.submission.userId }).lean();
    res.json({ success: true, reward: result.reward, approvedCount: result.approvedCount, newBalance: user ? user.balance : null });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/admin/approve-submission-batch/:id", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var source = await TaskSubmission.findOne({ submissionId: req.params.id }).lean();
    if (!source || !source.batchId) return res.json({ success: false, error: "Submission batch not found" });
    var pending = await TaskSubmission.find({ batchId: source.batchId, status: "Pending" }).sort({ createdAt: 1 }).limit(50).select("submissionId").lean();
    var approved = 0, totalReward = 0;
    for (var item of pending) {
      var result = await approveTaskSubmission(item.submissionId, adminId, "MiniApp Admin");
      if (!result.error) { approved += 1; totalReward += result.reward; }
    }
    res.json({ success: approved > 0, approved: approved, totalReward: totalReward, error: approved ? "" : "No pending IDs were approved" });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/admin/approve-user-task/:id", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var source = await TaskSubmission.findOne({ submissionId: req.params.id }).lean();
    if (!source) return res.json({ success: false, error: "Submission not found" });
    var pending = await TaskSubmission.find({ taskId: source.taskId, userId: source.userId, status: "Pending" }).sort({ createdAt: 1 }).limit(50).select("submissionId").lean();
    var approved = 0, totalReward = 0;
    for (var item of pending) {
      var result = await approveTaskSubmission(item.submissionId, adminId, "MiniApp Admin");
      if (!result.error) { approved += 1; totalReward += result.reward; }
    }
    res.json({ success: approved > 0, approved: approved, totalReward: totalReward, error: approved ? "" : "No pending submissions were approved" });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/admin/reject-submission-batch/:id", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var source = await TaskSubmission.findOne({ submissionId: req.params.id }).lean();
    if (!source || !source.batchId) return res.json({ success: false, error: "Submission batch not found" });
    var result = await rejectTaskSubmissionSet({ batchId: source.batchId }, adminId, "MiniApp Admin");
    res.json({ success: result.rejected > 0, rejected: result.rejected, error: result.rejected ? "" : "No pending IDs were rejected" });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/admin/reject-user-task/:id", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var source = await TaskSubmission.findOne({ submissionId: req.params.id }).lean();
    if (!source) return res.json({ success: false, error: "Submission not found" });
    var result = await rejectTaskSubmissionSet({ taskId: source.taskId, userId: source.userId }, adminId, "MiniApp Admin");
    res.json({ success: result.rejected > 0, rejected: result.rejected, error: result.rejected ? "" : "No pending submissions were rejected" });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/admin/reject-sub/:id", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var sub = await TaskSubmission.findOne({ submissionId: req.params.id });
    if (!sub || sub.status !== "Pending") return res.json({ success: false, error: "Already processed" });
    sub.status = "Rejected";
    await sub.save();
    await logAdminAction(adminId, "MiniApp Admin", "Task Rejected", sub.taskTitle, sub.reward, sub.userId);
    try { await bot.api.sendMessage(sub.userId, "<b>Task Rejected</b>\n\nTask: " + escapeHtml(sub.taskTitle) + "\nReward: " + RUPEE + sub.reward, { parse_mode: "HTML" }).catch(() => { }); } catch (e) { }
    res.json({ success: true });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.get("/miniapp/api/admin/all-users", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var users = await User.find({}).sort({ balance: -1 }).limit(200).lean();
    users.forEach(function(u) { delete u.gatewayNumbers; });
    res.json({ success: true, users: users });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/admin/settings/update", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var body = req.body || {};
    var key = String(body.key || "").trim();
    var value = body.value;
    if (MINIAPP_SETTING_KEYS.indexOf(key) < 0) return res.json({ success: false, error: "Invalid setting key" });
    if (MINIAPP_NUMERIC_SETTING_KEYS.indexOf(key) >= 0) {
      value = parseFloat(value);
      if (isNaN(value) || value < 0) return res.json({ success: false, error: "Enter a valid number" });
      if (key === "tax_percent" && value > 50) return res.json({ success: false, error: "Tax must be 0-50%" });
      if (key === "quick_pay_tax_percent" && value > 50) return res.json({ success: false, error: "Tax must be 0-50%" });
    } else if (typeof value === "string") {
      value = value.trim().slice(0, 500);
    } else if (typeof value !== "boolean" && value !== null) {
      value = String(value);
    }
    await setConfig(key, value);
    res.json({ success: true, key: key, value: value });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/admin/save-config", async (req, res) => {
  try {
    req.__adminBodyUserId = true;
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var body = req.body || {};
    var key = String(body.key || "").trim();
    var value = typeof body.value === "string" ? body.value.trim().slice(0, 500) : body.value;
    if (MINIAPP_SETTING_KEYS.indexOf(key) < 0) return res.json({ success: false, error: "Invalid config key" });
    if (MINIAPP_NUMERIC_SETTING_KEYS.indexOf(key) >= 0) {
      value = parseFloat(value);
      if (isNaN(value) || value < 0) return res.json({ success: false, error: "Enter a valid number" });
    }
    await setConfig(key, value);
    res.json({ success: true, key: key, value: value });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/admin/add-balance", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var body = req.body || {};
    var targetId = parseMiniAppUserId(body.userId);
    var amt = parseFloat(body.amount);
    if (!targetId) return res.json({ success: false, error: "Enter valid User ID" });
    if (!Number.isFinite(amt) || amt <= 0) return res.json({ success: false, error: "Enter valid amount" });
    var user = await User.findOneAndUpdate(
      { userId: targetId },
      { $inc: { balance: amt }, $setOnInsert: { walletId: String(targetId) } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );
    await logBalanceHistory(targetId, "Admin Added Balance (MiniApp)", amt);
    await logAdminAction(adminId, "MiniApp Admin", "Balance Added", "", amt, targetId);
    try { await bot.api.sendMessage(targetId, "💰 <b>Balance Added!</b>\n\nAmount: " + RUPEE + amt.toFixed(2) + "\nNew Balance: " + RUPEE + user.balance.toFixed(2), { parse_mode: "HTML" }).catch(() => { }); } catch (e) { }
    res.json({ success: true, newBalance: user.balance });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/admin/remove-balance", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var body = req.body || {};
    var targetId = parseMiniAppUserId(body.userId);
    var amt = parseFloat(body.amount);
    if (!targetId) return res.json({ success: false, error: "Enter valid User ID" });
    if (!Number.isFinite(amt) || amt <= 0) return res.json({ success: false, error: "Enter valid amount" });
    var user = await User.findOneAndUpdate(
      { userId: targetId },
      { $inc: { balance: -amt }, $setOnInsert: { walletId: String(targetId) } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );
    await logBalanceHistory(targetId, "Admin Removed Balance (MiniApp)", -amt);
    await logAdminAction(adminId, "MiniApp Admin", "Balance Removed", "", amt, targetId);
    try { await bot.api.sendMessage(targetId, "💸 <b>Balance Removed</b>\n\nAmount: " + RUPEE + amt.toFixed(2) + "\nNew Balance: " + RUPEE + user.balance.toFixed(2), { parse_mode: "HTML" }).catch(() => { }); } catch (e) { }
    res.json({ success: true, newBalance: user.balance });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.get("/miniapp/api/admin/gift-codes", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var gifts = await GiftCode.find({ type: "redeem" }).sort({ createdAt: -1 }).limit(100).lean();
    var settings = await getGiftSettings();
    res.json({ success: true, codes: gifts.map(function(gift) {
      return { code: gift.code, amount: Number(gift.amount || 0), minReferrals: Number(gift.minReferrals || 0), maxUses: Number(gift.maxUses || 1), claimedCount: (gift.usedUsers || []).length, claimMessage: gift.claimMessage || "Code claimed successfully!", isActive: gift.isActive !== false, createdAt: gift.createdAt };
    }), settings: settings });
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

app.post("/miniapp/api/admin/gift-codes/save", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var body = req.body || {};
    var code = normalizeGiftCode(body.code);
    var amount = Number(body.amount);
    var minReferrals = Number(body.minReferrals || 0);
    var maxUses = Number(body.maxUses || 1);
    var claimMessage = String(body.claimMessage == null ? "Code claimed successfully!" : body.claimMessage).trim().slice(0, 500) || "Code claimed successfully!";
    var originalCode = normalizeGiftCode(body.originalCode || "");
    if (!isValidGiftCode(code)) return res.json({ success: false, error: "Code must be 3–40 letters, numbers, hyphens or underscores" });
    if (originalCode && !isValidGiftCode(originalCode)) return res.json({ success: false, error: "Original gift code is invalid" });
    if (!Number.isFinite(amount) || amount < 0 || amount > 1000000000) return res.json({ success: false, error: "Enter a valid reward amount (0 or more)" });
    if (!Number.isSafeInteger(minReferrals) || minReferrals < 0 || minReferrals > 10000000) return res.json({ success: false, error: "Minimum referrals must be a whole number of 0 or more" });
    if (!Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 10000000) return res.json({ success: false, error: "Claim limit must be a whole number of at least 1" });
    if (originalCode) {
      var current = await GiftCode.findOne({ code: { $regex: "^" + originalCode + "$", $options: "i" }, type: "redeem" });
      if (!current) return res.json({ success: false, error: "Gift code not found" });
      if (maxUses < (current.usedUsers || []).length) return res.json({ success: false, error: "Claim limit cannot be lower than the number of claims already made" });
      var collision = await GiftCode.findOne({ code: { $regex: "^" + code + "$", $options: "i" }, type: "redeem", _id: { $ne: current._id } }).lean();
      if (collision) return res.json({ success: false, error: "That gift code already exists" });
      current.code = code;
      current.amount = amount;
      current.minReferrals = minReferrals;
      current.maxUses = maxUses;
      current.claimMessage = claimMessage;
      current.updatedAt = new Date();
      await current.save();
      await logAdminAction(adminId, "MiniApp Admin", "Gift Code Updated", code, amount);
      return res.json({ success: true, message: "Gift code updated" });
    }
    if (await GiftCode.exists({ code: { $regex: "^" + code + "$", $options: "i" }, type: "redeem" })) return res.json({ success: false, error: "That gift code already exists" });
    await GiftCode.create({ code: code, amount: amount, type: "redeem", minReferrals: minReferrals, maxUses: maxUses, usedUsers: [], claimMessage: claimMessage, isActive: true });
    await logAdminAction(adminId, "MiniApp Admin", "Gift Code Created", code, amount);
    res.json({ success: true, message: "Gift code created" });
  } catch (error) {
    res.status(500).json({ success: false, error: error && error.code === 11000 ? "That gift code already exists" : error.message });
  }
});

app.post("/miniapp/api/admin/gift-codes/toggle/:code", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var code = normalizeGiftCode(req.params.code);
    if (!isValidGiftCode(code)) return res.json({ success: false, error: "Invalid gift code" });
    var gift = await GiftCode.findOne({ code: { $regex: "^" + code + "$", $options: "i" }, type: "redeem" });
    if (!gift) return res.json({ success: false, error: "Gift code not found" });
    gift.isActive = gift.isActive === false;
    gift.updatedAt = new Date();
    await gift.save();
    await logAdminAction(adminId, "MiniApp Admin", gift.isActive ? "Gift Code Enabled" : "Gift Code Disabled", code, 0);
    res.json({ success: true, isActive: gift.isActive });
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

app.post("/miniapp/api/admin/gift-codes/delete/:code", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var code = normalizeGiftCode(req.params.code);
    if (!isValidGiftCode(code)) return res.json({ success: false, error: "Invalid gift code" });
    var result = await GiftCode.deleteOne({ code: { $regex: "^" + code + "$", $options: "i" }, type: "redeem" });
    if (!result.deletedCount) return res.json({ success: false, error: "Gift code not found" });
    await logAdminAction(adminId, "MiniApp Admin", "Gift Code Deleted", code, 0);
    res.json({ success: true });
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

app.post("/miniapp/api/admin/gift-codes/settings", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var body = req.body || {};
    var channelId = String(body.channelId || "").trim();
    if (!channelId) {
      await setConfig("gift_code_channel_id", "");
      await setConfig("gift_code_channel_title", "Not set");
      await setConfig("gift_code_notify_enabled", false);
      return res.json({ success: true, settings: await getGiftSettings() });
    }
    try {
      var chat = await bot.api.getChat(channelId);
      if (["channel", "group", "supergroup"].indexOf(chat.type) < 0) return res.json({ success: false, error: "Use a Telegram group or channel" });
      var me = await bot.api.getMe();
      var member = await bot.api.getChatMember(chat.id, me.id);
      if (!member || (member.status !== "administrator" && member.status !== "creator")) return res.json({ success: false, error: "Add the bot as an administrator to that group/channel" });
      await setConfig("gift_code_channel_id", String(chat.id));
      await setConfig("gift_code_channel_title", chat.title || chat.username || String(chat.id));
      if (body.notifyEnabled != null) await setConfig("gift_code_notify_enabled", body.notifyEnabled === true);
      await logAdminAction(adminId, "MiniApp Admin", "Gift Proof Channel Updated", String(chat.id), 0);
      res.json({ success: true, settings: await getGiftSettings() });
    } catch (error) { res.json({ success: false, error: error.message || "Could not access that channel" }); }
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

app.post("/miniapp/api/admin/gateway/create", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var body = req.body || {};
    var name = String(body.name || "").trim();
    var url = String(body.url || body.url_template || "").trim();
    if (!name) return res.json({ success: false, error: "Enter gateway name" });
    if (!/^https?:\/\//i.test(url)) return res.json({ success: false, error: "Invalid URL" });
    var existing = await Gateway.findOne({ name: name });
    if (existing) {
      existing.url = url;
      if (body.minAmount != null) existing.minAmount = parseFloat(body.minAmount) || 0;
      if (body.maxAmount != null) existing.maxAmount = parseFloat(body.maxAmount) || 0;
      if (body.taxPercent != null) existing.taxPercent = parseFloat(body.taxPercent) || 0;
      existing.updatedAt = new Date();
      await existing.save();
      return res.json({ success: true, message: "Gateway updated" });
    }
    await Gateway.create({
      name: name, url: url, url_template: "",
      isActive: true,
      minAmount: parseFloat(body.minAmount) || 0,
      maxAmount: parseFloat(body.maxAmount) || 0,
      taxPercent: parseFloat(body.taxPercent) || 0,
      taxSlabs: [], createdBy: adminId
    });
    res.json({ success: true, message: "Gateway added" });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/admin/gateway/toggle/:name", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var name = String(req.params.name || (req.body && req.body.name) || "");
    var gw = await Gateway.findOne({ name: name });
    if (!gw) return res.json({ success: false, error: "Gateway not found" });
    gw.isActive = gw.isActive === false ? true : false;
    gw.updatedAt = new Date();
    await gw.save();
    res.json({ success: true, isActive: gw.isActive });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/admin/gateway/delete/:name", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var name = String(req.params.name || (req.body && req.body.name) || "");
    var deleted = await Gateway.deleteOne({ name: name });
    if (!deleted || deleted.deletedCount === 0) return res.json({ success: false, error: "Gateway not found" });
    res.json({ success: true });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.get("/miniapp/api/admin/list", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var ownerId = await getConfig("owner_id", MAIN_OWNER_ID);
    var admins = [];
    var ownerUser = await User.findOne({ userId: ownerId }).lean();
    admins.push({ userId: ownerId, name: (ownerUser && ownerUser.firstName) || "Owner", role: "owner" });
    var botAdmins = await BotAdmin.find({}).sort({ addedAt: -1 }).lean();
    for (var i = 0; i < botAdmins.length; i++) {
      var ba = botAdmins[i];
      if (Number(ba.userId) === Number(ownerId)) continue;
      var u = await User.findOne({ userId: ba.userId }).lean();
      admins.push({ userId: ba.userId, name: (u && u.firstName) || "Admin", role: ba.isActive === false ? "disabled" : "admin" });
    }
    res.json({ success: true, admins: admins });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/admin/add", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    if (!(await isOwner(adminId))) return res.json({ success: false, error: "Only the owner can manage admins" });
    var body = req.body || {};
    var targetId = parseMiniAppUserId(body.userId);
    if (!targetId) return res.json({ success: false, error: "Enter valid User ID" });
    await BotAdmin.findOneAndUpdate(
      { userId: targetId },
      { $set: { isActive: true, addedBy: adminId, addedAt: new Date(), disabledAt: null, disabledBy: null } },
      { upsert: true, setDefaultsOnInsert: true }
    );
    await logAdminAction(adminId, "MiniApp Admin", "Admin Added", String(targetId), 0, targetId);
    res.json({ success: true });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/admin/remove/:id", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    if (!(await isOwner(adminId))) return res.json({ success: false, error: "Only the owner can manage admins" });
    var targetId = parseMiniAppUserId(req.params.id);
    if (!targetId) return res.json({ success: false, error: "Invalid admin id" });
    var ownerId = await getConfig("owner_id", MAIN_OWNER_ID);
    if (Number(targetId) === Number(ownerId)) return res.json({ success: false, error: "Cannot remove the owner" });
    var deleted = await BotAdmin.deleteOne({ userId: targetId });
    if (!deleted || deleted.deletedCount === 0) return res.json({ success: false, error: "Admin not found" });
    await logAdminAction(adminId, "MiniApp Admin", "Admin Removed", String(targetId), 0, targetId);
    res.json({ success: true });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/admin/task/create", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var body = req.body || {};
    var title = String(body.title || "").trim();
    var reward = parseFloat(body.reward);
    var link = String(body.link || "").trim();
    var bulkThreshold = Number(body.bulkThreshold || 0);
    var bulkReward = Number(body.bulkReward || 0);
    var taskType = (body.taskType === "refer" || body.type === "refer") ? "refer" : "photo";
    if (!title) return res.json({ success: false, error: "Enter task title" });
    if (!Number.isFinite(reward) || reward <= 0) return res.json({ success: false, error: "Enter valid reward" });
    if (!Number.isInteger(bulkThreshold) || bulkThreshold < 0) return res.json({ success: false, error: "Bulk threshold must be a whole number" });
    if (!Number.isFinite(bulkReward) || bulkReward < 0) return res.json({ success: false, error: "Enter a valid bulk reward" });
    if ((bulkThreshold > 0 || bulkReward > 0) && (taskType !== "photo" || bulkThreshold < 1 || !Number.isFinite(bulkReward) || bulkReward <= reward)) return res.json({ success: false, error: "Bulk Rate requires a screenshot task, a completion threshold, and a reward higher than the normal reward" });
    var taskId = "";
    for (var tries = 0; tries < 5; tries++) {
      var candidate = "TASK" + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 1000);
      var exists = await Task.findOne({ taskId: candidate }).lean();
      if (!exists) { taskId = candidate; break; }
    }
    if (!taskId) return res.json({ success: false, error: "Could not generate task id" });
    var task = await Task.create({
      taskId: taskId, title: title, reward: reward, bulkThreshold: taskType === "photo" ? bulkThreshold : 0, bulkReward: taskType === "photo" ? bulkReward : 0, link: link,
      description: String(body.description || ""),
      taskType: taskType,
      isActive: true, isComplete: true, completedUsers: [], createdAt: new Date()
    });
    await logAdminAction(adminId, "MiniApp Admin", "Task Created", title, reward, null);
    res.json({ success: true, task: { taskId: task.taskId, title: task.title, reward: task.reward, bulkThreshold: task.bulkThreshold, bulkReward: task.bulkReward, link: task.link, taskType: task.taskType } });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.post("/miniapp/api/admin/broadcast", async (req, res) => {
  try {
    var adminId = await requireMiniAppAdmin(req, res);
    if (!adminId) return;
    var body = req.body || {};
    var message = String(body.message || body.text || "").trim();
    if (!message) return res.json({ success: false, error: "Enter a message" });
    var users = await User.find({}).select("userId").lean();
    var sent = 0, failed = 0, successfulUserIds = [];
    for (var i = 0; i < users.length; i++) {
      try {
        await bot.api.sendMessage(users[i].userId, message, { parse_mode: "HTML" });
        sent++;
        successfulUserIds.push(users[i].userId);
      } catch (e) { failed++; }
    }
    var broadcastId = "MA" + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 10000).toString(36).toUpperCase();
    var broadcastNotificationsStored = await storeMiniAppBroadcastNotifications(successfulUserIds, broadcastId, message, "text");
    await Broadcast.create({
      broadcastId: broadcastId, adminId: adminId, adminName: "Mini App Admin", messageType: "text",
      content: message, sentCount: sent, failedCount: failed, totalCount: users.length,
      status: failed === 0 ? "Completed" : "Partial", notificationsStored: broadcastNotificationsStored
    });
    await logAdminAction(adminId, "MiniApp Admin", "Broadcast Sent", "Sent: " + sent + ", Failed: " + failed, 0, null);
    res.json({ success: true, sent: sent, failed: failed });
  } catch (e) { res.json({ success: false, error: e.message }); }
});

app.use("/miniapp/api", (req, res) => {
  res.status(404).json({ success: false, error: "API route not found" });
});

bot.catch((err) => console.error("Bot Error:", err.message));

var botRetryCount = 0;
var MAX_BOT_RETRIES = 15;

async function startBotSafe() {
  try {
    await bot.start({ onStart: function(info) { console.log("Bot @" + info.username + " running!"); botRetryCount = 0; } });
  } catch (err) {
    var errMsg = err && err.message ? err.message : String(err);
    console.error("Bot start error:", errMsg);
    if (errMsg.indexOf("409") >= 0 || errMsg.indexOf("Conflict") >= 0) {
      botRetryCount++;
      if (botRetryCount <= MAX_BOT_RETRIES) {
        console.log("409 Conflict. Retry " + botRetryCount + "/" + MAX_BOT_RETRIES + " in 5s...");
        await new Promise(function(r) { setTimeout(r, 5000); });
        return startBotSafe();
      }
    }
    console.error("Bot failed after max retries.");
    process.exit(1);
  }
}

process.on("unhandledRejection", function(reason) { console.error("Unhandled Rejection:", reason); });
process.on("uncaughtException", function(err) { console.error("Uncaught Exception:", err.message); });

mongoose.connect(MONGO_URI).then(async function() {
  console.log("MongoDB Connected!");
  await connectMoreId.restorePendingRequests().catch(function(error) { console.error("Connect More request restore failed:", error && error.message || error); });
  await Task.collection.updateMany({ verifyChatId: { $exists: true } }, { $unset: { verifyChatId: "" } }).catch(function(error) { console.error("Legacy Auto Refer inbox cleanup failed:", error && error.message || error); });
  try {
    await User.collection.createIndex({ userId: 1 }, { unique: true });
    await User.collection.createIndex({ balance: -1 });
    await Withdrawal.collection.createIndex({ userId: 1, status: 1 });
    await BalanceHistory.collection.createIndex({ userId: 1, createdAt: -1 });
    await Config.collection.createIndex({ key: 1 }, { unique: true });
    await Channel.collection.createIndex({ channelId: 1 }, { unique: true });
    await AutoUpi.collection.createIndex({ gatewayId: 1 }, { unique: true });
    await AutoBank.collection.createIndex({ gatewayId: 1 }, { unique: true });
    await TgApiConfig.collection.createIndex({ adminId: 1 }, { unique: true });
    await LinkedTelegramAccount.collection.createIndex({ adminId: 1, telegramUserId: 1 }, { unique: true });
    console.log("MongoDB indexes created!");
  } catch (e) { console.log("Index creation:", e.message); }
  await preloadAllConfigs();
  await getConfig("min_withdraw", 0);
  await getConfig("max_withdraw", 0);
  await getConfig("balance_welcome_text", DEFAULT_BALANCE_TEXT.welcome);
  await getConfig("balance_footer_text", DEFAULT_BALANCE_TEXT.footer);
  await getConfig("start_title_text", DEFAULT_START_TEXT.title);
  await getConfig("start_link_prefix", DEFAULT_START_TEXT.linkPrefix);
  await getConfig("start_link_clickable", DEFAULT_START_TEXT.linkClickable);
  await getConfig("admin_panel_layout", DEFAULT_ADMIN_PANEL_LAYOUT);
  await getConfig("keyboard_layout", DEFAULT_KEYBOARD_LAYOUT);
  await getConfig("welcome_channel_link", "https://t.me/yourchannel");
  await getConfig("bot_active", true);
  await getConfig("bot_status", "active");
  await getConfig("withdraw_enabled", true);
  await getConfig("quick_pay_enabled", true);
  await getConfig("quick_pay_unlimited", true);
  await getConfig("quick_pay_negative_balance", false);
  await getConfig("quick_pay_tax_percent", 0);
  await getConfig("quick_pay_whitelist", []);
  await getConfig("new_user_notif", true);
  await getConfig("support_username", "Not Set");
  await getConfig("payout_channel", "Not Set");
  await getConfig("banned_in_channel_allowed", true);
  await getConfig("non_admin_channels_bypass", true);
  await getConfig("show_mode", "all");
  await getConfig("force_join_enabled", true);
  await getConfig("default_task_alert_channel", "Not Set");
  await getConfig("owner_id", MAIN_OWNER_ID);
  await getConfig("unknown_command_active", false);
  await getConfig("unknown_command_text", "I didn't understand that.\n\nPlease /start the bot again.");
  await getConfig("bot_font", "normal");
  await getConfig("deposit_enabled", false);
  await getConfig("deposit_message", "Deposit is currently unavailable. Please contact support.");
  await getConfig("add_fund_enabled", false);
  await getConfig("auto_upi_verify", false);
  await getConfig("auto_upi_enabled", true);
  await getConfig("auto_upi_min", 5);
  await getConfig("auto_upi_max", 200);
  await getConfig("auto_upi_id", "");
  await getConfig("tax_percent", 0);
  await getConfig("verification_enabled", false);
  await getConfig("app_logo", "Task Earn Bot");
  await getConfig("bot_username", "");
  await getConfig("miniapp_url", "");
  var savedLayoutVersion = await getConfig("layout_version", "v1");
  if (savedLayoutVersion !== CURRENT_LAYOUT_VERSION) {
    console.log("Layout version changed (" + savedLayoutVersion + " -> " + CURRENT_LAYOUT_VERSION + "), resetting...");
    await setConfig("admin_panel_layout", DEFAULT_ADMIN_PANEL_LAYOUT);
    await setConfig("keyboard_layout", DEFAULT_KEYBOARD_LAYOUT);
    await setConfig("layout_version", CURRENT_LAYOUT_VERSION);
  }
  var fund = await LiveFund.findOne({ key: "main_fund" });
  if (!fund) await LiveFund.create({ key: "main_fund" });
  var wsCount = await WithdrawSettings.countDocuments({});
  if (wsCount === 0) {
    var defaults = [
      { method: "upi", isActive: true, minAmount: 0, maxAmount: 0, taxPercent: 0, taxSlabs: [] },
      { method: "bank", isActive: true, minAmount: 0, maxAmount: 0, taxPercent: 0, taxSlabs: [] },
      { method: "amazon", isActive: false, minAmount: 0, maxAmount: 0, taxPercent: 0, taxSlabs: [] },
      { method: "redeem", isActive: false, minAmount: 0, maxAmount: 0, taxPercent: 0, taxSlabs: [] }
    ];
    for (var di = 0; di < defaults.length; di++) await WithdrawSettings.create(defaults[di]);
  }
  setInterval(async function() {
    try {
      var now = new Date();
      var expiredTasks = await Task.find({ expiresAt: { $ne: null, $lte: now }, isComplete: true });
      for (var ti = 0; ti < expiredTasks.length; ti++) { await Task.deleteOne({ taskId: expiredTasks[ti].taskId }); }
    } catch (e) { }
  }, 60 * 1000);
  console.log("Waiting 8s for cleanup...");
  await new Promise(function(r) { setTimeout(r, 8000); });
  console.log("Server ready");
  await startBotSafe();
}).catch(function(err) { console.error("DB Error:", err); process.exit(1); });

var server = app.listen(PORT, "0.0.0.0", function() { console.log("Server running on port " + PORT); });
server.on("error", function(err) {
  if (err.code === "EADDRINUSE") {
    console.error("Port " + PORT + " in use. Retrying...");
    setTimeout(function() { server.close(); server.listen(PORT, "0.0.0.0"); }, 2000);
  }
});

process.on("SIGTERM", function() { server.close(function() { process.exit(0); }); });
process.on("SIGINT", function() { server.close(function() { process.exit(0); }); });

setInterval(function() {
  var renderUrl = process.env.RENDER_EXTERNAL_URL;
  if (renderUrl) fetch(renderUrl).catch(function() { });
}, 300000);

setInterval(function() {
  if (global.quickPayCache) { for (var uid in global.quickPayCache) delete global.quickPayCache[uid]; }
  if (global.broadcastCache) { for (var uid2 in global.broadcastCache) delete global.broadcastCache[uid2]; }
  if (global.taskCreation) { for (var uid3 in global.taskCreation) delete global.taskCreation[uid3]; }
}, 30 * 60 * 1000);

// Final safety net: answer stale or unregistered inline buttons so Telegram never leaves the spinner running.
bot.on("callback_query:data", async (ctx) => {
  if (isCancelOrBackCallback(ctx)) {
    delete userState[ctx.from.id];
    if (global.quickPayCache) delete global.quickPayCache[ctx.from.id];
    await ctx.answerCallbackQuery({ text: "Cancelled" }).catch(() => { });
    var destination = await isAdmin(ctx.from.id)
      ? { inline_keyboard: [[{ text: "Admin Panel", callback_data: "admin", style: "primary" }]] }
      : { inline_keyboard: [[{ text: "Back to Wallet", callback_data: "back_to_balance", style: "primary" }]] };
    await ctx.editMessageText("Cancelled.", { reply_markup: destination }).catch(() => { });
    return;
  }
  await ctx.answerCallbackQuery({ text: "This button is no longer active", show_alert: true }).catch(() => { });
});
