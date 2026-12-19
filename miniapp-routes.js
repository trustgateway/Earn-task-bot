'use strict';

const crypto = require('crypto');
const path = require('path');

function registerMiniAppRoutes(deps) {
  const {
    app,
    miniAppAuth,
    bot,
    BOT_TOKEN,
    MAIN_OWNER_ID,
    InputFile,
    User,
    Task,
    TaskSubmission,
    Withdrawal,
    BalanceHistory,
    UPIPayment,
    Verification,
    Gateway,
    BotAdmin,
    WithdrawSettings,
    LiveFund,
    GiftCode,
    isAdmin,
    isOwner,
    isWhitelisted,
    getConfig,
    setConfig,
    getUser,
    getMethodPayoutChannel,
    calculateFixedTax,
    logBalanceHistory,
    logAdminAction,
    validateUPI,
    validateBankAcc,
    validateIFSC,
    validateWallet,
    escapeHtml,
    generateTxnNumber,
    generatePaymentRef,
    rootDir
  } = deps;

  const jsonError = (res, status, error) => res.status(status).json({ success: false, error });
  const apiRoute = (handler) => async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      console.error('Mini App API error:', error && error.message ? error.message : error);
      if (!res.headersSent) jsonError(res, 500, 'Request failed. Please try again.');
    }
  };

  function parseTelegramId(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    const text = String(value);
    if (!/^\d+$/.test(text)) return null;
    const id = Number(text);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }

  function requireSelf(req, res, requestedId) {
    const requested = parseTelegramId(requestedId);
    if (!requested) {
      jsonError(res, 400, 'Invalid user ID.');
      return null;
    }
    if (requested !== req.telegramUserId) {
      jsonError(res, 403, 'You can only access your own account.');
      return null;
    }
    return requested;
  }

  async function requireAdmin(req, res) {
    if (!(await isAdmin(req.telegramUserId))) {
      jsonError(res, 403, 'Admin access required.');
      return false;
    }
    return true;
  }

  async function requireOwner(req, res) {
    if (!(await isOwner(req.telegramUserId))) {
      jsonError(res, 403, 'Owner access required.');
      return false;
    }
    return true;
  }

  async function getCurrentUser(req, { create = true } = {}) {
    let user = await User.findOne({ userId: req.telegramUserId });
    if (!user && create) user = await getUser(req.telegramUserId);
    if (user && req.telegramUser) {
      let changed = false;
      if (!user.firstName && req.telegramUser.first_name) {
        user.firstName = String(req.telegramUser.first_name).slice(0, 128);
        changed = true;
      }
      if (!user.lastName && req.telegramUser.last_name) {
        user.lastName = String(req.telegramUser.last_name).slice(0, 128);
        changed = true;
      }
      if (!user.username && req.telegramUser.username) {
        user.username = String(req.telegramUser.username).slice(0, 64);
        changed = true;
      }
      if (changed) await user.save();
    }
    return user;
  }

  function isSet(value) {
    return value !== undefined && value !== null && String(value).trim() !== '' && String(value).trim() !== 'Not Set';
  }

  function getLinkedInfo(user) {
    if (isSet(user.walletNumber)) return `Wallet: ${user.walletNumber}`;
    if (isSet(user.walletAccount)) return `Wallet: ${user.walletAccount}`;
    if (isSet(user.upiId)) return `UPI: ${user.upiId}`;
    if (isSet(user.bankAccNo)) return `Bank: ${user.bankAccNo}`;
    return 'Not Linked';
  }

  async function getProfilePhotoDataUrl(userId) {
    if (!BOT_TOKEN || !bot || !bot.api) return null;
    try {
      const photos = await bot.api.getUserProfilePhotos(userId, { limit: 1 });
      const fileId = photos && photos.photos && photos.photos[0] && photos.photos[0][0] && photos.photos[0][0].file_id;
      if (!fileId) return null;
      const file = await bot.api.getFile(fileId);
      if (!file || !file.file_path) return null;
      const response = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${file.file_path}`, {
        signal: AbortSignal.timeout(10000)
      });
      if (!response.ok) return null;
      const contentLength = Number(response.headers.get('content-length'));
      if (Number.isFinite(contentLength) && contentLength > 5 * 1024 * 1024) return null;
      const imageBuffer = Buffer.from(await response.arrayBuffer());
      if (!imageBuffer.length || imageBuffer.length > 5 * 1024 * 1024) return null;
      const headerType = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const contentType = ['image/jpeg', 'image/png', 'image/webp'].includes(headerType) ? headerType : 'image/jpeg';
      return `data:${contentType};base64,${imageBuffer.toString('base64')}`;
    } catch (_) {
      return null;
    }
  }

  async function loadUserPhoto(userId) {
    return getProfilePhotoDataUrl(userId);
  }

  async function getPublicSettings() {
    const quickPayTaxPercent = Number(await getConfig('quick_pay_tax_percent', 0)) || 0;
    return {
      min_withdraw: await getConfig('min_withdraw', 10),
      max_withdraw: await getConfig('max_withdraw', 10000),
      auto_upi_min: await getConfig('auto_upi_min', 5),
      auto_upi_max: await getConfig('auto_upi_max', 200),
      auto_upi_id: await getConfig('auto_upi_id', ''),
      support_username: await getConfig('support_username', 'Not Set'),
      payout_channel: await getConfig('payout_channel', 'Not Set'),
      add_fund_enabled: await getConfig('add_fund_enabled', true),
      withdraw_enabled: await getConfig('withdraw_enabled', true),
      auto_upi_enabled: await getConfig('auto_upi_enabled', true),
      bot_active: await getConfig('bot_active', true),
      quick_pay_enabled: await getConfig('quick_pay_enabled', true),
      quick_pay_tax_enabled: await getConfig('quick_pay_tax_enabled', quickPayTaxPercent > 0),
      quick_pay_tax_percent: quickPayTaxPercent,
      tax_percent: await getConfig('tax_percent', 0)
    };
  }

  async function formatHistory(userId, limit) {
    const rows = await BalanceHistory.find({ userId }).sort({ createdAt: -1 }).limit(limit).lean();
    return rows.map((row) => ({
      action: row.action,
      title: row.action,
      amount: Number(row.amount) || 0,
      createdAt: row.createdAt,
      date: row.createdAt
    }));
  }

  async function notifyPayoutChannel({ method, user, withdrawal, settings }) {
    try {
      let channel = await getMethodPayoutChannel(method, settings || null);
      if (!channel || channel === 'Not Set') channel = await getConfig('payout_channel', null);
      if (!channel || channel === 'Not Set') return;
      const payoutAmount = Number(withdrawal.netAmount || withdrawal.amount);
      const text = [
        `<b>New ${escapeHtml(String(method).toUpperCase())} withdrawal request</b>`,
        `Request: <code>${escapeHtml(withdrawal.withdrawalId)}</code>`,
        `User: <code>${withdrawal.userId}</code> — ${escapeHtml(user.firstName || 'User')}`,
        `Amount: ${Number(withdrawal.amount).toFixed(2)} INR`,
        `After tax: ${payoutAmount.toFixed(2)} INR`,
        `Details: <code>${escapeHtml(withdrawal.details)}</code>`
      ].join('\n');
      await bot.api.sendMessage(channel, text, {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[
            { text: 'Approve', callback_data: `wd_app_${withdrawal.withdrawalId}` },
            { text: 'Reject', callback_data: `wd_rej_${withdrawal.withdrawalId}` }
          ]]
        }
      });
    } catch (error) {
      console.warn('Mini App withdrawal notification failed:', error && error.message ? error.message : error);
    }
  }

  async function notifyDepositReview(payment, user) {
    try {
      let channel = await getConfig('payout_channel', null);
      if (!channel || channel === 'Not Set') channel = MAIN_OWNER_ID;
      const text = [
        '<b>UPI deposit review required</b>',
        `Order: <code>${escapeHtml(payment.orderId)}</code>`,
        `User: ${escapeHtml(user.firstName || 'User')} (<code>${payment.userId}</code>)`,
        `Amount: ${Number(payment.amount).toFixed(2)} INR`,
        `UTR: <code>${escapeHtml(payment.utr)}</code>`
      ].join('\n');
      await bot.api.sendMessage(channel, text, {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[
            { text: 'Approve', callback_data: `upi_app_${payment.orderId}` },
            { text: 'Reject', callback_data: `upi_rej_${payment.orderId}` }
          ]]
        }
      });
    } catch (error) {
      console.warn('Mini App deposit notification failed:', error && error.message ? error.message : error);
    }
  }

  async function notifyTaskReview(task, submission, target, photoFile) {
    const firstName = submission.userName || 'User';
    const caption = [
      '<b>NEW TASK SUBMISSION</b>',
      `User: ${escapeHtml(firstName)} (<code>${submission.userId}</code>)`,
      `Task: ${escapeHtml(task.title || task.taskId)}`,
      `Reward: ${Number(task.reward || 0).toFixed(2)} INR`,
      `Type: ${task.taskType === 'refer' ? 'Refer' : 'Screenshot'}`
    ].join('\n');
    const replyMarkup = {
      inline_keyboard: [[
        { text: 'Approve', callback_data: `task_app_${submission.submissionId}` },
        { text: 'Reject', callback_data: `task_rej_${submission.submissionId}` }
      ]]
    };
    if (photoFile) {
      await bot.api.sendPhoto(target, photoFile, { caption, parse_mode: 'HTML', reply_markup: replyMarkup });
    } else {
      await bot.api.sendMessage(target, caption, { parse_mode: 'HTML', reply_markup: replyMarkup });
    }
  }

  async function sendUserNotice(userId, text) {
    try {
      await bot.api.sendMessage(userId, text, { parse_mode: 'HTML' });
    } catch (_) {
      // A Mini App action remains successful if the user has not opened the bot chat.
    }
  }

  if (typeof miniAppAuth !== 'function') {
    throw new TypeError('Mini App API authentication middleware is required.');
  }

  // Mini App pages. Keep extensionless URLs stable for links shared by the bot.
  app.get('/miniapp', (req, res) => res.sendFile(path.join(rootDir, 'public', 'index.html')));
  app.get('/miniapp/', (req, res) => res.redirect(302, '/miniapp'));
  app.get('/miniapp/addfund', (req, res) => res.sendFile(path.join(rootDir, 'public', 'addfund.html')));
  app.get('/miniapp/gift', (req, res) => res.sendFile(path.join(rootDir, 'public', 'gift.html')));
  app.get('/miniapp/verify', (req, res) => res.sendFile(path.join(rootDir, 'public', 'verify.html')));
  app.get('/miniapp/withdraw', (req, res) => res.redirect(302, '/miniapp?openWithdraw=1'));
  app.get('/miniapp/task', (req, res) => res.sendFile(path.join(rootDir, 'public', 'task.html')));
  app.get('/miniapp/pay', (req, res) => res.sendFile(path.join(rootDir, 'public', 'pay.html')));
  app.get('/miniapp/profile', (req, res) => res.sendFile(path.join(rootDir, 'public', 'profile.html')));
  app.get('/miniapp/admin', (req, res) => res.sendFile(path.join(rootDir, 'public', 'admin.html')));
  app.get('/miniapp/history', (req, res) => res.sendFile(path.join(rootDir, 'public', 'history.html')));

  app.use('/miniapp/api', miniAppAuth);

  app.get('/miniapp/api/config', apiRoute(async (_req, res) => {
    const [minWithdraw, maxWithdraw, supportUsername, addFundEnabled, quickPayTaxPercent] = await Promise.all([
      getConfig('min_withdraw', 10),
      getConfig('max_withdraw', 10000),
      getConfig('support_username', 'Not Set'),
      getConfig('add_fund_enabled', true),
      getConfig('quick_pay_tax_percent', 0)
    ]);
    const config = {
      appLogo: await getConfig('app_logo', 'Task Earn Bot'),
      botUsername: (bot.botInfo && bot.botInfo.username) || await getConfig('bot_username', ''),
      minWithdraw,
      maxWithdraw,
      supportUsername,
      addFundEnabled: addFundEnabled !== false,
      btn_home: await getConfig('btn_home', 'HOME'),
      btn_task: await getConfig('btn_task', 'TASK'),
      btn_pay: await getConfig('btn_pay', 'PAY'),
      btn_profile: await getConfig('btn_profile', 'PROFILE'),
      quickPayTaxEnabled: await getConfig('quick_pay_tax_enabled', Number(quickPayTaxPercent) > 0),
      quickPayTaxPercent: Number(quickPayTaxPercent) || 0
    };
    res.json({ success: true, config });
  }));

  app.get('/miniapp/api/user/:userId', apiRoute(async (req, res) => {
    const userId = requireSelf(req, res, req.params.userId);
    if (!userId) return;
    const user = await getCurrentUser(req);
    if (!user) return jsonError(res, 404, 'User not found.');
    const approvedTasks = await TaskSubmission.countDocuments({ userId, status: 'Approved' });
    res.json({
      success: true,
      user: {
        userId: user.userId,
        firstName: user.firstName || req.telegramUser.first_name || 'User',
        lastName: user.lastName || req.telegramUser.last_name || '',
        username: user.username || req.telegramUser.username || '',
        balance: Number(user.balance) || 0,
        withdrawnTotal: Number(user.withdrawnTotal) || 0,
        walletAccount: user.walletAccount || 'Not Set',
        walletNumber: user.walletNumber || '',
        upiId: user.upiId || 'Not Set',
        bankAccNo: user.bankAccNo || 'Not Set',
        bankIfsc: user.bankIfsc || 'Not Set',
        amazonEmail: user.amazonEmail || 'Not Set',
        redeemCodeAddr: user.redeemCodeAddr || 'Not Set',
        joined: user.createdAt,
        linkedInfo: getLinkedInfo(user),
        referredBy: user.referredBy || null,
        totalTasks: approvedTasks,
        totalReferrals: Number(user.totalReferrals) || 0,
        isBanned: Boolean(user.isBanned)
      }
    });
  }));

  app.get('/miniapp/api/profile-photo/:userId', apiRoute(async (req, res) => {
    const userId = requireSelf(req, res, req.params.userId);
    if (!userId) return;
    const photoUrl = await loadUserPhoto(userId);
    res.json(photoUrl ? { success: true, photoUrl } : { success: false, photoUrl: null });
  }));

  app.get('/miniapp/api/payment-methods/:userId', apiRoute(async (req, res) => {
    const userId = requireSelf(req, res, req.params.userId);
    if (!userId) return;
    const user = await getCurrentUser(req);
    if (!user) return jsonError(res, 404, 'User not found.');
    const bank = isSet(user.bankAccNo)
      ? `${user.bankAccNo}${isSet(user.bankIfsc) ? ` (${user.bankIfsc})` : ''}`
      : 'Not Set';
    const methods = [
      { name: 'Wallet', icon: '👛', value: isSet(user.walletAccount) ? user.walletAccount : (user.walletNumber || 'Not Set') },
      { name: 'UPI', icon: '⚡', value: user.upiId || 'Not Set' },
      { name: 'Bank', icon: '🏦', value: bank },
      { name: 'Amazon', icon: '📧', value: user.amazonEmail || 'Not Set' },
      { name: 'Redeem Code', icon: '🎁', value: user.redeemCodeAddr || 'Not Set' }
    ];
    res.json({ success: true, methods });
  }));

  app.get('/miniapp/api/user/:userId/history', apiRoute(async (req, res) => {
    const userId = requireSelf(req, res, req.params.userId);
    if (!userId) return;
    const requested = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requested) ? Math.min(200, Math.max(1, requested)) : 50;
    res.json({ success: true, history: await formatHistory(userId, limit) });
  }));

  app.get('/miniapp/api/user-history/:userId', apiRoute(async (req, res) => {
    const userId = requireSelf(req, res, req.params.userId);
    if (!userId) return;
    const requested = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requested) ? Math.min(200, Math.max(1, requested)) : 50;
    res.json({ success: true, history: await formatHistory(userId, limit) });
  }));

  app.get('/miniapp/api/is-admin/:userId', apiRoute(async (req, res) => {
    const userId = requireSelf(req, res, req.params.userId);
    if (!userId) return;
    res.json({ success: true, isAdmin: await isAdmin(userId), isOwner: await isOwner(userId) });
  }));

  app.get('/miniapp/api/tasks', apiRoute(async (req, res) => {
    const tasks = await Task.find({ isActive: { $ne: false }, isComplete: true }).sort({ createdAt: -1 }).lean();
    const userId = req.telegramUserId;
    res.json({
      success: true,
      tasks: tasks.map((task) => ({
        taskId: task.taskId,
        title: task.title,
        reward: Number(task.reward) || 0,
        link: task.link,
        description: task.description || '',
        taskType: task.taskType || 'photo',
        expiresAt: task.expiresAt || null,
        completedUsers: (task.completedUsers || []).some((id) => Number(id) === userId) ? [userId] : []
      }))
    });
  }));

  app.get('/miniapp/api/total-balance', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const [summary, totalUsers] = await Promise.all([
      User.aggregate([{ $group: { _id: null, totalBalance: { $sum: '$balance' } } }]),
      User.countDocuments({})
    ]);
    res.json({ success: true, totalBalance: summary[0] ? Number(summary[0].totalBalance) || 0 : 0, totalUsers });
  }));

  app.get('/miniapp/api/check-user/:userId', apiRoute(async (req, res) => {
    const targetId = parseTelegramId(req.params.userId);
    if (!targetId) return jsonError(res, 400, 'Enter a valid user ID.');
    const user = await User.findOne({ userId: targetId }).lean();
    if (!user || user.isBanned) return jsonError(res, 404, 'User not found.');
    const result = {
      userId: user.userId,
      firstName: user.firstName || 'User',
      username: user.username || '',
      photoUrl: targetId === req.telegramUserId ? await loadUserPhoto(targetId) : null
    };
    // Do not reveal another user's balance to ordinary Mini App users.
    if (targetId === req.telegramUserId || await isAdmin(req.telegramUserId)) result.balance = Number(user.balance) || 0;
    res.json({ success: true, user: result });
  }));

  app.post('/miniapp/api/update-payment', apiRoute(async (req, res) => {
    const userId = req.telegramUserId;
    const field = String(req.body && req.body.field || '');
    const value = String(req.body && req.body.value || '').trim();
    const maxLength = 120;
    if (!['walletAccount', 'upiId', 'bankAccNo', 'bankIfsc', 'amazonEmail', 'redeemCodeAddr'].includes(field)) {
      return jsonError(res, 400, 'Invalid payment field.');
    }
    if (!value || value.length > maxLength || /[\r\n\0]/.test(value)) return jsonError(res, 400, 'Enter valid payment details.');
    if (field === 'upiId' && !validateUPI(value)) return jsonError(res, 400, 'Enter a valid UPI ID.');
    if (field === 'bankAccNo' && !validateBankAcc(value)) return jsonError(res, 400, 'Enter a valid bank account number.');
    if (field === 'bankIfsc' && !validateIFSC(value.toUpperCase())) return jsonError(res, 400, 'Enter a valid IFSC code.');
    if (field === 'amazonEmail' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return jsonError(res, 400, 'Enter a valid email address.');
    if ((field === 'walletAccount' || field === 'redeemCodeAddr') && value.length < 3) return jsonError(res, 400, 'Payment details are too short.');

    const normalizedValue = field === 'bankIfsc' ? value.toUpperCase() : value;
    const update = { [field]: normalizedValue };
    await getCurrentUser(req);
    const user = await User.findOneAndUpdate({ userId }, { $set: update }, { new: true, runValidators: true });
    if (!user) return jsonError(res, 404, 'User not found.');
    res.json({ success: true, message: 'Payment details updated.' });
  }));

  app.post('/miniapp/api/withdraw', apiRoute(async (req, res) => {
    const userId = req.telegramUserId;
    const amount = Number(req.body && req.body.amount);
    const methodInput = String(req.body && req.body.method || '').trim().toLowerCase();
    const methodMap = {
      upi: { name: 'upi', label: 'UPI', fields: ['upiId'] },
      bank: { name: 'bank', label: 'Bank', fields: ['bankAccNo', 'bankIfsc'] },
      wallet: { name: 'wallet', label: 'Wallet', fields: ['walletNumber', 'walletAccount'] },
      amazon: { name: 'amazon', label: 'Amazon', fields: ['amazonEmail'] },
      redeem: { name: 'redeem', label: 'Redeem', fields: ['redeemCodeAddr'] }
    };
    const method = methodMap[methodInput];
    if (!method) return jsonError(res, 400, 'Invalid withdrawal method.');
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) return jsonError(res, 400, 'Enter a valid withdrawal amount.');
    const roundedAmount = Math.round(amount * 100) / 100;
    if (await getConfig('withdraw_enabled', true) === false && !(await isAdmin(userId))) {
      return jsonError(res, 403, 'Withdrawals are currently disabled.');
    }

    const user = await getCurrentUser(req);
    if (!user) return jsonError(res, 404, 'User not found.');
    if (user.isBanned) return jsonError(res, 403, 'This account cannot make withdrawals.');

    let details = '';
    if (method.name === 'bank') {
      if (!isSet(user.bankAccNo) || !isSet(user.bankIfsc)) return jsonError(res, 400, 'Bank details are not linked.');
      details = `${user.bankAccNo}, ${user.bankIfsc}`;
    } else if (method.name === 'wallet') {
      details = isSet(user.walletNumber) ? user.walletNumber : (isSet(user.walletAccount) ? user.walletAccount : '');
    } else {
      const field = method.fields[0];
      details = isSet(user[field]) ? String(user[field]) : '';
    }
    if (!details) return jsonError(res, 400, `${method.label} details are not linked.`);

    const methodSettings = await WithdrawSettings.findOne({ method: method.name }).lean();
    if (methodSettings && methodSettings.isActive === false && !(await isAdmin(userId))) {
      return jsonError(res, 403, `${method.label} withdrawals are currently disabled.`);
    }
    const globalMin = Number(await getConfig('min_withdraw', 10)) || 10;
    const globalMax = Number(await getConfig('max_withdraw', 10000)) || 10000;
    const minAmount = methodSettings && Number(methodSettings.minAmount) > 0 ? Number(methodSettings.minAmount) : globalMin;
    const maxAmount = methodSettings && Number(methodSettings.maxAmount) > 0 ? Number(methodSettings.maxAmount) : globalMax;
    if (roundedAmount < minAmount || roundedAmount > maxAmount) {
      return jsonError(res, 400, `Withdrawal must be between ₹${minAmount} and ₹${maxAmount}.`);
    }

    const slabs = methodSettings && Array.isArray(methodSettings.taxSlabs) ? methodSettings.taxSlabs : [];
    const taxAmount = Math.round(Math.max(0, Math.min(roundedAmount, Number(calculateFixedTax(roundedAmount, slabs)) || 0)) * 100) / 100;
    const taxPercent = methodSettings && Number(methodSettings.taxPercent) > 0 ? Number(methodSettings.taxPercent) : 0;
    const netAmount = Math.round((roundedAmount - taxAmount) * 100) / 100;

    const oldBalance = Number(user.balance) || 0;
    const updatedUser = await User.findOneAndUpdate(
      { userId, balance: { $gte: roundedAmount } },
      { $inc: { balance: -roundedAmount, withdrawnTotal: roundedAmount } },
      { new: true }
    );
    if (!updatedUser) return jsonError(res, 400, 'Insufficient balance.');

    const withdrawalId = `M${Date.now().toString(36)}${crypto.randomBytes(8).toString('hex')}`;
    const approvedCount = await Withdrawal.countDocuments({ userId, status: 'Approved' });
    const withdrawal = {
      withdrawalId,
      userId,
      userWithdrawalCount: approvedCount + 1,
      amount: roundedAmount,
      method: method.label,
      details,
      status: 'Pending',
      isGateway: false,
      txnNumber: generateTxnNumber(),
      paymentRef: generatePaymentRef(),
      taxPercent,
      taxAmount,
      netAmount,
      oldBalance,
      newBalance: Number(updatedUser.balance) || 0
    };

    try {
      await Withdrawal.create(withdrawal);
    } catch (error) {
      await User.updateOne({ userId }, { $inc: { balance: roundedAmount, withdrawnTotal: -roundedAmount } }).catch(() => {});
      throw error;
    }

    if (taxAmount > 0) {
      const ownerId = Number(await getConfig('owner_id', MAIN_OWNER_ID)) || MAIN_OWNER_ID;
      await User.updateOne({ userId: ownerId }, { $inc: { balance: taxAmount } }).catch(() => {});
      await logBalanceHistory(ownerId, `Withdrawal Tax (${method.name})`, taxAmount);
    }
    await logBalanceHistory(userId, `Withdrawn via ${method.label} (Mini App)`, -roundedAmount);
    await notifyPayoutChannel({ method: method.name, user, withdrawal, settings: methodSettings });

    res.json({ success: true, withdrawalId, newBalance: Number(updatedUser.balance) || 0, message: 'Withdrawal request submitted.' });
  }));

  app.get('/miniapp/api/upi-settings', apiRoute(async (_req, res) => {
    const [min, max, upiId, addFundEnabled, autoUpiEnabled] = await Promise.all([
      getConfig('auto_upi_min', 5),
      getConfig('auto_upi_max', 200),
      getConfig('auto_upi_id', ''),
      getConfig('add_fund_enabled', true),
      getConfig('auto_upi_enabled', true)
    ]);
    res.json({
      success: true,
      min: Number(min) || 5,
      max: Number(max) || 200,
      upiId: String(upiId || ''),
      enabled: addFundEnabled !== false && autoUpiEnabled !== false
    });
  }));

  app.post('/miniapp/api/upi/verify', apiRoute(async (req, res) => {
    const userId = req.telegramUserId;
    const amount = Number(req.body && req.body.amount);
    const utr = String(req.body && req.body.utr || '').trim();
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) return jsonError(res, 400, 'Enter a valid amount.');
    if (!/^\d{10,30}$/.test(utr)) return jsonError(res, 400, 'Enter a valid UTR number.');
    if (await getConfig('add_fund_enabled', true) === false || await getConfig('auto_upi_enabled', true) === false) {
      return jsonError(res, 403, 'Add Fund is currently disabled.');
    }
    const min = Number(await getConfig('auto_upi_min', 5)) || 5;
    const max = Number(await getConfig('auto_upi_max', 200)) || 200;
    const roundedAmount = Math.round(amount * 100) / 100;
    if (roundedAmount < min || roundedAmount > max) return jsonError(res, 400, `Amount must be between ₹${min} and ₹${max}.`);
    if (await UPIPayment.exists({ utr })) return jsonError(res, 409, 'This UTR has already been submitted.');

    const user = await getCurrentUser(req);
    if (!user) return jsonError(res, 404, 'User not found.');
    if (user.isBanned) return jsonError(res, 403, 'This account cannot submit deposits.');
    const configuredUpi = String(await getConfig('auto_upi_id', '') || '').trim();
    const orderId = `M${Date.now().toString(36)}${crypto.randomBytes(7).toString('hex')}`;
    const payment = await UPIPayment.create({
      orderId,
      userId,
      amount: roundedAmount,
      utr,
      upiId: configuredUpi || 'Not Set',
      status: 'Pending',
      source: 'miniapp'
    });
    await notifyDepositReview(payment, user);
    res.json({ success: true, status: 'Pending', orderId, message: 'Deposit request sent for review.' });
  }));

  app.post('/miniapp/api/submit-task', apiRoute(async (req, res) => {
    const userId = req.telegramUserId;
    const taskId = String(req.body && req.body.taskId || '').trim();
    const dataUrl = String(req.body && req.body.photoBase64 || '');
    const match = dataUrl.match(/^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/);
    if (!match || dataUrl.length > 9 * 1024 * 1024) return jsonError(res, 400, 'Upload a JPG or PNG screenshot under 6 MB.');
    const imageBuffer = Buffer.from(match[2], 'base64');
    if (!imageBuffer.length || imageBuffer.length > 6 * 1024 * 1024) return jsonError(res, 400, 'Screenshot is too large.');

    const task = await Task.findOne({ taskId, isActive: { $ne: false }, isComplete: true });
    if (!task) return jsonError(res, 404, 'Task not found or no longer available.');
    if (task.taskType === 'refer') return jsonError(res, 400, 'This task requires a referral submission.');
    if (task.expiresAt && new Date(task.expiresAt) <= new Date()) return jsonError(res, 400, 'This task has expired.');
    if ((task.completedUsers || []).some((id) => Number(id) === userId)) return jsonError(res, 409, 'You already completed this task.');
    if (await TaskSubmission.exists({ userId, taskId, status: { $in: ['Pending', 'Approved'] } })) return jsonError(res, 409, 'A submission for this task is already being reviewed.');

    const user = await getCurrentUser(req);
    if (!user) return jsonError(res, 404, 'User not found.');
    if (user.isBanned) return jsonError(res, 403, 'This account cannot submit tasks.');
    const submissionId = `M${Date.now().toString(36)}${crypto.randomBytes(7).toString('hex')}`;
    const photo = new InputFile(imageBuffer, `task-${submissionId}.${match[1] === 'image/png' ? 'png' : 'jpg'}`);
    const target = task.alertChannel && task.alertChannel !== 'Not Set'
      ? task.alertChannel
      : (await getConfig('default_task_alert_channel', 'Not Set'));
    const reviewTarget = target && target !== 'Not Set' ? target : MAIN_OWNER_ID;
    const submissionForNotice = {
      submissionId,
      userId,
      userName: (user && user.firstName) || req.telegramUser.first_name || 'User'
    };
    let sentMessage;
    try {
      sentMessage = await bot.api.sendPhoto(reviewTarget, photo, {
        caption: [
          '<b>NEW TASK SUBMISSION</b>',
          `User: ${escapeHtml(submissionForNotice.userName)} (<code>${userId}</code>)`,
          `Task: ${escapeHtml(task.title || task.taskId)}`,
          `Reward: ${(Number(task.reward) || 0).toFixed(2)} INR`,
          'Type: Screenshot'
        ].join('\n'),
        parse_mode: 'HTML'
      });
    } catch (_) {
      return jsonError(res, 503, 'Could not send the screenshot for admin review. Please try again later.');
    }
    const sentPhoto = sentMessage && sentMessage.photo && sentMessage.photo[sentMessage.photo.length - 1];
    if (!sentPhoto || !sentPhoto.file_id) return jsonError(res, 502, 'Telegram did not accept the screenshot.');

    try {
      await TaskSubmission.create({
        submissionId,
        userId,
        userName: submissionForNotice.userName,
        taskId,
        taskTitle: task.title || taskId,
        reward: Number(task.reward) || 0,
        photoFileId: sentPhoto.file_id,
        status: 'Pending'
      });
    } catch (error) {
      await bot.api.deleteMessage(reviewTarget, sentMessage.message_id).catch(() => {});
      throw error;
    }
    const replyMarkup = {
      inline_keyboard: [[
        { text: 'Approve', callback_data: `task_app_${submissionId}` },
        { text: 'Reject', callback_data: `task_rej_${submissionId}` }
      ]]
    };
    try {
      await bot.api.editMessageReplyMarkup(reviewTarget, sentMessage.message_id, replyMarkup);
    } catch (_) {
      await bot.api.sendMessage(reviewTarget, `Review task submission ${submissionId}:`, { reply_markup: replyMarkup }).catch(() => {});
    }
    res.json({ success: true, submissionId, message: 'Task submitted for review.' });
  }));

  app.post('/miniapp/api/submit-refer', apiRoute(async (req, res) => {
    const userId = req.telegramUserId;
    const taskId = String(req.body && req.body.taskId || '').trim();
    const referValue = String(req.body && req.body.referValue || '').trim();
    if (!referValue || referValue.length > 500) return jsonError(res, 400, 'Enter a valid referral link or ID.');
    const task = await Task.findOne({ taskId, isActive: { $ne: false }, isComplete: true });
    if (!task) return jsonError(res, 404, 'Task not found or no longer available.');
    if (task.taskType !== 'refer') return jsonError(res, 400, 'This task does not accept referral submissions.');
    if (task.expiresAt && new Date(task.expiresAt) <= new Date()) return jsonError(res, 400, 'This task has expired.');
    if ((task.completedUsers || []).some((id) => Number(id) === userId)) return jsonError(res, 409, 'You already completed this task.');
    if (await TaskSubmission.exists({ userId, taskId, status: { $in: ['Pending', 'Approved'] } })) return jsonError(res, 409, 'A submission for this task is already being reviewed.');

    const user = await getCurrentUser(req);
    if (!user) return jsonError(res, 404, 'User not found.');
    if (user.isBanned) return jsonError(res, 403, 'This account cannot submit tasks.');
    const submissionId = `M${Date.now().toString(36)}${crypto.randomBytes(7).toString('hex')}`;
    const userName = user.firstName || req.telegramUser.first_name || 'User';
    const target = task.alertChannel && task.alertChannel !== 'Not Set'
      ? task.alertChannel
      : (await getConfig('default_task_alert_channel', 'Not Set'));
    const reviewTarget = target && target !== 'Not Set' ? target : MAIN_OWNER_ID;
    const noticeSubmission = { submissionId, userId, userName };
    await TaskSubmission.create({
      submissionId,
      userId,
      userName,
      taskId,
      taskTitle: task.title || taskId,
      reward: Number(task.reward) || 0,
      photoFileId: `REFER: ${referValue}`,
      status: 'Pending'
    });
    try {
      await notifyTaskReview(task, noticeSubmission, reviewTarget, null);
    } catch (_) {
      await TaskSubmission.deleteOne({ submissionId, status: 'Pending' }).catch(() => {});
      return jsonError(res, 503, 'Could not send the referral for admin review. Please try again later.');
    }
    res.json({ success: true, submissionId, message: 'Referral submitted for review.' });
  }));

  app.get('/miniapp/api/verify/:userId', apiRoute(async (req, res) => {
    const userId = requireSelf(req, res, req.params.userId);
    if (!userId) return;
    const [user, enabledValue, verification, photoUrl] = await Promise.all([
      getCurrentUser(req),
      getConfig('verification_enabled', false),
      Verification.findOne({ userId }).lean(),
      loadUserPhoto(userId)
    ]);
    const verificationEnabled = enabledValue === true || enabledValue === 'true';
    res.json({
      success: true,
      userId,
      firstName: (user && user.firstName) || req.telegramUser.first_name || 'User',
      username: (user && user.username) || req.telegramUser.username || '',
      userPhotoUrl: photoUrl,
      botName: await getConfig('bot_name', 'Task Earn Bot'),
      botPhotoUrl: await getConfig('bot_photo_url', ''),
      verifyEnabled: verificationEnabled,
      verified: !verificationEnabled || Boolean(verification && verification.verified),
      reason: verification && verification.reason || ''
    });
  }));

  app.post('/miniapp/api/verify/submit', apiRoute(async (req, res) => {
    const user = await getCurrentUser(req);
    if (!user) return jsonError(res, 404, 'User not found.');
    if (user.isBanned) return jsonError(res, 403, 'This account cannot be verified.');

    const enabledValue = await getConfig('verification_enabled', false);
    const enabled = enabledValue === true || enabledValue === 'true';
    if (!enabled) return res.json({ success: true, verified: true, verifyEnabled: false });

    const deviceHash = String(req.body && req.body.deviceHash || '').trim();
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(deviceHash)) return jsonError(res, 400, 'Invalid device verification data.');

    const existing = await Verification.findOne({ userId: req.telegramUserId });
    if (existing && existing.deviceHash && existing.deviceHash !== deviceHash) {
      return jsonError(res, 409, 'This account is already linked to another device.');
    }
    if (existing && existing.verified) return res.json({ success: true, verified: true });

    const now = new Date();
    if (existing) {
      const updated = await Verification.findOneAndUpdate(
        {
          userId: req.telegramUserId,
          $or: [
            { deviceHash },
            { deviceHash: '' },
            { deviceHash: { $exists: false } }
          ]
        },
        { $set: { deviceHash, verified: true, reason: '', verifiedAt: now } },
        { new: true }
      );
      if (updated) return res.json({ success: true, verified: true });
      const latest = await Verification.findOne({ userId: req.telegramUserId }).lean();
      if (latest && latest.verified && (!latest.deviceHash || latest.deviceHash === deviceHash)) {
        return res.json({ success: true, verified: true });
      }
      return jsonError(res, 409, 'This account is already linked to another device.');
    }

    try {
      await Verification.create({ userId: req.telegramUserId, deviceHash, verified: true, reason: '', verifiedAt: now });
      return res.json({ success: true, verified: true });
    } catch (error) {
      if (!error || error.code !== 11000) throw error;
      const latest = await Verification.findOne({ userId: req.telegramUserId }).lean();
      if (latest && latest.verified && latest.deviceHash === deviceHash) return res.json({ success: true, verified: true });
      return jsonError(res, 409, 'This account is already linked to another device.');
    }
  }));

  app.post('/miniapp/api/gift/redeem', apiRoute(async (req, res) => {
    const userId = req.telegramUserId;
    const code = String(req.body && req.body.code || '').trim();
    if (!code || code.length > 100 || /[\r\n\0]/.test(code)) return jsonError(res, 400, 'Enter a valid gift code.');
    const user = await getCurrentUser(req);
    if (!user) return jsonError(res, 404, 'User not found.');
    if (user.isBanned) return jsonError(res, 403, 'This account cannot redeem gift codes.');

    const candidate = await GiftCode.findOne({ code, type: 'redeem' }).select('code amount').lean();
    const rawAmount = candidate ? Number(candidate.amount) : 0;
    const amount = Number.isFinite(rawAmount) ? Math.round(rawAmount * 100) / 100 : 0;
    if (!candidate || amount <= 0 || amount > 10000000) {
      return jsonError(res, 404, 'This gift code is invalid, expired, or already used.');
    }

    const gift = await GiftCode.findOneAndUpdate(
      {
        code: candidate.code,
        type: 'redeem',
        usedUsers: { $ne: userId },
        $expr: {
          $lt: [
            { $size: { $ifNull: ['$usedUsers', []] } },
            { $ifNull: ['$maxUses', 1] }
          ]
        }
      },
      { $addToSet: { usedUsers: userId } },
      { new: true }
    );
    if (!gift) return jsonError(res, 404, 'This gift code is invalid, expired, or already used.');

    let updated;
    try {
      updated = await User.findOneAndUpdate({ userId }, { $inc: { balance: amount } }, { new: true });
      if (!updated) throw new Error('User not found while crediting gift code.');
    } catch (error) {
      await GiftCode.updateOne({ _id: gift._id }, { $pull: { usedUsers: userId } }).catch(() => {});
      if (error.message === 'User not found while crediting gift code.') return jsonError(res, 404, 'User not found.');
      throw error;
    }

    await logBalanceHistory(userId, `Gift Redeemed (${gift.code})`, amount);
    res.json({ success: true, amount, newBalance: Number(updated.balance) || 0 });
  }));

  app.post('/miniapp/api/quick-pay', apiRoute(async (req, res) => {
    const senderId = req.telegramUserId;
    const receiverId = parseTelegramId(req.body && req.body.receiverId);
    const amountValue = Number(req.body && req.body.amount);
    if (!receiverId) return jsonError(res, 400, 'Enter a valid recipient ID.');
    if (receiverId === senderId) return jsonError(res, 400, 'Cannot send money to yourself.');
    if (!Number.isFinite(amountValue) || amountValue <= 0 || amountValue > 10000000) return jsonError(res, 400, 'Enter a valid amount.');
    const amount = Math.round(amountValue * 100) / 100;
    if (await getConfig('quick_pay_enabled', true) === false) return jsonError(res, 403, 'Quick Pay is currently disabled.');

    const [sender, receiver] = await Promise.all([
      getCurrentUser(req),
      User.findOne({ userId: receiverId })
    ]);
    if (!sender) return jsonError(res, 404, 'Sender not found.');
    if (!receiver || receiver.isBanned) return jsonError(res, 404, 'Recipient not found.');
    if (sender.isBanned) return jsonError(res, 403, 'This account cannot make payments.');

    const privileged = (await isAdmin(senderId)) || (await isOwner(senderId)) || (await isWhitelisted(senderId));
    const unlimited = privileged && (await getConfig('quick_pay_unlimited', true));
    const negativeAllowed = await getConfig('quick_pay_negative_balance', false);
    const taxPercentRaw = Number(await getConfig('quick_pay_tax_percent', 0)) || 0;
    const taxEnabled = await getConfig('quick_pay_tax_enabled', taxPercentRaw > 0);
    const taxPercent = taxEnabled ? Math.min(50, Math.max(0, taxPercentRaw)) : 0;
    const taxAmount = Math.round(amount * taxPercent) / 100;
    const creditedAmount = Math.round((amount - taxAmount) * 100) / 100;

    let updatedSender = sender;
    if (!unlimited) {
      const debitQuery = { userId: senderId };
      if (!negativeAllowed) debitQuery.balance = { $gte: amount };
      updatedSender = await User.findOneAndUpdate(debitQuery, { $inc: { balance: -amount } }, { new: true });
      if (!updatedSender) return jsonError(res, 400, 'Insufficient balance.');
    }

    let updatedReceiver;
    try {
      updatedReceiver = await User.findOneAndUpdate({ userId: receiverId }, { $inc: { balance: creditedAmount } }, { new: true });
      if (!updatedReceiver) throw new Error('Recipient no longer exists.');
    } catch (error) {
      if (!unlimited) await User.updateOne({ userId: senderId }, { $inc: { balance: amount } }).catch(() => {});
      throw error;
    }

    if (unlimited) await logBalanceHistory(senderId, `Admin Quick Pay to ${receiverId} (Unlimited)`, 0);
    else await logBalanceHistory(senderId, `Quick Pay to ${receiverId}`, -amount);
    await logBalanceHistory(receiverId, `Quick Pay from ${senderId}`, creditedAmount);
    if (taxAmount > 0) {
      const ownerId = Number(await getConfig('owner_id', MAIN_OWNER_ID)) || MAIN_OWNER_ID;
      await User.updateOne({ userId: ownerId }, { $inc: { balance: taxAmount } }).catch(() => {});
      await logBalanceHistory(ownerId, `Quick Pay Tax from ${senderId}`, taxAmount);
    }
    await sendUserNotice(receiverId, `💸 You received ₹${creditedAmount.toFixed(2)} from ${escapeHtml(sender.firstName || 'User')}.`);
    res.json({
      success: true,
      message: 'Payment sent.',
      amount,
      creditedAmount,
      senderBalance: Number(updatedSender.balance) || 0
    });
  }));

  // Admin read endpoints.
  app.get('/miniapp/api/admin/settings', apiRoute(async (req, res) => {
    const settings = await getPublicSettings();
    if (await isAdmin(req.telegramUserId)) return res.json({ success: true, settings });
    res.json({
      success: true,
      settings: {
        min_withdraw: settings.min_withdraw,
        max_withdraw: settings.max_withdraw,
        add_fund_enabled: settings.add_fund_enabled,
        quick_pay_tax_enabled: settings.quick_pay_tax_enabled,
        quick_pay_tax_percent: settings.quick_pay_tax_percent
      }
    });
  }));

  app.get('/miniapp/api/gateways', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const gateways = await Gateway.find({}).select('name url url_template isActive minAmount maxAmount taxPercent payoutChannel createdAt').sort({ createdAt: -1 }).lean();
    res.json({ success: true, gateways });
  }));

  app.get('/miniapp/api/admin/pending-withdrawals', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const withdrawals = await Withdrawal.find({ status: 'Pending' }).sort({ createdAt: -1 }).limit(500).lean();
    res.json({ success: true, withdrawals });
  }));

  app.get('/miniapp/api/admin/pending-addfunds', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const payments = await UPIPayment.find({ status: 'Pending' }).sort({ createdAt: -1 }).limit(500).lean();
    const userIds = Array.from(new Set(payments.map((payment) => payment.userId)));
    const users = userIds.length
      ? await User.find({ userId: { $in: userIds } }).select('userId firstName username').lean()
      : [];
    const usersById = new Map(users.map((user) => [Number(user.userId), user]));
    res.json({
      success: true,
      addFunds: payments.map((payment) => {
        const user = usersById.get(Number(payment.userId));
        return {
          requestId: payment.orderId,
          orderId: payment.orderId,
          userId: payment.userId,
          userName: user && (user.firstName || user.username) || 'User',
          amount: Number(payment.amount) || 0,
          method: 'UPI',
          proofFileId: payment.utr,
          utr: payment.utr,
          createdAt: payment.createdAt,
          status: payment.status
        };
      })
    });
  }));

  app.get('/miniapp/api/admin/pending-submissions', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const submissions = await TaskSubmission.find({ status: 'Pending' }).sort({ createdAt: -1 }).limit(500).lean();
    res.json({ success: true, submissions });
  }));

  app.get('/miniapp/api/admin/all-users', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const users = await User.find({}).select('userId firstName username balance withdrawnTotal isBanned createdAt').sort({ createdAt: -1 }).limit(2000).lean();
    res.json({ success: true, users });
  }));

  app.get('/miniapp/api/admin/list', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const configuredOwner = Number(await getConfig('owner_id', MAIN_OWNER_ID)) || MAIN_OWNER_ID;
    const ownerIds = Array.from(new Set([Number(MAIN_OWNER_ID), configuredOwner]));
    const rows = [];
    for (const ownerId of ownerIds) {
      const user = await User.findOne({ userId: ownerId }).select('userId firstName username').lean();
      rows.push({ userId: ownerId, name: user && user.firstName || 'Owner', role: 'owner' });
    }
    const admins = await BotAdmin.find({}).sort({ addedAt: 1 }).lean();
    for (const admin of admins) {
      if (ownerIds.includes(Number(admin.userId))) continue;
      const user = await User.findOne({ userId: admin.userId }).select('firstName username').lean();
      rows.push({ userId: admin.userId, name: user && user.firstName || (user && user.username) || 'Admin', role: admin.isActive === false ? 'disabled' : 'admin' });
    }
    res.json({ success: true, admins: rows });
  }));

  // Withdrawal and deposit moderation. Status changes are conditional so a
  // repeated click cannot approve/refund/credit the same request twice.
  app.post('/miniapp/api/admin/approve-wd/:id', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const id = String(req.params.id || '').slice(0, 80);
    const adminName = req.telegramUser.username ? `@${req.telegramUser.username}` : (req.telegramUser.first_name || 'Admin');
    const withdrawal = await Withdrawal.findOneAndUpdate(
      { withdrawalId: id, status: 'Pending' },
      { $set: { status: 'Approved', approvedBy: adminName, approvedAt: new Date(), txnNumber: generateTxnNumber() } },
      { new: true }
    );
    if (!withdrawal) return jsonError(res, 409, 'Withdrawal not found or already processed.');
    await LiveFund.findOneAndUpdate({ key: 'main_fund' }, { $inc: { usedFund: withdrawal.amount } }, { upsert: true });
    await logAdminAction(req.telegramUserId, req.telegramUser.first_name || 'Admin', 'Mini App Withdrawal Approved', id, withdrawal.amount, withdrawal.userId);
    await sendUserNotice(withdrawal.userId, `✅ Your withdrawal of ₹${Number(withdrawal.netAmount || withdrawal.amount).toFixed(2)} has been approved.`);
    res.json({ success: true, withdrawal });
  }));

  app.post('/miniapp/api/admin/reject-wd/:id', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const id = String(req.params.id || '').slice(0, 80);
    const adminName = req.telegramUser.username ? `@${req.telegramUser.username}` : (req.telegramUser.first_name || 'Admin');
    const withdrawal = await Withdrawal.findOneAndUpdate(
      { withdrawalId: id, status: 'Pending' },
      { $set: { status: 'Rejected', approvedBy: adminName, approvedAt: new Date() } },
      { new: true }
    );
    if (!withdrawal) return jsonError(res, 409, 'Withdrawal not found or already processed.');
    const updatedUser = await User.findOneAndUpdate(
      { userId: withdrawal.userId },
      { $inc: { balance: withdrawal.amount, withdrawnTotal: -withdrawal.amount } },
      { new: true }
    );
    await logBalanceHistory(withdrawal.userId, 'Withdrawal Refunded', withdrawal.amount);
    const taxAmount = Math.max(0, Number(withdrawal.taxAmount) || 0);
    if (taxAmount > 0) {
      const ownerId = Number(await getConfig('owner_id', MAIN_OWNER_ID)) || MAIN_OWNER_ID;
      const taxOwner = await User.findOneAndUpdate({ userId: ownerId }, { $inc: { balance: -taxAmount } }, { new: true });
      if (taxOwner) await logBalanceHistory(ownerId, 'Withdrawal Tax Reversed (Rejected)', -taxAmount);
    }
    await logAdminAction(req.telegramUserId, req.telegramUser.first_name || 'Admin', 'Mini App Withdrawal Rejected', id, withdrawal.amount, withdrawal.userId);
    await sendUserNotice(withdrawal.userId, `❌ Your withdrawal was rejected. ₹${Number(withdrawal.amount).toFixed(2)} has been refunded${updatedUser ? `; balance: ₹${Number(updatedUser.balance).toFixed(2)}` : ''}.`);
    res.json({ success: true, withdrawal, newBalance: updatedUser ? Number(updatedUser.balance) : null });
  }));

  app.post('/miniapp/api/admin/approve-af/:id', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const orderId = String(req.params.id || '').slice(0, 80);
    const payment = await UPIPayment.findOneAndUpdate(
      { orderId, status: 'Pending' },
      { $set: { status: 'Approved', verifiedAt: new Date(), approvedBy: req.telegramUser.username || req.telegramUser.first_name || 'Admin' } },
      { new: true }
    );
    if (!payment) return jsonError(res, 409, 'Deposit not found or already processed.');
    const updatedUser = await User.findOneAndUpdate({ userId: payment.userId }, { $inc: { balance: payment.amount } }, { new: true });
    await logBalanceHistory(payment.userId, `UPI Deposit (UTR: ${payment.utr})`, payment.amount);
    await logAdminAction(req.telegramUserId, req.telegramUser.first_name || 'Admin', 'Mini App Deposit Approved', orderId, payment.amount, payment.userId);
    await sendUserNotice(payment.userId, `✅ Deposit approved. ₹${Number(payment.amount).toFixed(2)} has been added to your balance.`);
    res.json({ success: true, newBalance: updatedUser ? Number(updatedUser.balance) : null });
  }));

  app.post('/miniapp/api/admin/reject-af/:id', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const orderId = String(req.params.id || '').slice(0, 80);
    const payment = await UPIPayment.findOneAndUpdate(
      { orderId, status: 'Pending' },
      { $set: { status: 'Rejected', verifiedAt: new Date(), approvedBy: req.telegramUser.username || req.telegramUser.first_name || 'Admin' } },
      { new: true }
    );
    if (!payment) return jsonError(res, 409, 'Deposit not found or already processed.');
    await logAdminAction(req.telegramUserId, req.telegramUser.first_name || 'Admin', 'Mini App Deposit Rejected', orderId, payment.amount, payment.userId);
    await sendUserNotice(payment.userId, `❌ Your deposit request for ₹${Number(payment.amount).toFixed(2)} was rejected.`);
    res.json({ success: true });
  }));

  app.post('/miniapp/api/admin/approve-sub/:id', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const id = String(req.params.id || '').slice(0, 80);
    const submission = await TaskSubmission.findOneAndUpdate(
      { submissionId: id, status: 'Pending' },
      { $set: { status: 'Approved' } },
      { new: true }
    );
    if (!submission) return jsonError(res, 409, 'Submission not found or already processed.');
    const [updatedUser] = await Promise.all([
      User.findOneAndUpdate({ userId: submission.userId }, { $inc: { balance: submission.reward } }, { new: true }),
      Task.updateOne({ taskId: submission.taskId }, { $addToSet: { completedUsers: submission.userId } })
    ]);
    await logBalanceHistory(submission.userId, `Task Approved (${submission.taskTitle})`, submission.reward);
    await logAdminAction(req.telegramUserId, req.telegramUser.first_name || 'Admin', 'Mini App Task Approved', submission.taskTitle, submission.reward, submission.userId);
    await sendUserNotice(submission.userId, `✅ Task approved: ${escapeHtml(submission.taskTitle)}. Reward: ₹${Number(submission.reward).toFixed(2)}.`);
    res.json({ success: true, newBalance: updatedUser ? Number(updatedUser.balance) : null });
  }));

  app.post('/miniapp/api/admin/reject-sub/:id', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const id = String(req.params.id || '').slice(0, 80);
    const submission = await TaskSubmission.findOneAndUpdate(
      { submissionId: id, status: 'Pending' },
      { $set: { status: 'Rejected' } },
      { new: true }
    );
    if (!submission) return jsonError(res, 409, 'Submission not found or already processed.');
    await logAdminAction(req.telegramUserId, req.telegramUser.first_name || 'Admin', 'Mini App Task Rejected', submission.taskTitle, 0, submission.userId);
    await sendUserNotice(submission.userId, `❌ Task submission rejected: ${escapeHtml(submission.taskTitle)}.`);
    res.json({ success: true });
  }));

  app.post('/miniapp/api/admin/settings/update', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const key = String(req.body && req.body.key || '');
    const value = req.body && req.body.value;
    const booleanKeys = ['add_fund_enabled', 'withdraw_enabled', 'auto_upi_enabled', 'bot_active', 'quick_pay_enabled', 'quick_pay_tax_enabled'];
    const numericKeys = ['min_withdraw', 'max_withdraw', 'tax_percent', 'auto_upi_min', 'auto_upi_max', 'quick_pay_tax_percent'];
    const stringKeys = ['support_username', 'payout_channel', 'auto_upi_id'];
    if (![...booleanKeys, ...numericKeys, ...stringKeys].includes(key)) return jsonError(res, 400, 'This setting cannot be changed here.');

    let normalized = value;
    if (booleanKeys.includes(key)) {
      if (typeof value !== 'boolean') return jsonError(res, 400, 'Setting must be true or false.');
    } else if (numericKeys.includes(key)) {
      normalized = Number(value);
      if (!Number.isFinite(normalized) || normalized < 0 || normalized > 10000000) return jsonError(res, 400, 'Enter a valid number.');
      if (key === 'tax_percent' && normalized > 50) return jsonError(res, 400, 'Tax must be between 0 and 50 percent.');
      if (key === 'quick_pay_tax_percent' && normalized > 50) return jsonError(res, 400, 'Quick Pay tax must be between 0 and 50 percent.');
    } else {
      normalized = String(value || '').trim();
      if (!normalized || normalized.length > 160 || /[\r\n\0]/.test(normalized)) return jsonError(res, 400, 'Enter a valid setting value.');
    }
    await setConfig(key, normalized);
    await logAdminAction(req.telegramUserId, req.telegramUser.first_name || 'Admin', 'Mini App Setting Updated', key, 0, null);
    res.json({ success: true, key, value: normalized });
  }));

  app.post('/miniapp/api/admin/save-config', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const key = String(req.body && req.body.key || '');
    const value = String(req.body && req.body.value || '').trim();
    const allowed = ['app_logo', 'btn_home', 'btn_task', 'btn_pay', 'btn_profile'];
    if (!allowed.includes(key)) return jsonError(res, 400, 'This setting cannot be changed here.');
    if (!value || value.length > 50 || /[\r\n\0]/.test(value)) return jsonError(res, 400, 'Enter a value between 1 and 50 characters.');
    await setConfig(key, value);
    await logAdminAction(req.telegramUserId, req.telegramUser.first_name || 'Admin', 'Mini App Appearance Updated', key, 0, null);
    res.json({ success: true, key, value });
  }));

  app.post('/miniapp/api/admin/gateway/create', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const name = String(req.body && req.body.name || '').trim().toUpperCase();
    const url = String(req.body && req.body.url || '').trim();
    if (!/^[A-Z0-9_-]{2,40}$/.test(name)) return jsonError(res, 400, 'Gateway name must use 2–40 letters, numbers, dashes, or underscores.');
    let parsedUrl;
    try { parsedUrl = new URL(url); } catch (_) { return jsonError(res, 400, 'Enter a valid gateway URL.'); }
    if (!['https:', 'http:'].includes(parsedUrl.protocol) || url.length > 2000) return jsonError(res, 400, 'Enter a valid HTTP or HTTPS gateway URL.');
    if (await Gateway.exists({ name })) return jsonError(res, 409, 'A gateway with this name already exists.');
    await Gateway.create({ name, url, isActive: false, createdBy: req.telegramUserId });
    await logAdminAction(req.telegramUserId, req.telegramUser.first_name || 'Admin', 'Mini App Gateway Created', name, 0, null);
    res.json({ success: true });
  }));

  app.post('/miniapp/api/admin/gateway/toggle/:name', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const name = String(req.params.name || '').trim();
    const gateway = await Gateway.findOne({ name });
    if (!gateway) return jsonError(res, 404, 'Gateway not found.');
    gateway.isActive = !gateway.isActive;
    gateway.updatedAt = new Date();
    await gateway.save();
    await logAdminAction(req.telegramUserId, req.telegramUser.first_name || 'Admin', 'Mini App Gateway Toggled', name, 0, null);
    res.json({ success: true, isActive: gateway.isActive });
  }));

  app.post('/miniapp/api/admin/gateway/delete/:name', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const name = String(req.params.name || '').trim();
    const result = await Gateway.deleteOne({ name });
    if (!result.deletedCount) return jsonError(res, 404, 'Gateway not found.');
    await logAdminAction(req.telegramUserId, req.telegramUser.first_name || 'Admin', 'Mini App Gateway Deleted', name, 0, null);
    res.json({ success: true });
  }));

  app.post('/miniapp/api/admin/add-balance', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const userId = parseTelegramId(req.body && req.body.userId);
    const amount = Number(req.body && req.body.amount);
    if (!userId || !Number.isFinite(amount) || amount <= 0 || amount > 10000000) return jsonError(res, 400, 'Enter a valid user ID and amount.');
    const updated = await User.findOneAndUpdate({ userId }, { $inc: { balance: amount } }, { new: true });
    if (!updated) return jsonError(res, 404, 'User not found.');
    await logBalanceHistory(userId, 'Admin Added Balance (Mini App)', amount);
    await logAdminAction(req.telegramUserId, req.telegramUser.first_name || 'Admin', 'Mini App Balance Added', '', amount, userId);
    res.json({ success: true, newBalance: Number(updated.balance) || 0 });
  }));

  app.post('/miniapp/api/admin/remove-balance', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const userId = parseTelegramId(req.body && req.body.userId);
    const amount = Number(req.body && req.body.amount);
    if (!userId || !Number.isFinite(amount) || amount <= 0 || amount > 10000000) return jsonError(res, 400, 'Enter a valid user ID and amount.');
    const updated = await User.findOneAndUpdate({ userId, balance: { $gte: amount } }, { $inc: { balance: -amount } }, { new: true });
    if (!updated) {
      if (!(await User.exists({ userId }))) return jsonError(res, 404, 'User not found.');
      return jsonError(res, 400, 'The user balance is lower than that amount.');
    }
    await logBalanceHistory(userId, 'Admin Removed Balance (Mini App)', -amount);
    await logAdminAction(req.telegramUserId, req.telegramUser.first_name || 'Admin', 'Mini App Balance Removed', '', amount, userId);
    res.json({ success: true, newBalance: Number(updated.balance) || 0 });
  }));

  app.post('/miniapp/api/admin/task/create', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const taskId = String(req.body && req.body.taskId || '').trim();
    const title = String(req.body && req.body.title || '').trim();
    const reward = Number(req.body && req.body.reward);
    const link = String(req.body && req.body.link || '').trim();
    const taskType = String(req.body && req.body.taskType || 'photo').trim().toLowerCase();
    if (!/^[A-Za-z0-9_-]{1,60}$/.test(taskId)) return jsonError(res, 400, 'Task ID must use letters, numbers, dashes, or underscores.');
    if (!title || title.length > 120) return jsonError(res, 400, 'Task title must be between 1 and 120 characters.');
    if (!Number.isFinite(reward) || reward <= 0 || reward > 10000000) return jsonError(res, 400, 'Enter a valid task reward.');
    let parsedLink;
    try { parsedLink = new URL(link); } catch (_) { return jsonError(res, 400, 'Enter a valid task link.'); }
    if (!['http:', 'https:'].includes(parsedLink.protocol)) return jsonError(res, 400, 'Task link must use HTTP or HTTPS.');
    if (!['photo', 'refer', 'affiliate'].includes(taskType)) return jsonError(res, 400, 'Choose photo, refer, or affiliate as the task type.');
    if (await Task.exists({ taskId })) return jsonError(res, 409, 'A task with this ID already exists.');
    await Task.create({
      taskId,
      title,
      reward: Math.round(reward * 100) / 100,
      link,
      taskType,
      alertChannel: await getConfig('default_task_alert_channel', 'Not Set'),
      isActive: true,
      isComplete: true
    });
    await logAdminAction(req.telegramUserId, req.telegramUser.first_name || 'Admin', 'Mini App Task Created', title, reward, null);
    res.json({ success: true });
  }));

  app.post('/miniapp/api/admin/add', apiRoute(async (req, res) => {
    if (!(await requireOwner(req, res))) return;
    const userId = parseTelegramId(req.body && req.body.userId);
    if (!userId) return jsonError(res, 400, 'Enter a valid Telegram user ID.');
    const ownerId = Number(await getConfig('owner_id', MAIN_OWNER_ID)) || MAIN_OWNER_ID;
    if (userId === Number(MAIN_OWNER_ID) || userId === ownerId) return jsonError(res, 400, 'That user is already an owner.');
    if (!(await User.exists({ userId }))) return jsonError(res, 404, 'The user must start the bot before being added as an admin.');
    await BotAdmin.findOneAndUpdate(
      { userId },
      { $set: { isActive: true, disabledAt: null, disabledBy: null }, $setOnInsert: { addedAt: new Date(), addedBy: req.telegramUserId } },
      { upsert: true, new: true }
    );
    await logAdminAction(req.telegramUserId, req.telegramUser.first_name || 'Owner', 'Mini App Admin Added', String(userId), 0, userId);
    res.json({ success: true });
  }));

  app.post('/miniapp/api/admin/remove/:id', apiRoute(async (req, res) => {
    if (!(await requireOwner(req, res))) return;
    const userId = parseTelegramId(req.params.id);
    if (!userId) return jsonError(res, 400, 'Invalid admin ID.');
    const ownerId = Number(await getConfig('owner_id', MAIN_OWNER_ID)) || MAIN_OWNER_ID;
    if (userId === Number(MAIN_OWNER_ID) || userId === ownerId) return jsonError(res, 400, 'An owner cannot be removed as an admin.');
    const result = await BotAdmin.deleteOne({ userId });
    if (!result.deletedCount) return jsonError(res, 404, 'Admin not found.');
    await logAdminAction(req.telegramUserId, req.telegramUser.first_name || 'Owner', 'Mini App Admin Removed', String(userId), 0, userId);
    res.json({ success: true });
  }));

  app.post('/miniapp/api/admin/broadcast', apiRoute(async (req, res) => {
    if (!(await requireAdmin(req, res))) return;
    const message = String(req.body && req.body.message || '').trim();
    if (!message || message.length > 4000) return jsonError(res, 400, 'Message must be between 1 and 4000 characters.');
    const users = await User.find({}).select('userId').lean();
    let sent = 0;
    let failed = 0;
    const concurrency = 5;
    for (let index = 0; index < users.length; index += concurrency) {
      const batch = users.slice(index, index + concurrency);
      const outcomes = await Promise.allSettled(batch.map((user) => bot.api.sendMessage(user.userId, message)));
      for (const result of outcomes) result.status === 'fulfilled' ? sent++ : failed++;
    }
    await logAdminAction(req.telegramUserId, req.telegramUser.first_name || 'Admin', 'Mini App Broadcast Sent', `${sent} sent, ${failed} failed`, 0, null);
    res.json({ success: true, sent, failed, total: users.length });
  }));

  app.use('/miniapp/api', (_req, res) => jsonError(res, 404, 'Mini App API endpoint not found.'));
}

module.exports = { registerMiniAppRoutes };
