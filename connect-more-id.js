const mongoose = require("mongoose");
const { InlineKeyboard } = require("grammy");
const crypto = require("crypto");

const connectMoreLinkSchema = new mongoose.Schema({
  mainId: { type: Number, required: true },
  linkedId: { type: Number, required: true, unique: true },
  username: { type: String, default: "" },
  firstName: { type: String, default: "" },
  linkedAt: { type: Date, default: Date.now }
});
connectMoreLinkSchema.index({ mainId: 1, linkedId: 1 }, { unique: true });
const ConnectMoreLink = mongoose.models.ConnectMoreLink || mongoose.model("ConnectMoreLink", connectMoreLinkSchema);

const connectMoreRequestSchema = new mongoose.Schema({
  reqId: { type: String, required: true, unique: true },
  fromUserId: { type: Number, required: true },
  targetUserId: { type: Number, required: true },
  targetUsername: { type: String, default: "" },
  status: { type: String, default: "pending" },
  expiresAt: { type: Date, required: true },
  senderMsgId: { type: Number, default: null },
  targetMsgId: { type: Number, default: null }
});
connectMoreRequestSchema.index({ fromUserId: 1, status: 1 });
const ConnectMoreRequest = mongoose.models.ConnectMoreRequest || mongoose.model("ConnectMoreRequest", connectMoreRequestSchema);

const connectMoreBlockSchema = new mongoose.Schema({
  mainId: { type: Number, required: true },
  blockedId: { type: Number, required: true },
  createdAt: { type: Date, default: Date.now }
});
connectMoreBlockSchema.index({ mainId: 1, blockedId: 1 }, { unique: true });
const ConnectMoreBlock = mongoose.models.ConnectMoreBlock || mongoose.model("ConnectMoreBlock", connectMoreBlockSchema);

function registerConnectMoreId(bot, deps = {}) {
  const User = deps.User;
  const userState = deps.userState || {};
  const isAdmin = deps.isAdmin || (async () => false);
  const TTL_MS = 24 * 60 * 60 * 1000;
  const timers = new Map();

  const esc = (v) => String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const pairKey = (a, b) => String(a) + ":" + String(b);

  const getLinks = async (mainId) => ConnectMoreLink.find({ mainId: Number(mainId) }).sort({ linkedAt: 1 }).lean();
  const getLinkForId = async (linkedId) => ConnectMoreLink.findOne({ linkedId: Number(linkedId) }).lean();
  const getMainId = async (userId) => {
    const link = await getLinkForId(userId);
    return link ? Number(link.mainId) : Number(userId);
  };
  const getUsername = async (userId) => {
    const linked = await getLinkForId(userId);
    if (linked && linked.username) return String(linked.username).replace(/^@/, "");
    const user = await User.findOne({ userId: Number(userId) }).select("username").lean();
    return user && user.username ? String(user.username).replace(/^@/, "") : "";
  };

  const formatDuration = (ms) => {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    return `${h}h ${m}m ${s}s`;
  };

  const buildMainConnectText = async (userId) => {
    const link = await getLinkForId(userId);
    if (link) {
      return [
        "🔗 <b>Connect More ID</b>",
        "",
        `This account (<code>${esc(userId)}</code>) is currently linked to Main ID: <code>${esc(link.mainId)}</code>.`,
        "",
        "Tasks completed with this ID are verified from the Main account, and cashback is credited to that wallet."
      ].join("\n");
    }
    const count = (await getLinks(userId)).length;
    return [
      "🔗 <b>Connect More ID</b>",
      "",
      "Connect your other Telegram accounts here to verify their Auto Refer tasks from this account and receive cashback in your wallet.",
      "",
      `💫 <b>Main ID:</b> <code>${esc(userId)}</code>`,
      `🔗 <b>Linked IDs:</b> ${count}`,
      "⚡ <b>Direct Link:</b> Enabled (Unstarted IDs without confirmation)"
    ].join("\n");
  };

  const buildMainConnectKeyboard = async (userId) => {
    const link = await getLinkForId(userId);
    if (link) {
      return new InlineKeyboard()
        .text("🔓 Unlink from Main ID", `cmi:ask_unlink_self:${link.mainId}`).row()
        .text("🔄 Refresh", "cmi:open").row()
        .text("Back", "cmi:back");
    }
    const count = (await getLinks(userId)).length;
    return new InlineKeyboard()
      .text("➕ Add ID", "cmi:add").row()
      .text(`👥 Your Linked Users (${count})`, "cmi:linked").row()
      .text("🔄 Refresh", "cmi:open").row()
      .text("Back", "cmi:back");
  };

  const buildLinkedUsersText = (list) => {
    if (!list.length) return ["👥 <b>Your Linked Users</b>", "", "No linked accounts yet."].join("\n");
    const lines = list.map((u, i) => `${i + 1}) <code>${esc(u.linkedId)}</code>${u.username ? ` (@${esc(u.username)})` : ""}`);
    return ["👥 <b>Your Linked Users</b>", "", ...lines].join("\n");
  };

  const buildLinkedUsersKeyboard = (list) => {
    const kb = new InlineKeyboard();
    list.forEach((u) => {
      const url = u.username ? `https://t.me/${String(u.username).replace(/^@/, "")}` : `tg://user?id=${u.linkedId}`;
      kb.url("👤 Profile", url).text(`🗑️ Remove ${u.linkedId}`, `cmi:ask_unlink:${u.linkedId}`).row();
    });
    kb.text("➕ Add ID", "cmi:add").row().text("Back", "cmi:open");
    return kb;
  };

  const editText = async (ctx, text, keyboard) => ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: keyboard });
  const renderConnectScreen = async (ctx) => {
    const userId = Number(ctx.from.id);
    delete userState[userId];
    await editText(ctx, await buildMainConnectText(userId), await buildMainConnectKeyboard(userId));
  };

  const expireRequest = async (reqId) => {
    const req = await ConnectMoreRequest.findOne({ reqId: reqId, status: "pending" }).lean();
    if (!req) return;
    await ConnectMoreRequest.updateOne({ reqId: reqId, status: "pending" }, { $set: { status: "expired" } });
    timers.delete(reqId);
    try {
      await bot.api.editMessageText(req.fromUserId, req.senderMsgId, [
        "⌛ <b>Link Request Expired</b>",
        "",
        `Target Account: <code>${esc(req.targetUserId)}</code>${req.targetUsername ? ` (@${esc(req.targetUsername)})` : ""}`,
        "Expired after 24h."
      ].join("\n"), { parse_mode: "HTML" });
    } catch (_) {}
    if (req.targetMsgId) {
      try { await bot.api.editMessageText(req.targetUserId, req.targetMsgId, "⌛ Account link request expired after 24 hours.", { parse_mode: "HTML" }); } catch (_) {}
    }
  };

  const scheduleExpiry = (reqId, expiresAt) => {
    if (timers.has(reqId)) clearTimeout(timers.get(reqId));
    const delay = Math.max(0, new Date(expiresAt).getTime() - Date.now());
    const timer = setTimeout(() => { expireRequest(reqId).catch(() => {}); }, delay);
    if (timer.unref) timer.unref();
    timers.set(reqId, timer);
  };

  const finalizeLink = async (mainId, targetEntry) => {
    const targetId = Number(targetEntry.userId);
    if (targetId === Number(mainId)) throw new Error("You cannot link your own Main ID.");
    if (await ConnectMoreLink.exists({ linkedId: Number(mainId) })) throw new Error("A linked account cannot own sub-IDs.");
    if (await ConnectMoreLink.exists({ linkedId: targetId })) throw new Error("This ID is already linked to a Main account.");
    if (await ConnectMoreLink.exists({ mainId: targetId })) throw new Error("An account with linked IDs cannot be linked as a sub-ID.");
    await ConnectMoreLink.create({
      mainId: Number(mainId), linkedId: targetId,
      username: targetEntry.username || "", firstName: targetEntry.firstName || "", linkedAt: new Date()
    });
  };

  const renderLinkedUsers = async (ctx, userId) => {
    const list = await getLinks(userId);
    await editText(ctx, buildLinkedUsersText(list), buildLinkedUsersKeyboard(list));
  };

  bot.callbackQuery("cmi:open", async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await renderConnectScreen(ctx);
  });

  bot.callbackQuery("cmi:back", async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    delete userState[ctx.from.id];
    if (typeof deps.onBack === "function") return deps.onBack(ctx);
    await ctx.editMessageText("Closed.").catch(() => {});
  });

  bot.callbackQuery("cmi:linked", async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    await renderLinkedUsers(ctx, ctx.from.id);
  });

  bot.callbackQuery("cmi:add", async (ctx) => {
    const userId = Number(ctx.from.id);
    if (await ConnectMoreLink.exists({ linkedId: userId })) {
      return ctx.answerCallbackQuery({ text: "Linked accounts cannot add sub-IDs.", show_alert: true }).catch(() => {});
    }
    await ctx.answerCallbackQuery().catch(() => {});
    userState[userId] = "CMI_AWAIT_TARGET";
    await editText(ctx, [
      "➕ <b>Add ID</b>",
      "",
      "Send the Telegram ID (numbers) or the @username of the account you want to link.",
      "",
      "⚡ <b>Admin approval active:</b> Accounts that haven't started this bot will be connected directly using their numeric Telegram User ID (without confirmation). Accounts that already started this bot will receive a normal confirmation request."
    ].join("\n"), new InlineKeyboard().text("Back", "cmi:open"));
  });

  bot.callbackQuery(/^cmi:ask_unlink:(\d+)$/, async (ctx) => {
    const mainId = Number(ctx.from.id);
    const targetId = Number(ctx.match[1]);
    const target = await ConnectMoreLink.findOne({ mainId: mainId, linkedId: targetId }).lean();
    if (!target) return ctx.answerCallbackQuery({ text: "Already unlinked.", show_alert: true }).catch(() => {});
    await ctx.answerCallbackQuery().catch(() => {});
    await editText(ctx, [
      "⚠️ <b>Confirm Unlink</b>",
      "",
      `Do you want to unlink <code>${esc(targetId)}</code>${target.username ? ` (@${esc(target.username)})` : ""} from your account?`
    ].join("\n"), new InlineKeyboard()
      .text("✅ Confirm", `cmi:do_unlink:${targetId}`)
      .text("❌ Cancel", "cmi:linked"));
  });

  bot.callbackQuery(/^cmi:do_unlink:(\d+)$/, async (ctx) => {
    const mainId = Number(ctx.from.id);
    const targetId = Number(ctx.match[1]);
    const target = await ConnectMoreLink.findOneAndDelete({ mainId: mainId, linkedId: targetId });
    if (!target) return ctx.answerCallbackQuery({ text: "Already unlinked.", show_alert: true }).catch(() => {});
    const actorTag = ctx.from.username ? `${mainId} (@${ctx.from.username})` : `${mainId}`;
    try {
      await bot.api.sendMessage(targetId, `🔓 Your account was <b>unlinked</b> from Main ID <code>${esc(mainId)}</code> by <code>${esc(actorTag)}</code>.`, { parse_mode: "HTML" });
    } catch (_) {}
    await ctx.answerCallbackQuery({ text: "Unlinked" }).catch(() => {});
    await renderLinkedUsers(ctx, mainId);
  });

  bot.callbackQuery(/^cmi:ask_unlink_self:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery().catch(() => {});
    const mainId = Number(ctx.match[1]);
    await editText(ctx, [
      "⚠️ <b>Confirm Unlink</b>",
      "",
      `Do you want to unlink from Main ID <code>${esc(mainId)}</code>?`
    ].join("\n"), new InlineKeyboard()
      .text("✅ Confirm", `cmi:do_unlink_self:${mainId}`)
      .text("❌ Cancel", "cmi:open"));
  });

  bot.callbackQuery(/^cmi:do_unlink_self:(\d+)$/, async (ctx) => {
    const subId = Number(ctx.from.id);
    const mainId = Number(ctx.match[1]);
    const removed = await ConnectMoreLink.findOneAndDelete({ mainId: mainId, linkedId: subId });
    if (!removed) return ctx.answerCallbackQuery({ text: "Not linked.", show_alert: true }).catch(() => {});
    const actorTag = ctx.from.username ? `${subId} (@${ctx.from.username})` : `${subId}`;
    try { await bot.api.sendMessage(mainId, `🔓 Linked ID <code>${esc(subId)}</code> was <b>unlinked</b> by <code>${esc(actorTag)}</code>.`, { parse_mode: "HTML" }); } catch (_) {}
    await ctx.answerCallbackQuery({ text: "Unlinked" }).catch(() => {});
    await renderConnectScreen(ctx);
  });

  bot.callbackQuery(/^cmi:req:(confirm|reject|block):([A-F0-9]+)$/, async (ctx) => {
    const action = ctx.match[1];
    const reqId = ctx.match[2];
    const req = await ConnectMoreRequest.findOne({ reqId: reqId, status: "pending" }).lean();
    if (!req || Date.now() >= new Date(req.expiresAt).getTime()) {
      return ctx.answerCallbackQuery({ text: "Request expired or already processed.", show_alert: true }).catch(() => {});
    }
    if (Number(ctx.from.id) !== Number(req.targetUserId)) {
      return ctx.answerCallbackQuery({ text: "Not your request.", show_alert: true }).catch(() => {});
    }
    if (timers.has(reqId)) { clearTimeout(timers.get(reqId)); timers.delete(reqId); }

    if (action === "confirm") {
      try {
        await finalizeLink(req.fromUserId, {
          userId: req.targetUserId,
          username: ctx.from.username || req.targetUsername,
          firstName: ctx.from.first_name || ""
        });
      } catch (error) {
        await ConnectMoreRequest.updateOne({ reqId: reqId, status: "pending" }, { $set: { status: "rejected" } });
        await ctx.answerCallbackQuery({ text: error.message, show_alert: true }).catch(() => {});
        return;
      }
      await ConnectMoreRequest.updateOne({ reqId: reqId, status: "pending" }, { $set: { status: "confirmed" } });
      const targetTag = ctx.from.username ? `${req.targetUserId} (@${ctx.from.username})` : `${req.targetUserId}`;
      await ctx.editMessageText([
        `✅ Confirmed! Your ID (<code>${esc(req.targetUserId)}</code>) is now linked to Main ID <code>${esc(req.fromUserId)}</code>.`,
        "",
        `<i>Tasks completed with this account can now be verified from Main ID ${esc(req.fromUserId)}.</i>`
      ].join("\n"), { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("🔓 Unlink from Main ID", `cmi:ask_unlink_self:${req.fromUserId}`) }).catch(() => {});
      try { await bot.api.editMessageText(req.fromUserId, req.senderMsgId, `✅ <b>Linked ID Confirmed!</b>\n\n🔗 <code>${esc(targetTag)}</code> is now linked to your account.`, { parse_mode: "HTML", reply_markup: await buildMainConnectKeyboard(req.fromUserId) }); } catch (_) {}
      await ctx.answerCallbackQuery({ text: "Confirmed" }).catch(() => {});
      return;
    }

    const status = action === "block" ? "blocked" : "rejected";
    await ConnectMoreRequest.updateOne({ reqId: reqId, status: "pending" }, { $set: { status: status } });
    if (action === "block") await ConnectMoreBlock.updateOne({ mainId: req.fromUserId, blockedId: req.targetUserId }, { $setOnInsert: { mainId: req.fromUserId, blockedId: req.targetUserId } }, { upsert: true });
    await ctx.editMessageText(action === "block" ? "🚫 Link request rejected & blocked." : "❌ Link request rejected.", { parse_mode: "HTML" }).catch(() => {});
    try { await bot.api.sendMessage(req.fromUserId, `${action === "block" ? "🚫" : "❌"} Link request to <code>${esc(req.targetUserId)}</code> was ${action === "block" ? "rejected & blocked" : "rejected"}.`, { parse_mode: "HTML" }); } catch (_) {}
    await ctx.answerCallbackQuery({ text: action === "block" ? "Blocked" : "Rejected" }).catch(() => {});
  });

  const handleConnectMoreText = async (ctx, text) => {
    const userId = Number(ctx.from.id);
    if (userState[userId] !== "CMI_AWAIT_TARGET") return false;
    const raw = String(text || "").trim();
    const isUsername = raw.startsWith("@");
    const isNumericId = /^\d{5,15}$/.test(raw);
    if (!isUsername && !isNumericId) {
      await ctx.reply("Send a valid numeric Telegram ID or @username.", { reply_markup: new InlineKeyboard().text("Back", "cmi:open") });
      return true;
    }
    const key = isUsername ? raw.slice(1).toLowerCase() : raw;
    if (isUsername && !/^[A-Za-z0-9_]{5,32}$/.test(key)) {
      await ctx.reply("Send a valid numeric Telegram ID or @username.", { reply_markup: new InlineKeyboard().text("Back", "cmi:open") });
      return true;
    }
    const regex = new RegExp("^" + key + "$", "i");
    const found = isUsername ? await User.findOne({ username: { $regex: regex } }).lean() : await User.findOne({ userId: Number(raw) }).lean();
    const targetId = found ? Number(found.userId) : (isNumericId ? Number(raw) : null);
    if (!targetId) {
      await ctx.reply("User has not started this bot. Send a numeric Telegram ID for direct link.", { reply_markup: new InlineKeyboard().text("Back", "cmi:open") });
      return true;
    }
    if (targetId === userId) {
      await ctx.reply("You cannot link your own Main ID.");
      return true;
    }
    if (await ConnectMoreBlock.exists({ mainId: userId, blockedId: targetId })) {
      await ctx.reply("This user has blocked link requests from your account.");
      return true;
    }
    if (await ConnectMoreLink.exists({ linkedId: userId })) {
      delete userState[userId];
      await ctx.reply("Linked accounts cannot add sub-IDs.");
      return true;
    }
    if (await ConnectMoreLink.exists({ linkedId: targetId })) {
      await ctx.reply("This ID is already linked to a Main account.");
      return true;
    }
    if (await ConnectMoreLink.exists({ mainId: targetId })) {
      await ctx.reply("This account already has linked IDs and cannot be linked as a sub-ID.");
      return true;
    }
    if (!found && isNumericId && await isAdmin(userId)) {
      try {
        await finalizeLink(userId, { userId: targetId, username: "", firstName: "" });
        delete userState[userId];
        await ctx.reply(`✅ Directly linked <code>${esc(targetId)}</code> to Main ID <code>${esc(userId)}</code>.`, { parse_mode: "HTML", reply_markup: await buildMainConnectKeyboard(userId) });
      } catch (error) {
        await ctx.reply("❌ " + esc(error.message), { parse_mode: "HTML" });
      }
      return true;
    }
    if (!found) {
      await ctx.reply("User has not started this bot. Ask them to /start the bot first, or contact an admin for a direct link.", { reply_markup: new InlineKeyboard().text("Back", "cmi:open") });
      return true;
    }

    const reqId = crypto.randomBytes(6).toString("hex").toUpperCase();
    const expiresAt = new Date(Date.now() + TTL_MS);
    const targetUsername = found.username || "";
    const fromTag = ctx.from.username ? `<code>${esc(userId)}</code> (@${esc(ctx.from.username)})` : `<code>${esc(userId)}</code>`;
    let targetMsg;
    try {
      targetMsg = await bot.api.sendMessage(targetId, [
        "🔗 <b>Account Link Request</b>",
        "",
        `💫 Main ID: ${fromTag} wants to link your Telegram ID (<code>${esc(targetId)}</code>) to their account.`,
        "",
        "If you confirm, Auto Refer tasks completed with this ID can be verified from that Main account and cashback will be credited to their wallet.",
        "",
        "⏳ This request will auto-expire in 24 hours."
      ].join("\n"), {
        parse_mode: "HTML",
        reply_markup: new InlineKeyboard()
          .text("✅ Confirm Link", `cmi:req:confirm:${reqId}`)
          .text("❌ Reject", `cmi:req:reject:${reqId}`).row()
          .text("🚫 Reject & Block", `cmi:req:block:${reqId}`)
      });
    } catch (_) {
      await ctx.reply("Could not send confirmation request. Ask the user to /start the bot first.", { reply_markup: new InlineKeyboard().text("Back", "cmi:open") });
      return true;
    }
    const senderMsg = await ctx.reply([
      "✅ <b>Link Request Sent!</b>",
      "",
      `💫 Target Account: <code>${esc(targetId)}</code>${targetUsername ? ` (@${esc(targetUsername)})` : ""}`,
      `⏳ Expires in: ${formatDuration(expiresAt.getTime() - Date.now())} (auto-expires after 24h)`,
      "",
      "⌛ Waiting for that account to tap ✅ Confirm Link."
    ].join("\n"), { parse_mode: "HTML", reply_markup: new InlineKeyboard().text("Back", "cmi:open") });
    await ConnectMoreRequest.create({
      reqId: reqId, fromUserId: userId, targetUserId: targetId, targetUsername: targetUsername,
      status: "pending", expiresAt: expiresAt,
      senderMsgId: senderMsg.message_id, targetMsgId: targetMsg.message_id
    });
    delete userState[userId];
    scheduleExpiry(reqId, expiresAt);
    return true;
  };

  const restorePendingRequests = async () => {
    const pending = await ConnectMoreRequest.find({ status: "pending" }).lean();
    pending.forEach((req) => scheduleExpiry(req.reqId, req.expiresAt));
  };

  return { getLinks, getMainId, getUsername, handleConnectMoreText, restorePendingRequests };
}

module.exports = { registerConnectMoreId };
