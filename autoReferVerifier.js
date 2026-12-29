"use strict";

function extractCandidateIds(text = "") {
  var matches = String(text).match(/\b\d{5,15}\b/g) || [];
  return Array.from(new Set(matches));
}

function getForwardSourceUsername(message) {
  if (!message) return null;
  var origin = message.forward_origin;
  if (origin) {
    if (origin.type === "channel" && origin.chat && origin.chat.username) return String(origin.chat.username).toLowerCase();
    if (origin.type === "chat" && origin.chat && origin.chat.username) return String(origin.chat.username).toLowerCase();
    if (origin.type === "user" && origin.sender_user && origin.sender_user.username) return String(origin.sender_user.username).toLowerCase();
  }
  if (message.forward_from && message.forward_from.username) return String(message.forward_from.username).toLowerCase();
  if (message.forward_from_chat && message.forward_from_chat.username) return String(message.forward_from_chat.username).toLowerCase();
  return null;
}

function isForwardedFromTarget(message, targetBotUsername) {
  var target = String(targetBotUsername || "").replace(/^@/, "").toLowerCase();
  var source = getForwardSourceUsername(message);
  return Boolean(target && source && source === target);
}

function matchesKeywords(text, keywords) {
  if (!Array.isArray(keywords) || keywords.length === 0) return true;
  var normalizedText = String(text || "").toLowerCase();
  return keywords.some(function(keyword) {
    var normalizedKeyword = String(keyword || "").trim().toLowerCase();
    return normalizedKeyword && normalizedText.indexOf(normalizedKeyword) !== -1;
  });
}

function registerIngestionListener(bot, processMessage) {
  bot.on("message", async function(ctx, next) {
    try {
      if (ctx.message && await processMessage(ctx, ctx.message)) return;
    } catch (error) {
      console.error("Auto Refer inbox message error:", error && error.message || error);
    }
    return next();
  });
  bot.on("channel_post", async function(ctx, next) {
    try {
      if (ctx.channelPost && await processMessage(ctx, ctx.channelPost)) return;
    } catch (error) {
      console.error("Auto Refer inbox channel post error:", error && error.message || error);
    }
    return next();
  });
}

module.exports = { extractCandidateIds, getForwardSourceUsername, isForwardedFromTarget, matchesKeywords, registerIngestionListener };
