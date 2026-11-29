require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { Pool } = require('pg');
const { Telegraf, Markup } = require('telegraf');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const cors = require('cors');

// ================= 1. CONFIG (LIVE-UPDATEABLE) ================= //
const CONFIG = {
    ADMIN_SECRET: process.env.ADMIN_SECRET || 'super_secret_dash_admin_2026',
    KENO_SHARED_SECRET: process.env.KENO_SHARED_SECRET || 'FAST_KENO_DASH_SECRET_KEY_2026',
    KENO_SECRET: process.env.KENO_SECRET || process.env.KENO_SHARED_SECRET || 'dash-fast-keno-hmac-2026',
    REQUIRE_TG_AUTH: process.env.REQUIRE_TG_AUTH === 'true',
    WEBAPP_URL: process.env.WEBAPP_URL || 'https://dashbingo.onrender.com',
    CHANNEL_ID: process.env.CHANNEL_ID || '@DashBingo',

    VERIFY_API_URL: process.env.TELEBIRR_API_URL || process.env.VERIFY_API_URL || 'https://verifiy-server.app.aletcloud.com/api/verify',
    VERIFY_SECRET_TOKEN: process.env.TELEBIRR_SECRET_TOKEN || process.env.VERIFY_SECRET_TOKEN || 'Verifi_Prod_9842_Aymen_X9!2026',

    MINIMUM_DEPOSIT: Number(process.env.MINIMUM_DEPOSIT || 50),
    MIN_WITHDRAW: Number(process.env.MIN_WITHDRAW || 100),
    MAX_WITHDRAW: Number(process.env.MAX_WITHDRAW || 5000),
    WITHDRAW_FEE_RATE: Number(process.env.WITHDRAW_FEE_RATE || 0.05),
    DAILY_WITHDRAW_LIMIT: Number(process.env.DAILY_WITHDRAW_LIMIT || 2),

    CARD_PRICE: Number(process.env.CARD_PRICE || 10),
    HOUSE_COMMISSION: Number(process.env.HOUSE_COMMISSION || 0.20),
    SELECTION_SECONDS: Number(process.env.SELECTION_SECONDS || 30),
    CALL_INTERVAL_MS: Number(process.env.CALL_INTERVAL_MS || 2400),
    RESET_DELAY_MS: Number(process.env.RESET_DELAY_MS || 3000),

    ENABLE_DEMO_BOTS: process.env.ENABLE_DEMO_BOTS !== 'false',
    BOT_MAX_CARDS_PER_ROUND: Number(process.env.BOT_MAX_CARDS_PER_ROUND || 250),
    BOT_BATCH_MIN: Number(process.env.BOT_BATCH_MIN || 7),
    BOT_BATCH_MAX: Number(process.env.BOT_BATCH_MAX || 10),
    BOT_CARD_MAX_INDEX: Number(process.env.BOT_CARD_MAX_INDEX || 999),

    TEST_LUCKY_MODE: process.env.TEST_LUCKY_MODE === 'true',
    LUCKY_WIN_CHANCE: Number(process.env.LUCKY_WIN_CHANCE || 1),

    KENO_MIN_BET: 2,
    KENO_MAX_BET: 1000,
    KENO_MAX_PICKS: 10,
    KENO_MAX_PAYOUT: 30000,
    KENO_RTP_SCALE: Number(process.env.KENO_RTP_SCALE || 1.0),

    LOG_RETENTION_DAYS: Number(process.env.LOG_RETENTION_DAYS || 7),
    ROUND_RETENTION_DAYS: Number(process.env.ROUND_RETENTION_DAYS || 30),
    CACHE_TTL_MS: 60 * 1000
};

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '200kb' }));
app.use(express.static(__dirname));

// ================= 2. SECURITY HELPERS ================= //
function safeCompare(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function verifyTelegramInitData(initData) {
    if (!initData || !process.env.BOT_TOKEN) return null;
    try {
        const urlParams = new URLSearchParams(initData);
        const hash = urlParams.get('hash') || '';
        const authDate = parseInt(urlParams.get('auth_date') || '0', 10);
        urlParams.delete('hash');
        const nowSec = Math.floor(Date.now() / 1000);
        if (!authDate || Math.abs(nowSec - authDate) > 86400 * 7) return null;

        const params = Array.from(urlParams.entries()).map(([k, v]) => `${k}=${v}`).sort().join('\n');
        const secretKey = crypto.createHmac('sha256', 'WebAppData').update(process.env.BOT_TOKEN).digest();
        const calculatedHash = crypto.createHmac('sha256', secretKey).update(params).digest('hex');
        if (!safeCompare(calculatedHash, hash)) return null;

        const userData = JSON.parse(urlParams.get('user') || '{}');
        return userData.id ? Number(userData.id) : null;
    } catch {
        return null;
    }
}

function resolveTelegramUser(req, res, next) {
    const initData = req.headers['x-telegram-init-data'];
    if (initData) {
        const verifiedId = verifyTelegramInitData(initData);
        if (!verifiedId) return res.status(401).json({ error: 'Invalid Telegram signature' });
        req.verifiedTelegramId = verifiedId;
        return next();
    }
    if (CONFIG.REQUIRE_TG_AUTH) return res.status(401).json({ error: 'Telegram authentication required' });
    next();
}

function checkAdminAuth(req, res, next) {
    const key = String(req.headers['x-admin-key'] || req.query.admin_key || '');
    if (!key || !safeCompare(key, CONFIG.ADMIN_SECRET)) {
        return res.status(403).json({ error: 'ያልተፈቀደ መዳረሻ! የተሳሳተ የአድሚን ቁልፍ።' });
    }
    next();
}

function maskPlayerName(name, telegramId) {
    const clean = String(name || '').trim();
    if (clean.length >= 2) return `${clean[0]}***${clean[clean.length - 1]}`;
    return `P***${String(telegramId || '00').slice(-2)}`;
}

// ================= 3. DATABASE POOL & COMPACT SCHEMA ================= //
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL?.includes('localhost') ? false : { rejectUnauthorized: false },
    max: 15,
    idleTimeoutMillis: 20000,
    connectionTimeoutMillis: 10000
});
pool.on('error', (err) => console.error('Postgres Pool Error:', err.message));

(async () => {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS users (
                id SERIAL PRIMARY KEY,
                telegram_id BIGINT UNIQUE NOT NULL,
                first_name VARCHAR(100),
                username VARCHAR(100),
                real_balance NUMERIC(12, 2) DEFAULT 0.00 CHECK (real_balance >= 0),
                bonus_balance NUMERIC(12, 2) DEFAULT 0.00 CHECK (bonus_balance >= 0),
                balance NUMERIC(12, 2) DEFAULT 0.00,
                total_deposited NUMERIC(12, 2) DEFAULT 0.00 CHECK (total_deposited >= 0),
                total_withdrawn NUMERIC(12, 2) DEFAULT 0.00,
                total_won NUMERIC(12, 2) DEFAULT 0.00,
                cards_bought_this_week INT DEFAULT 0,
                referred_by BIGINT,
                referral_rewarded BOOLEAN DEFAULT FALSE,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS transactions (
                id SERIAL PRIMARY KEY,
                user_id INT REFERENCES users(id) ON DELETE CASCADE,
                type VARCHAR(20) NOT NULL,
                payment_method VARCHAR(20) NOT NULL,
                amount NUMERIC(12, 2) NOT NULL,
                gross_amount NUMERIC(12, 2) DEFAULT NULL,
                fee_amount NUMERIC(12, 2) DEFAULT 0.00,
                sms_text TEXT,
                sms_hash VARCHAR(64),
                trx_ref VARCHAR(64),
                order_id VARCHAR(64),
                external_ref VARCHAR(128),
                account_number VARCHAR(100),
                account_name VARCHAR(100),
                status VARCHAR(20) DEFAULT 'PENDING',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS bingo_rounds (
                id SERIAL PRIMARY KEY,
                round_number BIGINT NOT NULL,
                card_price NUMERIC(10, 2) DEFAULT 10.00,
                total_cards INT DEFAULT 0,
                pool_prize NUMERIC(12, 2) DEFAULT 0.00,
                owner_rake NUMERIC(12, 2) DEFAULT 0.00,
                winner_id INT REFERENCES users(id) ON DELETE SET NULL,
                winning_card_number INT,
                status VARCHAR(20) DEFAULT 'COMPLETED',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS keno_bets (
                id SERIAL PRIMARY KEY,
                user_id INT REFERENCES users(id) ON DELETE CASCADE,
                round_id BIGINT NOT NULL,
                picks SMALLINT[] NOT NULL,
                amount NUMERIC(10, 2) NOT NULL,
                hits SMALLINT DEFAULT 0,
                payout NUMERIC(12, 2) DEFAULT 0.00,
                status VARCHAR(12) DEFAULT 'SETTLED',
                idempotency_key VARCHAR(128),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS promo_codes (
                id SERIAL PRIMARY KEY,
                code VARCHAR(50) UNIQUE NOT NULL,
                reward_amount NUMERIC(10, 2) NOT NULL CHECK (reward_amount > 0),
                max_uses INT NOT NULL DEFAULT 10,
                times_used INT NOT NULL DEFAULT 0,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS promo_claims (
                id SERIAL PRIMARY KEY,
                user_id INT REFERENCES users(id) ON DELETE CASCADE,
                promo_id INT REFERENCES promo_codes(id) ON DELETE CASCADE,
                claimed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(user_id, promo_id)
            );

            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS gross_amount NUMERIC(12, 2) DEFAULT NULL;
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS fee_amount NUMERIC(12, 2) DEFAULT 0.00;
            ALTER TABLE transactions ADD COLUMN IF NOT EXISTS external_ref VARCHAR(128);

            CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_trx_ref ON transactions (trx_ref) WHERE trx_ref IS NOT NULL;
            CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_order_id ON transactions (order_id) WHERE order_id IS NOT NULL;
            CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_sms_hash ON transactions (sms_hash) WHERE sms_hash IS NOT NULL;
            CREATE UNIQUE INDEX IF NOT EXISTS idx_tx_external_ref ON transactions (external_ref) WHERE external_ref IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_tx_user_created ON transactions (user_id, created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_tx_type_status_created ON transactions (type, status, created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_users_weekly ON users (cards_bought_this_week DESC) WHERE cards_bought_this_week > 0;
            CREATE INDEX IF NOT EXISTS idx_users_total_won ON users (total_won DESC) WHERE total_won > 0;
            CREATE INDEX IF NOT EXISTS idx_rounds_created ON bingo_rounds (created_at DESC);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_keno_idemp ON keno_bets (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_keno_user_round ON keno_bets (user_id, round_id DESC);
            CREATE INDEX IF NOT EXISTS idx_keno_created ON keno_bets (created_at DESC);
        `);
        console.log('✅ Dash Bingo & Fast Keno Schema ready.');
    } catch (e) {
        console.error('Schema/Migration notice:', e.message);
    }
})();

// ================= 4. STATIC ROUTES & KENO HELPER SCRIPTS ================= //
function sendStaticOrOk(fileName, res) {
    const fullPath = path.join(__dirname, fileName);
    if (fs.existsSync(fullPath)) return res.sendFile(fullPath);
    return res.json({ status: 'ok', service: 'Dash Bingo & Fast Keno Server' });
}

app.get('/', (req, res) => sendStaticOrOk('index.html', res));
app.get('/index.html', (req, res) => sendStaticOrOk('index.html', res));
app.get('/admin', (req, res) => sendStaticOrOk('admin.html', res));
app.get('/admin.html', (req, res) => sendStaticOrOk('admin.html', res));
app.get(['/Keno-fast', '/keno-fast', '/Fastkeno.html'], (req, res) => sendStaticOrOk('Fastkeno.html', res));
app.get('/health', (req, res) => res.json({ status: 'ok', uptime: process.uptime() }));

app.get('/game-bridge.js', (req, res) => {
    const fullPath = path.join(__dirname, 'game-bridge.js');
    if (fs.existsSync(fullPath)) return res.sendFile(fullPath);
    res.type('application/javascript').send(`
window.DashKenoBridge = window.DashKenoBridge || { version: '2.0' };
window.addEventListener('message', function(ev) {
  if (ev.data && ev.data.type === 'INIT' && ev.data.initData && window.Telegram && window.Telegram.WebApp) {
    try { window.Telegram.WebApp.initData = ev.data.initData; } catch(e) {}
  }
});
`);
});

app.get('/demo-players.js', (req, res) => {
    const fullPath = path.join(__dirname, 'demo-players.js');
    if (fs.existsSync(fullPath)) return res.sendFile(fullPath);
    res.type('application/javascript').send(`
window.HuluDemoPlayers = {
  generateKenoDemoTickets: function(opts) {
    var count = (opts && opts.count) || 120;
    var seedBase = String((opts && opts.roundId) || 'fk');
    var h = 2166136261;
    for (var i = 0; i < seedBase.length; i++) { h ^= seedBase.charCodeAt(i); h = Math.imul(h, 16777619); }
    var rand = function() { h += 0x6D2B79F5; var t = Math.imul(h ^ (h >>> 15), 1 | h); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    var prefixes = ['A','B','D','E','F','H','K','M','N','R','S','T','Y','Z','b','d','h','k','m','s'];
    var suffixes = ['a','e','i','k','l','m','n','o','r','s','t','u','w','y'];
    var stakes = [2, 5, 10, 15, 20, 25, 40, 50, 75, 100, 150, 200, 300, 500];
    var out = [];
    for (var idx = 0; idx < count; idx++) {
      var pCount = 2 + Math.floor(rand() * 7);
      var picked = [];
      while (picked.length < pCount) {
        var n = 1 + Math.floor(rand() * 80);
        if (picked.indexOf(n) === -1) picked.push(n);
      }
      picked.sort(function(a, b) { return a - b; });
      var u = prefixes[Math.floor(rand() * prefixes.length)] + '***' + suffixes[Math.floor(rand() * suffixes.length)];
      var amt = stakes[Math.floor(rand() * stakes.length)];
      out.push({ id: 'dm_' + idx + '_' + Math.floor(rand() * 9999), user: u, picks: picked, amount: amt, status: 'Waiting' });
    }
    return out;
  },
  generateDemoLeaderboard: function(opts) {
    var count = (opts && opts.count) || 10;
    return [
      { user: 'B***k', game: 'Keno', win: 28500 }, { user: 'H***a', game: 'Keno', win: 22400 },
      { user: 'N***m', game: 'Keno', win: 17600 }, { user: 'M***s', game: 'Keno', win: 14200 },
      { user: 'S***l', game: 'Keno', win: 9800 },  { user: 'R***l', game: 'Keno', win: 7500 },
      { user: 'Y***n', game: 'Keno', win: 5400 },  { user: 'T***t', game: 'Keno', win: 4100 },
      { user: 'E***s', game: 'Keno', win: 2900 },  { user: 'D***l', game: 'Keno', win: 1950 }
    ].slice(0, count);
  }
};
`);
});

// ================= 5. TELEGRAM BOT & PAYMENT PARSER ================= //
const bot = new Telegraf(process.env.BOT_TOKEN);

async function sendTelegramNotification(telegramId, message) {
    try {
        if (!telegramId) return;
        await bot.telegram.sendMessage(telegramId, message, { parse_mode: 'HTML' });
    } catch (err) {
        console.warn(`Telegram notification notice (${telegramId}):`, err.message);
    }
}

bot.start(async (ctx) => {
    const { id, first_name, username } = ctx.from;
    const startPayload = ctx.startPayload || '';
    let referrerId = null;
    if (startPayload.startsWith('ref_')) {
        const parsed = parseInt(startPayload.replace('ref_', ''), 10);
        if (!isNaN(parsed) && parsed !== id) referrerId = parsed;
    }
    try {
        await pool.query(
            `INSERT INTO users (telegram_id, first_name, username, referred_by) 
             VALUES ($1, $2, $3, $4) 
             ON CONFLICT (telegram_id) DO UPDATE 
             SET first_name = EXCLUDED.first_name, username = EXCLUDED.username`,
            [id, first_name || 'ተጫዋች', username || '', referrerId]
        );
        ctx.reply(
            `እንኳን ወደ <b>Dash Bingo ⚡ & Fast Keno 🎱</b> በደህና መጡ!\n\nበቴሌብር እና በንግድ ባንክ (CBE) ተቀማጭ በማድረግ አሁኑኑ መጫወት ይጀምሩ፦`,
            {
                parse_mode: 'HTML',
                ...Markup.inlineKeyboard([[Markup.button.webApp('🎮 Play Dash Bingo & Keno', CONFIG.WEBAPP_URL)]])
            }
        );
    } catch (err) {
        console.error('Bot start error:', err);
    }
});

function parsePaymentInput(input, method = 'TELEBIRR') {
    const text = String(input || '').trim();
    let ref = null;
    let amount = null;

    if (String(method).toUpperCase() === 'CBE') {
        const ftMatch = text.match(/\b(FT[A-Z0-9]{8,15})\b/i);
        if (ftMatch) {
            ref = ftMatch[1].toUpperCase();
        } else {
            const v2Match = text.match(/(?:cbe\.com\.et\/)?\b(v2-[A-Za-z0-9_-]{6,})/i);
            if (v2Match) {
                ref = 'v2-' + v2Match[1].replace(/^v2-/i, '');
            } else {
                const legacyMatch = text.match(/(?:Txn\s*ID|Txn\s*Ref|Ref|ቁጥር|ትዕዛዝ)\s*[:፡-]?\s*([A-Z0-9]{8,16})/i);
                if (legacyMatch) ref = legacyMatch[1].toUpperCase();
                else if (/^[A-Z0-9]{8,18}$/i.test(text)) ref = text.toUpperCase();
            }
        }
    } else {
        const rcMatch = text.match(/receipt\/([A-Z0-9]{8,14})\b/i);
        const tbMatch = text.match(/\b(D[A-Z][A-Z0-9]{8,12})\b/i);
        if (rcMatch) ref = rcMatch[1].toUpperCase();
        else if (tbMatch) ref = tbMatch[1].toUpperCase();
        else {
            const genericMatch = text.match(/transaction\s*(?:number|id|ref|no)?\s*(?:is|:)?\s*([A-Z0-9]{8,14})/i);
            if (genericMatch) ref = genericMatch[1].toUpperCase();
            else if (/^[A-Z0-9]{8,14}$/i.test(text)) ref = text.toUpperCase();
        }
    }

    const stripped = text.replace(/(?:ቀሪ\s*ሂሳብ|current\s*balance|balance)[^0-9]{0,15}[0-9,]+(?:\.[0-9]{1,2})?\s*(?:ብር|ETB|Birr)?/ig, ' ');
    const amtMatch = stripped.match(/(?:ETB|Birr|ብር)\s*([0-9,]+(?:\.[0-9]{1,2})?)/i)
        || stripped.match(/\b([0-9,]+(?:\.[0-9]{1,2})?)\s*(?:ETB|Birr|ብር)/i);
    if (amtMatch) amount = parseFloat(amtMatch[1].replace(/,/g, ''));

    return { ref, amount };
}

let agentStatus = {
    telebirr: { name: 'Aymen (Telebirr)', handle: '@Dashagent1', account: '0996910607', isOnline: true },
    cbe: { name: 'Aymen (CBE Bank)', handle: '@Dashagent1', account: '1000562339427', isOnline: true }
};

app.get('/api/agents/status', (req, res) => res.json(agentStatus));
app.post('/api/admin/agents/toggle', checkAdminAuth, (req, res) => {
    const { isOnline } = req.body;
    agentStatus.telebirr.isOnline = Boolean(isOnline);
    if (agentStatus.cbe) agentStatus.cbe.isOnline = Boolean(isOnline);
    res.json({ success: true, agentStatus });
});

// ========== END OF PART 1 (Say "ቀጥል" for Part 2) ==========

// ================= 6. LEADERBOARD CACHE HELPER ================= //
const memCache = {
    weeklyTop: { data: null, exp: 0 },
    leaderboard: { data: null, exp: 0 }
};

function invalidateLeaderboardCache() {
    memCache.weeklyTop.exp = 0;
    memCache.leaderboard.exp = 0;
}

// ================= 7. BINGO ENGINE (NEW BOTS, MAX 250, ZERO IDLE DB WRITES) ================= //
const BOT_NAMES = [
    'ብሩክ_አበበ ⚡', 'ሃና_ተስፋዬ 💎', 'ናሆም_ጌታቸው 🦁', 'መቅደስ_ታደሰ ✨',
    'ሳሙኤል_ደሳለኝ 🔥', 'ቤተልሔም_ግርማ 🌸', 'ኪሩቤል_ሞላ 🎯', 'ራሄል_አየለ 👑',
    'ዮናታን_በቀለ 🚀', 'ትዕግስት_ሀይሉ 💚', 'ኤርሚያስ_ሽፈራው 🦅', 'ሰላማዊት_ከበደ 🌟',
    'ባምላክ_ወርቁ ☕', 'ፍሬህይወት_አለሙ 🎈', 'ሚኪያስ_ታምራት 🎧', 'ጽዮን_መኮንን 🌹',
    'ዳንኤል_ዘውዱ 🛡️', 'ሄለን_አስፋው 💫', 'ያሬድ_ካሳሁን 🇪🇹', 'ሊዲያ_ብርሃኑ 🍀',
    'አማኑኤል_ፋንታ ⚡', 'ሳራ_መስፍን 🏆', 'ተመስገን_አብርሃም 🎲', 'ማህሌት_ንጉሴ ✨',
    'ዘካርያስ_ታዬ 🔥', 'ሩት_ገብሬ 💎'
];

let gameState = {
    roundNumber: 1001,
    status: 'SELECTION',
    countdown: CONFIG.SELECTION_SECONDS,
    selectedCards: {},
    calledNumbers: [],
    currentNumber: null,
    totalPrize: 0,
    ownerProfit: 0
};

function generateBingoCard() {
    const getCols = (min, max) => {
        const nums = [];
        while (nums.length < 5) {
            const r = Math.floor(Math.random() * (max - min + 1)) + min;
            if (!nums.includes(r)) nums.push(r);
        }
        return nums;
    };
    const b = getCols(1, 15);
    const i = getCols(16, 30);
    const n = getCols(31, 45);
    const g = getCols(46, 60);
    const o = getCols(61, 75);
    n[2] = 0;
    return [b, i, n, g, o];
}

function checkWinner(card, called) {
    const isMarked = (val) => val === 0 || called.includes(val);
    for (let c = 0; c < 5; c++) if (card[c].every(isMarked)) return true;
    for (let r = 0; r < 5; r++) {
        let rowWin = true;
        for (let c = 0; c < 5; c++) if (!isMarked(card[c][r])) { rowWin = false; break; }
        if (rowWin) return true;
    }
    let diag1 = true, diag2 = true;
    for (let idx = 0; idx < 5; idx++) {
        if (!isMarked(card[idx][idx])) diag1 = false;
        if (!isMarked(card[idx][4 - idx])) diag2 = false;
    }
    return diag1 || diag2;
}

function simulateBotPurchases() {
    if (gameState.status !== 'SELECTION' || !CONFIG.ENABLE_DEMO_BOTS) return;
    const currentBotCount = Object.values(gameState.selectedCards).filter(c => c.isBot).length;
    if (currentBotCount >= CONFIG.BOT_MAX_CARDS_PER_ROUND) return;

    const minB = Math.max(1, CONFIG.BOT_BATCH_MIN);
    const maxB = Math.max(minB, CONFIG.BOT_BATCH_MAX);
    const desired = Math.floor(Math.random() * (maxB - minB + 1)) + minB;
    const count = Math.min(desired, CONFIG.BOT_MAX_CARDS_PER_ROUND - currentBotCount);
    if (count <= 0) return;

    const takenNow = [];
    const maxIdx = Math.max(50, Math.min(999, CONFIG.BOT_CARD_MAX_INDEX));
    for (let i = 0; i < count; i++) {
        let randomCard, attempts = 0;
        do {
            randomCard = Math.floor(Math.random() * maxIdx) + 1;
            attempts++;
        } while (gameState.selectedCards[randomCard] && attempts < 120);
        if (gameState.selectedCards[randomCard]) continue;

        const botName = BOT_NAMES[Math.floor(Math.random() * BOT_NAMES.length)];
        gameState.selectedCards[randomCard] = { userId: null, userName: botName, numbers: generateBingoCard(), isBot: true };
        takenNow.push({ cardIndex: randomCard, userName: botName });
    }
    if (takenNow.length === 0) return;

    const cardCount = Object.keys(gameState.selectedCards).length;
    const totalPot = cardCount * CONFIG.CARD_PRICE;
    gameState.totalPrize = totalPot * (1 - CONFIG.HOUSE_COMMISSION);
    gameState.ownerProfit = totalPot * CONFIG.HOUSE_COMMISSION;

    for (const item of takenNow) {
        io.emit('card_taken', { cardIndex: item.cardIndex, userName: item.userName, totalCards: cardCount, poolPrize: gameState.totalPrize });
    }
}

function resetGame() {
    gameState.roundNumber++;
    gameState.status = 'SELECTION';
    gameState.countdown = CONFIG.SELECTION_SECONDS;
    gameState.selectedCards = {};
    gameState.calledNumbers = [];
    gameState.currentNumber = null;
    gameState.totalPrize = 0;
    gameState.ownerProfit = 0;
    io.emit('game_reset', gameState);
}

async function runBingoLoop() {
    try {
        if (gameState.status === 'SELECTION') {
            gameState.countdown--;
            io.emit('game_tick', { status: 'SELECTION', countdown: gameState.countdown });
            if (gameState.countdown > 1) simulateBotPurchases();

            if (gameState.countdown <= 0) {
                const cardCount = Object.keys(gameState.selectedCards).length;
                if (cardCount >= 1) {
                    gameState.status = 'PLAYING';
                    gameState.calledNumbers = [];
                    const totalPot = cardCount * CONFIG.CARD_PRICE;
                    gameState.ownerProfit = totalPot * CONFIG.HOUSE_COMMISSION;
                    gameState.totalPrize = totalPot - gameState.ownerProfit;
                    io.emit('round_started', { roundNumber: gameState.roundNumber, totalPrize: gameState.totalPrize, totalCards: cardCount });
                } else {
                    gameState.countdown = CONFIG.SELECTION_SECONDS;
                }
            }
        } else if (gameState.status === 'PLAYING') {
            if (gameState.calledNumbers.length >= 75) {
                resetGame();
            } else {
                let nextNum, picked = false;
                if (CONFIG.TEST_LUCKY_MODE && Math.random() * 100 < CONFIG.LUCKY_WIN_CHANCE) {
                    const realCards = Object.values(gameState.selectedCards).filter(c => !c.isBot);
                    if (realCards.length > 0) {
                        const target = realCards[Math.floor(Math.random() * realCards.length)];
                        const flat = target.numbers.flat().filter(n => n !== 0 && !gameState.calledNumbers.includes(n));
                        if (flat.length > 0) { nextNum = flat[Math.floor(Math.random() * flat.length)]; picked = true; }
                    }
                }
                if (!picked) {
                    do { nextNum = Math.floor(Math.random() * 75) + 1; } while (gameState.calledNumbers.includes(nextNum));
                }

                gameState.calledNumbers.push(nextNum);
                gameState.currentNumber = nextNum;

                const winners = [];
                for (const [cardIndex, cardData] of Object.entries(gameState.selectedCards)) {
                    if (checkWinner(cardData.numbers, gameState.calledNumbers)) winners.push({ cardIndex: parseInt(cardIndex, 10), ...cardData });
                }

                if (winners.length > 0) {
                    gameState.status = 'GAME_OVER';
                    const totalSplitPrize = Math.round((gameState.totalPrize / winners.length) * 100) / 100;
                    const hasRealPlayer = Object.values(gameState.selectedCards).some(c => !c.isBot);

                    if (hasRealPlayer) {
                        const client = await pool.connect();
                        try {
                            await client.query('BEGIN');
                            let realWinnerId = null;
                            for (const win of winners) {
                                if (win.userId && !win.isBot) {
                                    realWinnerId = win.userId;
                                    await client.query(`UPDATE users SET real_balance = real_balance + $1, balance = real_balance + $1, total_won = total_won + $1 WHERE id = $2`, [totalSplitPrize, win.userId]);
                                    await client.query(`INSERT INTO transactions (user_id, type, payment_method, amount, sms_text, status) VALUES ($1, 'BINGO_WIN', 'INTERNAL', $2, $3, 'APPROVED')`, [win.userId, totalSplitPrize, `R#${gameState.roundNumber} C#${win.cardIndex}`]);
                                    const uRes = await client.query('SELECT telegram_id FROM users WHERE id = $1', [win.userId]);
                                    if (uRes.rows.length > 0) {
                                        sendTelegramNotification(uRes.rows[0].telegram_id, `🎉 <b>BINGO WINNER! እንኳን ደስ አለዎት!</b>\n\nበካርድ #${win.cardIndex} <b>${totalSplitPrize.toFixed(2)} ETB</b> አሸንፈዋል! ወደ Real Walletዎ ገቢ ሆኗል።`);
                                    }
                                }
                            }
                            await client.query(
                                `INSERT INTO bingo_rounds (round_number, card_price, total_cards, pool_prize, owner_rake, winner_id, winning_card_number) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
                                [gameState.roundNumber, CONFIG.CARD_PRICE, Object.keys(gameState.selectedCards).length, gameState.totalPrize, gameState.ownerProfit, realWinnerId, winners[0].cardIndex]
                            );
                            await client.query('COMMIT');
                            invalidateLeaderboardCache();
                        } catch (err) {
                            await client.query('ROLLBACK');
                            console.error('Bingo payout error:', err);
                        } finally {
                            client.release();
                        }
                    }

                    const winnerSummary = winners.map(w => `${w.userName} (#${w.cardIndex})`).join(', ');
                    bot.telegram.sendMessage(
                        CONFIG.CHANNEL_ID,
                        `⚡ <b>ዙር #${gameState.roundNumber} ተጠናቋል!</b>\n\n🏆 <b>አሸናፊ፡</b> ${winnerSummary}\n💰 <b>ሽልማት፡</b> ${totalSplitPrize.toFixed(2)} ETB\n\n👉 አሁኑኑ ገብተው ይጫወቱ፡ <a href="https://t.me/dashbingobot/eth">Dash Bingo ይጫወቱ</a>`,
                        { parse_mode: 'HTML', disable_web_page_preview: true }
                    ).catch(() => {});

                    io.emit('round_won', { winners: winners.map(w => ({ userName: w.userName, cardIndex: w.cardIndex })), prize: totalSplitPrize, calledNumbers: gameState.calledNumbers });
                    setTimeout(resetGame, CONFIG.RESET_DELAY_MS);
                } else {
                    io.emit('number_called', { number: nextNum, called: gameState.calledNumbers });
                }
            }
        }
    } catch (err) {
        console.error('Bingo loop error:', err.message);
    } finally {
        setTimeout(runBingoLoop, CONFIG.CALL_INTERVAL_MS);
    }
}
setTimeout(runBingoLoop, CONFIG.CALL_INTERVAL_MS);

// ================= 8. 🎱 FAST KENO ENGINE (EXACT SYNC WITH Fastkeno.html) ================= //
const KENO_BET_WINDOW = 60;
const KENO_TOTAL_CYCLE = 80;
const KENO_ROUND_BASE = 893718000;
const KENO_BASE_PAYTABLE = {
    1: { 1: 3.5 }, 2: { 1: 1, 2: 10 }, 3: { 2: 2, 3: 50 }, 4: { 2: 1.5, 3: 10, 4: 80 },
    5: { 2: 1, 3: 3, 4: 30, 5: 150 }, 6: { 3: 2, 4: 15, 5: 60, 6: 500 },
    7: { 0: 1, 3: 2, 4: 4, 5: 20, 6: 80, 7: 1000 }, 8: { 0: 1, 4: 5, 5: 15, 6: 50, 7: 200, 8: 2000 },
    9: { 0: 2, 4: 2, 5: 10, 6: 25, 7: 125, 8: 1000, 9: 5000 },
    10: { 0: 2, 5: 5, 6: 30, 7: 100, 8: 300, 9: 2000, 10: 10000 }
};

function getKenoTable(pickCount) {
    const base = KENO_BASE_PAYTABLE[pickCount] || {};
    if (CONFIG.KENO_RTP_SCALE === 1) return { ...base };
    const out = {};
    for (const [k, v] of Object.entries(base)) out[k] = Math.round(v * CONFIG.KENO_RTP_SCALE * 100) / 100;
    return out;
}

function getKenoCycleState(nowMs = Date.now()) {
    const nowSec = Math.floor(nowMs / 1000);
    const roundId = KENO_ROUND_BASE + (Math.floor(nowSec / KENO_TOTAL_CYCLE) % 100000);
    const cycleSec = nowSec % KENO_TOTAL_CYCLE;
    const isDrawing = cycleSec >= KENO_BET_WINDOW;
    const remainingSec = isDrawing ? (KENO_TOTAL_CYCLE - cycleSec) : (KENO_BET_WINDOW - cycleSec);
    return { serverTime: nowMs, roundId, cycleSec, isDrawing, phase: isDrawing ? 'DRAW' : 'BET', remainingSec, elapsedDrawSec: isDrawing ? (cycleSec - KENO_BET_WINDOW) : 0 };
}

function kenoDrawForRound(roundId) {
    const poolNums = Array.from({ length: 80 }, (_, i) => i + 1);
    let counter = 0, offset = 0;
    let digest = crypto.createHmac('sha256', String(CONFIG.KENO_SECRET)).update(`KenoFast:${roundId}:0`).digest();
    for (let i = poolNums.length - 1; i > 0; i--) {
        if (offset + 4 > digest.length) {
            counter++;
            digest = crypto.createHmac('sha256', String(CONFIG.KENO_SECRET)).update(`KenoFast:${roundId}:${counter}`).digest();
            offset = 0;
        }
        const rand = digest.readUInt32BE(offset);
        offset += 4;
        const j = rand % (i + 1);
        [poolNums[i], poolNums[j]] = [poolNums[j], poolNums[i]];
    }
    return poolNums.slice(0, 20);
}

function extractKenoTelegramId(req) {
    const initData = req.headers['x-telegram-init-data'];
    if (initData) {
        const verified = verifyTelegramInitData(initData);
        if (!verified) return { error: 'Invalid Telegram session', status: 401 };
        return { telegramId: verified };
    }
    if (CONFIG.REQUIRE_TG_AUTH) return { error: 'Telegram authentication required', status: 401 };
    const fallback = req.headers['x-telegram-id'] || req.query.telegramId || req.body?.telegramId;
    return (fallback && !isNaN(Number(fallback))) ? { telegramId: Number(fallback) } : { telegramId: null };
}

app.get(['/api/keno/paytable', '/Keno-fast/paytable'], (_req, res) => {
    const t = {};
    for (let k = 1; k <= 10; k++) t[k] = getKenoTable(k);
    res.json({ success: true, game: 'KenoFast', paytable: t });
});

app.get(['/api/keno/round/current', '/Keno-fast/round/current'], (_req, res) => {
    const st = getKenoCycleState(Date.now());
    const payload = { success: true, serverTime: st.serverTime, roundId: st.roundId, phase: st.phase, remainingSec: st.remainingSec, cycleSec: st.cycleSec, elapsedDrawSec: st.elapsedDrawSec };
    if (st.isDrawing) payload.drawnNumbers = kenoDrawForRound(st.roundId);
    res.json(payload);
});

const kenoResultsCache = { roundId: 0, limit: 0, exp: 0, data: null };
app.get(['/api/keno/results', '/Keno-fast/results'], (req, res) => {
    const lim = Math.min(50, Math.max(1, parseInt(req.query.limit || '40', 10) || 40));
    const cur = getKenoCycleState(Date.now());
    const now = Date.now();
    if (kenoResultsCache.data && kenoResultsCache.roundId === cur.roundId && kenoResultsCache.limit === lim && now < kenoResultsCache.exp) {
        return res.json({ success: true, results: kenoResultsCache.data });
    }
    const results = [];
    for (let i = 1; i <= lim; i++) {
        const pastRid = cur.roundId - i;
        const drawnNumbers = kenoDrawForRound(pastRid);
        const ts = cur.serverTime - (i * KENO_TOTAL_CYCLE * 1000);
        results.push({ id: pastRid, round: pastRid, numbers: drawnNumbers, drawnNumbers, createdAt: new Date(ts).toISOString(), time: ts });
    }
    kenoResultsCache.roundId = cur.roundId; kenoResultsCache.limit = lim; kenoResultsCache.data = results; kenoResultsCache.exp = now + 4000;
    res.json({ success: true, results });
});

app.get('/api/user/init', async (req, res) => {
    const authRes = extractKenoTelegramId(req);
    if (authRes.error) return res.status(authRes.status).json({ success: false, message: authRes.error });
    if (!authRes.telegramId) return res.json({ success: true, balance: 0, myTickets: [] });
    try {
        const cur = getKenoCycleState(Date.now());
        const userRes = await pool.query(`INSERT INTO users (telegram_id, first_name) VALUES ($1, 'ተጫዋች') ON CONFLICT (telegram_id) DO UPDATE SET telegram_id = EXCLUDED.telegram_id RETURNING id, real_balance`, [authRes.telegramId]);
        const user = userRes.rows[0];
        const ticketRes = await pool.query('SELECT id, picks, amount, payout FROM keno_bets WHERE user_id = $1 AND round_id = $2 ORDER BY id ASC', [user.id, cur.roundId]);
        const myTickets = ticketRes.rows.map(r => ({
            id: `keno_${r.id}`, picks: Array.isArray(r.picks) ? r.picks.map(Number) : [], amount: Number(r.amount),
            status: cur.cycleSec < 79 ? 'PENDING' : (Number(r.payout) > 0 ? 'WON' : 'LOST'), payout: Number(r.payout || 0)
        }));
        res.json({ success: true, balance: parseFloat(user.real_balance || 0), myTickets });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.post(['/api/bet/play', '/Keno-fast/play'], async (req, res) => {
    const authRes = extractKenoTelegramId(req);
    if (authRes.error) return res.status(authRes.status).json({ success: false, message: authRes.error });
    if (!authRes.telegramId) return res.status(401).json({ success: false, message: 'Open from Telegram to play' });

    const { betAmount, clientData = {}, idempotencyKey } = req.body || {};
    const stake = Math.round((parseFloat(betAmount) || 0) * 100) / 100;
    if (!Number.isFinite(stake) || stake < CONFIG.KENO_MIN_BET || stake > CONFIG.KENO_MAX_BET) {
        return res.status(400).json({ success: false, message: `Bet must be between ${CONFIG.KENO_MIN_BET} and ${CONFIG.KENO_MAX_BET} ETB` });
    }
    const rawPicks = Array.isArray(clientData.picks) ? clientData.picks : [];
    const picks = [...new Set(rawPicks.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 80))];
    if (picks.length < 1 || picks.length > CONFIG.KENO_MAX_PICKS) {
        return res.status(400).json({ success: false, message: 'Choose between 1 and 10 numbers' });
    }

    const cur = getKenoCycleState(Date.now());
    if (cur.isDrawing) return res.status(400).json({ success: false, message: 'Betting closed for this round. Please wait.' });

    const roundId = cur.roundId;
    const drawnNumbers = kenoDrawForRound(roundId);
    const hits = picks.filter(n => drawnNumbers.includes(n)).length;
    const mult = Number(getKenoTable(picks.length)[hits] || 0);
    const payout = Math.min(CONFIG.KENO_MAX_PAYOUT, Math.round(stake * mult * 100) / 100);
    const cleanIdemp = idempotencyKey ? String(idempotencyKey).slice(0, 128) : null;

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const userRes = await client.query('SELECT id, real_balance FROM users WHERE telegram_id = $1 FOR UPDATE', [authRes.telegramId]);
        if (userRes.rows.length === 0) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'User not found' }); }
        const user = userRes.rows[0];
        const currentBal = parseFloat(user.real_balance || 0);

        if (cleanIdemp) {
            const dup = await client.query('SELECT id, payout FROM keno_bets WHERE user_id = $1 AND idempotency_key = $2', [user.id, cleanIdemp]);
            if (dup.rows.length > 0) {
                await client.query('COMMIT');
                return res.json({ success: true, duplicate: true, ticketId: `keno_${dup.rows[0].id}`, betId: `keno_${dup.rows[0].id}`, payout: Number(dup.rows[0].payout || 0), newBalance: parseFloat(currentBal.toFixed(2)), visualOutcome: { drawnNumbers } });
            }
        }
        if (currentBal < stake) { await client.query('ROLLBACK'); return res.status(400).json({ success: false, message: 'በቂ Real Balance የለዎትም!' }); }

        const newBalance = Math.round((currentBal - stake + payout) * 100) / 100;
        await client.query('UPDATE users SET real_balance = $1, balance = $1, total_won = total_won + $2 WHERE id = $3', [newBalance, payout, user.id]);
        const ins = await client.query('INSERT INTO keno_bets (user_id, round_id, picks, amount, hits, payout, status, idempotency_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id', [user.id, roundId, picks, stake, hits, payout, payout > 0 ? 'WON' : 'LOST', cleanIdemp]);
        const kbId = ins.rows[0].id;
        await client.query(`INSERT INTO transactions (user_id, type, payment_method, amount, sms_text, external_ref, status) VALUES ($1,'KENO_BET','INTERNAL',$2,$3,$4,'APPROVED')`, [user.id, stake, `KR#${roundId} (${picks.length}p)`, `kb_${kbId}`]);
        if (payout > 0) {
            await client.query(`INSERT INTO transactions (user_id, type, payment_method, amount, sms_text, external_ref, status) VALUES ($1,'KENO_WIN','INTERNAL',$2,$3,$4,'APPROVED')`, [user.id, payout, `KW#${roundId} H:${hits}`, `kw_${kbId}`]);
        }
        await client.query('COMMIT');
        if (payout > 0) invalidateLeaderboardCache();
        res.json({ success: true, ticketId: `keno_${kbId}`, betId: `keno_${kbId}`, roundId, hits, multiplier: mult, payout, newBalance: parseFloat(newBalance.toFixed(2)), visualOutcome: { drawnNumbers } });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ success: false, message: err.message });
    } finally {
        client.release();
    }
});

app.get('/api/user/history', async (req, res) => {
    const authRes = extractKenoTelegramId(req);
    if (authRes.error) return res.status(authRes.status).json({ success: false, message: authRes.error });
    if (!authRes.telegramId) return res.json({ success: true, history: [] });

    const maxAgeHours = Math.min(72, Math.max(1, parseInt(req.query.maxAgeHours || '12', 10) || 12));
    try {
        const { rows } = await pool.query(
            `SELECT kb.id, kb.round_id, kb.picks, kb.amount, kb.hits, kb.payout, kb.status, kb.created_at
             FROM keno_bets kb JOIN users u ON u.id = kb.user_id
             WHERE u.telegram_id = $1 AND kb.created_at >= NOW() - ($2 || ' hours')::interval
             ORDER BY kb.created_at DESC LIMIT 60`,
            [authRes.telegramId, String(maxAgeHours)]
        );
        const cur = getKenoCycleState(Date.now());
        const history = rows
            .filter(r => !(Number(r.round_id) === cur.roundId && cur.cycleSec < 79))
            .map(r => ({
                betId: `keno_${r.id}`, roundId: Number(r.round_id), game: 'KenoFast',
                picks: Array.isArray(r.picks) ? r.picks.map(Number) : [],
                drawnNumbers: kenoDrawForRound(Number(r.round_id)),
                amount: Number(r.amount), hits: Number(r.hits || 0), win: Number(r.payout || 0),
                status: Number(r.payout || 0) > 0 ? 'WON' : 'LOST', time: new Date(r.created_at).getTime()
            }));
        res.json({ success: true, history });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/api/public/feed', async (req, res) => {
    try {
        const { rows } = await pool.query(
            `SELECT u.first_name, u.telegram_id, kb.payout
             FROM keno_bets kb JOIN users u ON u.id = kb.user_id
             WHERE kb.payout > 0 ORDER BY kb.payout DESC LIMIT 10`
        );
        res.json({ success: true, wins: rows.map(r => ({ user: maskPlayerName(r.first_name, r.telegram_id), game: 'Keno', win: Number(r.payout) })) });
    } catch (err) {
        res.json({ success: true, wins: [] });
    }
});

app.post('/api/internal/keno-balance', async (req, res) => {
    const { secret, telegramId } = req.body;
    if (!safeCompare(String(secret || ''), CONFIG.KENO_SHARED_SECRET)) return res.status(403).json({ success: false, message: 'Unauthorized' });
    try {
        const { rows } = await pool.query('SELECT real_balance FROM users WHERE telegram_id = $1', [telegramId]);
        if (!rows.length) return res.status(404).json({ success: false, message: 'User not found' });
        res.json({ success: true, balance: parseFloat(rows[0].real_balance || 0) });
    } catch (err) { res.status(500).json({ success: false, message: err.message }); }
});

app.post('/api/internal/keno-settle', async (req, res) => {
    const { secret, telegramId, betAmount, payout, roundId, picks, hits, action, externalRef } = req.body;
    if (!safeCompare(String(secret || ''), CONFIG.KENO_SHARED_SECRET)) return res.status(403).json({ success: false, message: 'Unauthorized' });
    const bet = Math.max(0, parseFloat(betAmount) || 0), win = Math.max(0, parseFloat(payout) || 0);
    const extRef = externalRef ? String(externalRef).slice(0, 128) : null;
    const opAction = action || (win > 0 && bet === 0 ? 'CREDIT_PAYOUT' : 'DEBIT_STAKE');
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const userRes = await client.query('SELECT id, real_balance FROM users WHERE telegram_id = $1 FOR UPDATE', [telegramId]);
        if (!userRes.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'User not found' }); }
        const user = userRes.rows[0], currentBal = parseFloat(user.real_balance || 0);
        if (extRef) {
            const dup = await client.query('SELECT id FROM transactions WHERE external_ref = $1', [extRef]);
            if (dup.rows.length) { await client.query('COMMIT'); return res.json({ success: true, duplicate: true, newBalance: parseFloat(currentBal.toFixed(2)), payout: win }); }
        }
        if (opAction === 'DEBIT_STAKE' && currentBal < bet) { await client.query('ROLLBACK'); return res.status(400).json({ success: false, message: 'በቂ Real Balance የለዎትም!' }); }
        const newBalance = Math.round((currentBal - bet + win) * 100) / 100;
        const winInc = opAction === 'CREDIT_PAYOUT' ? win : 0;
        await client.query('UPDATE users SET real_balance = $1, balance = $1, total_won = total_won + $2 WHERE id = $3', [newBalance, winInc, user.id]);
        const txType = opAction === 'CREDIT_PAYOUT' ? 'KENO_WIN' : opAction === 'REFUND_STAKE' ? 'KENO_REFUND' : 'KENO_BET';
        const txAmt = opAction === 'DEBIT_STAKE' ? bet : win;
        await client.query(`INSERT INTO transactions (user_id, type, payment_method, amount, sms_text, external_ref, status) VALUES ($1,$2,'INTERNAL',$3,$4,$5,'APPROVED')`, [user.id, txType, txAmt, `KR#${roundId || 'L'} H:${hits ?? '-'}`, extRef]);
        await client.query('COMMIT');
        if (winInc > 0) invalidateLeaderboardCache();
        res.json({ success: true, newBalance: parseFloat(newBalance.toFixed(2)), payout: win });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ success: false, message: err.message });
    } finally { client.release(); }
});

// ========== END OF PART 2 (Say "part 3" for the final part) ==========

// ================= 9. USER & PROFILE REST APIS ================= //
app.post('/api/user/sync', resolveTelegramUser, async (req, res) => {
    const telegramId = req.verifiedTelegramId || req.body.telegramId;
    const { firstName, username, ref } = req.body;
    if (!telegramId) return res.status(400).json({ error: 'telegramId is required' });

    let referrerId = null;
    if (ref) {
        const parsed = parseInt(String(ref).replace('ref_', ''), 10);
        if (!isNaN(parsed) && parsed !== parseInt(telegramId, 10)) referrerId = parsed;
    }

    try {
        const { rows } = await pool.query(
            `INSERT INTO users (telegram_id, first_name, username, referred_by) 
             VALUES ($1, $2, $3, $4) 
             ON CONFLICT (telegram_id) DO UPDATE 
             SET first_name = EXCLUDED.first_name, username = EXCLUDED.username 
             RETURNING id, telegram_id, first_name, username, real_balance, 
                       0.00 as bonus_balance, real_balance as balance, total_deposited, total_won`,
            [telegramId, String(firstName || 'ተጫዋች').slice(0, 100), String(username || '').slice(0, 100), referrerId]
        );
        res.json(rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/user/:telegramId', resolveTelegramUser, async (req, res) => {
    const targetId = req.verifiedTelegramId || req.params.telegramId;
    try {
        const { rows } = await pool.query(
            `SELECT id, telegram_id, first_name, username, real_balance,
                    real_balance AS balance, 0.00 AS bonus_balance,
                    total_deposited, total_withdrawn, total_won, cards_bought_this_week, created_at
             FROM users WHERE telegram_id = $1`,
            [targetId]
        );
        if (!rows.length) return res.status(404).json({ error: 'User not found' });
        res.json(rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/user/claim-welcome', (_req, res) => res.status(400).json({ error: 'ቦነስ ለጊዜው ተዘግቷል!' }));
app.post('/api/promocode/redeem', (_req, res) => res.status(400).json({ error: 'የፕሮሞ ኮድ አገልግሎት ለጊዜው ተዘግቷል!' }));

// ================= 10. ⚡ VERIFI V5 AUTOMATED DEPOSIT (TELEBIRR + CBE FT & V2) ================= //
async function handleAutomatedVerification(req, res, defaultMethod = 'TELEBIRR') {
    const telegramId = req.verifiedTelegramId || req.body.telegramId;
    const { rawInput, typedAmount, paymentMethod } = req.body;
    const selectedMethod = (paymentMethod || defaultMethod || 'TELEBIRR').toUpperCase();

    if (!['TELEBIRR', 'CBE'].includes(selectedMethod)) {
        return res.status(400).json({ error: 'የተሳሳተ የክፍያ መንገድ!' });
    }
    if (!telegramId || !rawInput) {
        return res.status(400).json({
            error: selectedMethod === 'CBE'
                ? 'እባክዎ የ CBE ንግድ ባንክ የግብይት ቁጥር (FT... ወይም v2-...) ወይም ሙሉ SMS ያስገቡ!'
                : 'እባክዎ የቴሌብር ግብይት ቁጥር (Ref) ወይም ሙሉ SMS ያስገቡ!'
        });
    }

    const parsed = parsePaymentInput(rawInput, selectedMethod);
    const ref = parsed.ref;
    const finalAmount = parsed.amount || parseFloat(typedAmount);

    if (!ref || ref.length < 7) {
        return res.status(400).json({
            error: selectedMethod === 'CBE'
                ? 'ትክክለኛ የ CBE ባንክ የግብይት ቁጥር (FT... ወይም v2-...) አልተገኘም!'
                : 'ትክክለኛ የቴሌብር ግብይት ቁጥር (Ref ለምሳሌ DJ... ወይም DK...) አልተገኘም!'
        });
    }
    if (!finalAmount || !Number.isFinite(finalAmount) || finalAmount < CONFIG.MINIMUM_DEPOSIT) {
        return res.status(400).json({ error: `ዝቅተኛው የዴፖዚት መጠን ${CONFIG.MINIMUM_DEPOSIT} ETB ነው!` });
    }

    try {
        const userPre = await pool.query('SELECT id FROM users WHERE telegram_id = $1', [telegramId]);
        if (!userPre.rows.length) return res.status(404).json({ error: 'ተጠቃሚው አልተገኘም' });
        const refPre = await pool.query('SELECT id FROM transactions WHERE trx_ref = $1', [ref]);
        if (refPre.rows.length) return res.status(400).json({ error: 'ይህ የግብይት ቁጥር ቀደም ሲል ጥቅም ላይ ውሏል!' });
    } catch (e) {
        return res.status(500).json({ error: e.message });
    }

    const verifyUrl = `${CONFIG.VERIFY_API_URL}?token=${encodeURIComponent(CONFIG.VERIFY_SECRET_TOKEN)}&ref=${encodeURIComponent(ref)}&amount=${encodeURIComponent(finalAmount)}&method=${encodeURIComponent(selectedMethod.toLowerCase())}`;
    let gatewayResponse;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);
    try {
        const resp = await fetch(verifyUrl, { method: 'GET', signal: controller.signal, headers: { Accept: 'application/json' } });
        gatewayResponse = await resp.json();
    } catch (fetchErr) {
        console.error('Verifi Fetch Error:', fetchErr.message);
        return res.status(502).json({ error: 'የክፍያ ማረጋገጫ ሲስተሙ ለጊዜው አልመለሰም፤ እባክዎ ጥቂት ሰከንዶች ጠብቀው እንደገና ይሞክሩ።' });
    } finally {
        clearTimeout(timeoutId);
    }

    const gStatus = gatewayResponse?.status;
    if (gStatus === 'Pending') return res.status(400).json({ error: 'ክፍያው ገና አልደረሰም፤ እባክዎ ጥቂት ሰከንዶች ጠብቀው እንደገና ይሞክሩ።' });
    if (gStatus === 'Resolving') return res.status(400).json({ error: 'የ CBE ደረሰኝ እየተረጋገጠ ነው፤ እባክዎ 10 ሰከንድ ጠብቀው እንደገና ይሞክሩ!' });
    if (gStatus === 'AlreadyUsed') return res.status(400).json({ error: 'ይህ የግብይት ቁጥር ቀደም ሲል ጥቅም ላይ ውሏል!' });
    if (gStatus === 'InvalidAmount') return res.status(400).json({ error: 'የተላከው የገንዘብ መጠን ከተጠየቀው መጠን ጋር አይዛመድም።' });
    if (gStatus === 'Invalid_Transaction_Type') return res.status(400).json({ error: 'ይህ የገንዘብ መቀበያ ሳይሆን የወጪ ማስተላለፊያ ደረሰኝ ነው፤ ውድቅ ተደርጓል።' });

    const isVerified = (gStatus === 'Verified' || gStatus === 'success' || gatewayResponse?.verified === true);
    if (!isVerified) return res.status(400).json({ error: gatewayResponse?.message || 'ክፍያውን ማረጋገጥ አልተቻለም።' });

    const verifiedAmount = parseFloat(gatewayResponse.amount || finalAmount);
    if (!Number.isFinite(verifiedAmount) || verifiedAmount < CONFIG.MINIMUM_DEPOSIT) {
        return res.status(400).json({ error: 'የተረጋገጠው የገንዘብ መጠን ልክ አይደለም።' });
    }

    const canonicalRef = gatewayResponse?.ref_no ? String(gatewayResponse.ref_no).trim().toUpperCase() : ref;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const userRes = await client.query('SELECT id, real_balance FROM users WHERE telegram_id = $1 FOR UPDATE', [telegramId]);
        if (!userRes.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'ተጠቃሚው አልተገኘም' }); }
        const user = userRes.rows[0];

        const refCheck = await client.query('SELECT id FROM transactions WHERE trx_ref = $1 OR trx_ref = $2', [canonicalRef, ref]);
        if (refCheck.rows.length) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'ይህ የግብይት ቁጥር ቀደም ሲል ጥቅም ላይ ውሏል!' }); }

        const orderId = `DEP_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        const newRealBalance = Math.round((parseFloat(user.real_balance || 0) + verifiedAmount) * 100) / 100;

        await client.query('UPDATE users SET real_balance = $1, balance = $1, total_deposited = total_deposited + $2 WHERE id = $3', [newRealBalance, verifiedAmount, user.id]);
        await client.query(`INSERT INTO transactions (user_id, type, payment_method, amount, gross_amount, trx_ref, order_id, status) VALUES ($1,'DEPOSIT',$2,$3,$3,$4,$5,'APPROVED')`, [user.id, selectedMethod, verifiedAmount, canonicalRef, orderId]);
        await client.query('COMMIT');

        const methodNameAm = selectedMethod === 'CBE' ? 'CBE ንግድ ባንክ' : 'ቴሌብር';
        sendTelegramNotification(telegramId, `✅ <b>የ${methodNameAm} ዴፖዚትዎ በራስ-ሰር ጸድቋል!</b>\n\nመጠን፡ <b>${verifiedAmount.toFixed(2)} ETB</b>\nRef: <code>${canonicalRef}</code>\nየ Real Wallet ሒሳብዎ፡ <b>${newRealBalance.toFixed(2)} ETB</b>\n\nአሁኑኑ ገብተው ይጫወቱ!`);

        res.json({ success: true, amount: verifiedAmount, ref: canonicalRef, paymentMethod: selectedMethod, newRealBalance, message: `🎉 እንኳን ደስ አለዎት! ${verifiedAmount.toFixed(2)} ETB በራስ-ሰር ተረጋግጦ ወደ Real Walletዎ ገቢ ሆኗል!` });
    } catch (err) {
        await client.query('ROLLBACK');
        if (err.code === '23505') return res.status(400).json({ error: 'ይህ የግብይት ቁጥር ቀደም ሲል ጥቅም ላይ ውሏል!' });
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
}

app.post('/api/deposit/verify', resolveTelegramUser, (req, res) => handleAutomatedVerification(req, res));
app.post('/api/deposit/telebirr-verify', resolveTelegramUser, (req, res) => handleAutomatedVerification(req, res, 'TELEBIRR'));

// ================= 11. WITHDRAWAL API ================= //
app.post('/api/withdraw', resolveTelegramUser, async (req, res) => {
    const telegramId = req.verifiedTelegramId || req.body.telegramId;
    const { amount, accountNumber, accountName, paymentMethod = 'TELEBIRR' } = req.body;
    const withdrawAmount = Math.round(parseFloat(amount) * 100) / 100;

    if (!Number.isFinite(withdrawAmount) || withdrawAmount < CONFIG.MIN_WITHDRAW) {
        return res.status(400).json({ error: `አነስተኛው የማውጣት መጠን ${CONFIG.MIN_WITHDRAW} ETB ነው!` });
    }
    if (withdrawAmount > CONFIG.MAX_WITHDRAW) {
        return res.status(400).json({ error: `በአንድ ጊዜ የሚፈቀደው ከፍተኛው የማውጣት መጠን ${CONFIG.MAX_WITHDRAW} ETB ነው!` });
    }
    if (!accountNumber || !accountName) {
        return res.status(400).json({ error: 'እባክዎ የሂሳብ ቁጥር እና ሙሉ ስም በትክክል ያስገቡ!' });
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const userRes = await client.query('SELECT id, real_balance, total_deposited FROM users WHERE telegram_id = $1 FOR UPDATE', [telegramId]);
        if (!userRes.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'ተጠቃሚው አልተገኘም' }); }

        const user = userRes.rows[0];
        if (parseFloat(user.total_deposited || 0) < CONFIG.MINIMUM_DEPOSIT) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: `ገንዘብ ለማውጣት ቢያንስ 1 ጊዜ ${CONFIG.MINIMUM_DEPOSIT} ETB ተቀማጭ (Deposit) ማድረግ ግዴታ ነው!` });
        }
        const currentReal = parseFloat(user.real_balance || 0);
        if (currentReal < withdrawAmount) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: `በቂ Real Balance የለዎትም! (ያለዎት Real Balance: ${currentReal.toFixed(2)} ETB)` });
        }

        const recentWithRes = await client.query(`SELECT id FROM transactions WHERE user_id = $1 AND type = 'WITHDRAW' AND created_at >= NOW() - INTERVAL '24 hours' AND status IN ('PENDING', 'APPROVED')`, [user.id]);
        if (recentWithRes.rows.length >= CONFIG.DAILY_WITHDRAW_LIMIT) {
            await client.query('ROLLBACK');
            return res.status(400).json({ error: `በ 24 ሰዓት ውስጥ ቢበዛ ${CONFIG.DAILY_WITHDRAW_LIMIT} ጊዜ ብቻ ማውጣት ይቻላል! እባክዎ ነገ ይሞክሩ።` });
        }

        const fee = Math.round(withdrawAmount * CONFIG.WITHDRAW_FEE_RATE * 100) / 100;
        const netPayout = Math.round((withdrawAmount - fee) * 100) / 100;
        const newReal = Math.round((currentReal - withdrawAmount) * 100) / 100;

        await client.query('UPDATE users SET real_balance = $1, balance = $1 WHERE id = $2', [newReal, user.id]);
        await client.query(`INSERT INTO transactions (user_id, type, payment_method, amount, gross_amount, fee_amount, account_number, account_name, status) VALUES ($1,'WITHDRAW',$2,$3,$4,$5,$6,$7,'PENDING')`, [user.id, String(paymentMethod).toUpperCase(), netPayout, withdrawAmount, fee, String(accountNumber).slice(0, 100), String(accountName).slice(0, 100)]);
        await client.query('COMMIT');

        sendTelegramNotification(telegramId, `📤 <b>የማውጣት ጥያቄ ደርሶናል</b>\n\nየተጠየቀው መጠን፡ <b>${withdrawAmount.toFixed(2)} ETB</b>\nየአገልግሎት ክፍያ (5%)፡ <b>${fee.toFixed(2)} ETB</b>\nየሚደርስዎት የተጣራ ብር፡ <b>${netPayout.toFixed(2)} ETB</b>\nመዳረሻ (${paymentMethod})፡ <b>${accountNumber}</b> (${accountName})\n\nኤጀንቱን ያነጋግሩ፡ @Dashagent1`);
        res.json({ success: true, message: `የ ${withdrawAmount} ETB ማውጣት ጥያቄዎ ተመዝግቧል! (5% ክፍያ ተቀንሶ ${netPayout.toFixed(2)} ETB ይላክልዎታል)` });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// ================= 12. CACHED LEADERBOARDS & USER TX HISTORY ================= //
app.get('/api/weekly-top', async (_req, res) => {
    const now = Date.now();
    if (memCache.weeklyTop.data && now < memCache.weeklyTop.exp) return res.json(memCache.weeklyTop.data);
    try {
        const { rows } = await pool.query('SELECT first_name, username, cards_bought_this_week FROM users WHERE cards_bought_this_week > 0 ORDER BY cards_bought_this_week DESC LIMIT 10');
        memCache.weeklyTop = { data: rows, exp: now + CONFIG.CACHE_TTL_MS };
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/leaderboard', async (_req, res) => {
    const now = Date.now();
    if (memCache.leaderboard.data && now < memCache.leaderboard.exp) return res.json(memCache.leaderboard.data);
    try {
        const { rows } = await pool.query('SELECT first_name, username, total_won FROM users WHERE total_won > 0 ORDER BY total_won DESC LIMIT 10');
        memCache.leaderboard = { data: rows, exp: now + CONFIG.CACHE_TTL_MS };
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/history/:telegramId', resolveTelegramUser, async (req, res) => {
    const targetId = req.verifiedTelegramId || req.params.telegramId;
    try {
        const { rows } = await pool.query(
            `SELECT t.id, t.type, t.payment_method, t.amount, t.gross_amount, t.fee_amount, t.trx_ref, t.account_number, t.status, t.created_at
             FROM transactions t JOIN users u ON u.id = t.user_id WHERE u.telegram_id = $1 ORDER BY t.created_at DESC LIMIT 40`,
            [targetId]
        );
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ================= 13. ADMIN APIS (CONFIG, BINGO CTRL, AUDIT, TXS, BROADCAST PICKER) ================= //
app.get('/api/admin/config', checkAdminAuth, (_req, res) => res.json(CONFIG));

app.post('/api/admin/config', checkAdminAuth, (req, res) => {
    const numKeys = ['CARD_PRICE', 'HOUSE_COMMISSION', 'SELECTION_SECONDS', 'CALL_INTERVAL_MS', 'RESET_DELAY_MS', 'BOT_MAX_CARDS_PER_ROUND', 'BOT_BATCH_MIN', 'BOT_BATCH_MAX', 'BOT_CARD_MAX_INDEX', 'LUCKY_WIN_CHANCE', 'MINIMUM_DEPOSIT', 'MIN_WITHDRAW', 'MAX_WITHDRAW', 'KENO_RTP_SCALE', 'LOG_RETENTION_DAYS', 'ROUND_RETENTION_DAYS'];
    const boolKeys = ['ENABLE_DEMO_BOTS', 'TEST_LUCKY_MODE'];
    for (const k of numKeys) if (req.body[k] !== undefined && Number.isFinite(Number(req.body[k]))) CONFIG[k] = Number(req.body[k]);
    for (const k of boolKeys) if (req.body[k] !== undefined) CONFIG[k] = Boolean(req.body[k]);
    res.json({ success: true, message: 'Server configuration updated live!', config: CONFIG });
});

app.get('/api/admin/bingo/state', checkAdminAuth, (_req, res) => {
    const cards = Object.entries(gameState.selectedCards);
    const botCount = cards.filter(([, c]) => c.isBot).length;
    res.json({ roundNumber: gameState.roundNumber, status: gameState.status, countdown: gameState.countdown, totalCards: cards.length, botCards: botCount, realCards: cards.length - botCount, totalPrize: gameState.totalPrize, calledCount: gameState.calledNumbers.length });
});

app.post('/api/admin/bingo/reset', checkAdminAuth, (_req, res) => { resetGame(); res.json({ success: true, roundNumber: gameState.roundNumber }); });
app.post('/api/admin/db/cleanup', checkAdminAuth, async (_req, res) => res.json({ success: true, ...(await cleanupOldLogs(true)) }));

app.get('/api/admin/audit', checkAdminAuth, async (req, res) => {
    const timeframe = req.query.timeframe || 'all';
    const intervals = { '30m': '30 minutes', '1h': '1 hour', '12h': '12 hours', '24h': '24 hours', '7d': '7 days', '15d': '15 days', '30d': '30 days' };
    const timeFilterTx = intervals[timeframe] ? `AND created_at >= NOW() - INTERVAL '${intervals[timeframe]}'` : '';
    const timeFilterUsers = intervals[timeframe] ? `WHERE created_at >= NOW() - INTERVAL '${intervals[timeframe]}'` : '';
    const timeFilterRounds = intervals[timeframe] ? `WHERE created_at >= NOW() - INTERVAL '${intervals[timeframe]}'` : '';
    try {
        const { rows } = await pool.query(`
            SELECT
                COALESCE(SUM(CASE WHEN type = 'DEPOSIT' AND status = 'APPROVED' THEN amount ELSE 0 END), 0) AS total_deposits,
                COALESCE(SUM(CASE WHEN type = 'WITHDRAW' AND status = 'APPROVED' THEN amount ELSE 0 END), 0) AS total_withdrawals,
                COALESCE(SUM(CASE WHEN type = 'DEPOSIT' AND payment_method = 'TELEBIRR' AND status = 'APPROVED' THEN amount ELSE 0 END), 0) AS telebirr_deposits,
                COALESCE(SUM(CASE WHEN type = 'DEPOSIT' AND payment_method = 'CBE' AND status = 'APPROVED' THEN amount ELSE 0 END), 0) AS cbe_deposits,
                COALESCE(SUM(CASE WHEN type = 'DEPOSIT' AND status = 'PENDING' THEN 1 ELSE 0 END), 0) AS pending_deposits_count,
                COALESCE(SUM(CASE WHEN type = 'WITHDRAW' AND status = 'PENDING' THEN 1 ELSE 0 END), 0) AS pending_withdrawals_count
            FROM transactions WHERE type IN ('DEPOSIT', 'WITHDRAW') ${timeFilterTx}
        `);
        const data = rows[0];
        const userBalRes = await pool.query('SELECT COALESCE(SUM(real_balance), 0) AS total_real_liability, COUNT(*) AS total_users FROM users');
        const periodUsersRes = await pool.query(`SELECT COUNT(*) AS period_users FROM users ${timeFilterUsers}`);
        const roundRes = await pool.query(`SELECT COALESCE(SUM(owner_rake), 0) AS total_rake, COUNT(*) AS round_count FROM bingo_rounds ${timeFilterRounds}`);
        const totalDep = parseFloat(data.total_deposits), totalWith = parseFloat(data.total_withdrawals), netCash = totalDep - totalWith;
        res.json({
            timeframe, totalDeposits: totalDep, telebirrDeposits: parseFloat(data.telebirr_deposits), cbeDeposits: parseFloat(data.cbe_deposits),
            totalWithdrawals: totalWith, netCash, aymenShare: netCash * 0.50, nebyuShare: netCash * 0.50,
            welcomeBonus: 0.00, referralBonus: 0.00, totalBonus: 0.00,
            pendingDepositsCount: parseInt(data.pending_deposits_count, 10), pendingWithdrawalsCount: parseInt(data.pending_withdrawals_count, 10),
            totalRealLiability: parseFloat(userBalRes.rows[0].total_real_liability), totalBonusLiability: 0.00,
            totalUsersAllTime: parseInt(userBalRes.rows[0].total_users, 10), usersInPeriod: parseInt(periodUsersRes.rows[0].period_users, 10),
            totalRake: parseFloat(roundRes.rows[0].total_rake), totalRounds: parseInt(roundRes.rows[0].round_count, 10), agentStatus
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/admin/transactions', checkAdminAuth, async (req, res) => {
    const { category, timeframe } = req.query;
    const conditions = ["t.type IN ('DEPOSIT', 'WITHDRAW', 'KENO_BET', 'KENO_WIN', 'KENO_REFUND', 'BINGO_CARD', 'BINGO_WIN')"];
    if (category === 'PENDING') conditions.push("t.status = 'PENDING'");
    else if (category === 'DEPOSIT') conditions.push("t.type = 'DEPOSIT'");
    else if (category === 'WITHDRAW') conditions.push("t.type = 'WITHDRAW'");
    else if (category === 'APPROVED') conditions.push("t.status = 'APPROVED'");
    else if (category === 'REJECTED') conditions.push("t.status = 'REJECTED'");
    const intervals = { '30m': '30 minutes', '1h': '1 hour', '12h': '12 hours', '24h': '24 hours', '7d': '7 days', '15d': '15 days', '30d': '30 days' };
    if (intervals[timeframe]) conditions.push(`t.created_at >= NOW() - INTERVAL '${intervals[timeframe]}'`);
    try {
        const { rows } = await pool.query(`SELECT t.*, u.first_name, u.telegram_id, u.real_balance, u.total_deposited FROM transactions t LEFT JOIN users u ON u.id = t.user_id WHERE ${conditions.join(' AND ')} ORDER BY t.created_at DESC LIMIT 250`);
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/admin/broadcast/audience-counts', checkAdminAuth, async (_req, res) => {
    try {
        const { rows } = await pool.query(`
            SELECT COUNT(*)::int AS all_users,
                COUNT(*) FILTER (WHERE COALESCE(total_deposited, 0) > 0)::int AS depositors,
                COUNT(*) FILTER (WHERE COALESCE(total_deposited, 0) <= 0)::int AS non_depositors,
                COUNT(*) FILTER (WHERE COALESCE(real_balance, 0) >= 10)::int AS active_balance,
                COUNT(*) FILTER (WHERE COALESCE(real_balance, 0) < 10)::int AS zero_balance,
                COUNT(*) FILTER (WHERE COALESCE(cards_bought_this_week, 0) > 0)::int AS weekly_players,
                COUNT(*) FILTER (WHERE COALESCE(total_won, 0) > 0)::int AS winners,
                COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '24 hours')::int AS new_24h,
                COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days')::int AS new_7d
            FROM users
        `);
        res.json(rows[0]);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/admin/users/list', checkAdminAuth, async (req, res) => {
    const q = String(req.query.q || '').trim();
    const limit = Math.min(Math.max(parseInt(req.query.limit || '100', 10), 1), 300);
    try {
        const { rows } = q
            ? await pool.query(`SELECT telegram_id, first_name, username, real_balance, total_deposited, total_won FROM users WHERE first_name ILIKE $1 OR username ILIKE $1 OR CAST(telegram_id AS TEXT) ILIKE $1 ORDER BY id DESC LIMIT $2`, [`%${q}%`, limit])
            : await pool.query('SELECT telegram_id, first_name, username, real_balance, total_deposited, total_won FROM users ORDER BY id DESC LIMIT $1', [limit]);
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/admin/approve', checkAdminAuth, async (req, res) => {
    const { txId } = req.body;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const txRes = await client.query('SELECT t.*, u.telegram_id FROM transactions t JOIN users u ON u.id = t.user_id WHERE t.id = $1 FOR UPDATE', [txId]);
        if (!txRes.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'ግብይቱ አልተገኘም' }); }
        const tx = txRes.rows[0];
        if (tx.status !== 'PENDING') { await client.query('ROLLBACK'); return res.status(400).json({ error: 'ግብይቱ ቀደም ሲል ተጠናቋል' }); }
        if (tx.type === 'DEPOSIT') await client.query('UPDATE users SET real_balance = real_balance + $1, balance = real_balance + $1, total_deposited = total_deposited + $1 WHERE id = $2', [tx.amount, tx.user_id]);
        else if (tx.type === 'WITHDRAW') await client.query('UPDATE users SET total_withdrawn = total_withdrawn + $1 WHERE id = $2', [tx.amount, tx.user_id]);
        await client.query("UPDATE transactions SET status = 'APPROVED' WHERE id = $1", [txId]);
        await client.query('COMMIT');
        sendTelegramNotification(tx.telegram_id, tx.type === 'DEPOSIT'
            ? `✅ <b>ዴፖዚትዎ ጸድቋል!</b>\n\nየ <b>${parseFloat(tx.amount).toFixed(2)} ETB</b> ክፍያዎ ተረጋግጦ ወደ Real Walletዎ ገቢ ሆኗል።`
            : `✅ <b>የማውጣት ጥያቄዎ ተፈጽሟል!</b>\n\nየ <b>${parseFloat(tx.amount).toFixed(2)} ETB</b> የተጣራ ክፍያ ወደ (${tx.payment_method}) <b>${tx.account_number}</b> ተልኮልዎታል።`);
        res.json({ success: true, message: 'ግብይቱ ጸድቋል!' });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: err.message }); }
    finally { client.release(); }
});

app.post('/api/admin/reject', checkAdminAuth, async (req, res) => {
    const { txId } = req.body;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const txRes = await client.query('SELECT t.*, u.telegram_id FROM transactions t JOIN users u ON u.id = t.user_id WHERE t.id = $1 FOR UPDATE', [txId]);
        if (!txRes.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'ግብይቱ አልተገኘም' }); }
        const tx = txRes.rows[0];
        if (tx.status !== 'PENDING') { await client.query('ROLLBACK'); return res.status(400).json({ error: 'ግብይቱ ቀደም ሲል ተጠናቋል' }); }
        const refundAmount = parseFloat(tx.gross_amount || tx.amount);
        if (tx.type === 'WITHDRAW') await client.query('UPDATE users SET real_balance = real_balance + $1, balance = real_balance + $1 WHERE id = $2', [refundAmount, tx.user_id]);
        await client.query("UPDATE transactions SET status = 'REJECTED' WHERE id = $1", [txId]);
        await client.query('COMMIT');
        sendTelegramNotification(tx.telegram_id, `🔄 <b>ውድ የ Dash Bingo ተጫዋች፦</b>\n\nየጠየቁት የ <b>${refundAmount.toFixed(2)} ETB</b> ማውጣት ጥያቄ ወደ Real Walletዎ ተመልሷል! ✅\n@DashBingo`);
        res.json({ success: true, message: 'ግብይቱ ውድቅ ተደርጎ ሙሉ ገንዘቡ ወደ ተጫዋቹ ዋሌት ተመልሷል!' });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: err.message }); }
    finally { client.release(); }
});

// ================= 14. 📢 HIGH-SPEED BROADCAST & SOCKET BUY_CARD ================= //
const broadcastEngine = { isRunning: false, isPaused: false, shouldStop: false, currentIndex: 0, totalUsers: 0, sentCount: 0, failedCount: 0, audience: 'ALL' };
const AUDIENCE_QUERIES = {
    ALL: 'SELECT telegram_id FROM users ORDER BY id DESC',
    DEPOSITORS: 'SELECT telegram_id FROM users WHERE COALESCE(total_deposited, 0) > 0 ORDER BY id DESC',
    NON_DEPOSITORS: 'SELECT telegram_id FROM users WHERE COALESCE(total_deposited, 0) <= 0 ORDER BY id DESC',
    ACTIVE_BALANCE: 'SELECT telegram_id FROM users WHERE COALESCE(real_balance, 0) >= 10 ORDER BY id DESC',
    ZERO_BALANCE: 'SELECT telegram_id FROM users WHERE COALESCE(real_balance, 0) < 10 ORDER BY id DESC',
    WEEKLY_PLAYERS: 'SELECT telegram_id FROM users WHERE COALESCE(cards_bought_this_week, 0) > 0 ORDER BY id DESC',
    WINNERS: 'SELECT telegram_id FROM users WHERE COALESCE(total_won, 0) > 0 ORDER BY id DESC',
    NEW_24H: "SELECT telegram_id FROM users WHERE created_at >= NOW() - INTERVAL '24 hours' ORDER BY id DESC",
    NEW_7D: "SELECT telegram_id FROM users WHERE created_at >= NOW() - INTERVAL '7 days' ORDER BY id DESC"
};

function parseCustomTelegramIds(rawIds) {
    const arr = Array.isArray(rawIds) ? rawIds : typeof rawIds === 'string' ? rawIds.split(/[\s,;]+/) : [];
    return [...new Set(arr.map(v => Number(String(v).trim())).filter(n => Number.isFinite(n) && n > 0))];
}

async function sendBroadcastSingle(telegramId, message, imageUrl, options) {
    const cleanImg = imageUrl && String(imageUrl).trim();
    const attempt = async () => cleanImg ? bot.telegram.sendPhoto(telegramId, cleanImg, { caption: message, ...options }) : bot.telegram.sendMessage(telegramId, message, options);
    try { await attempt(); return true; }
    catch (err) {
        const retryAfter = err?.response?.parameters?.retry_after;
        if (err?.response?.error_code === 429 && retryAfter) {
            await new Promise(r => setTimeout(r, (Number(retryAfter) * 1000) + 250));
            try { await attempt(); return true; } catch { return false; }
        }
        return false;
    }
}

io.on('connection', (socket) => {
    socket.emit('game_init', {
        roundNumber: gameState.roundNumber, status: gameState.status, countdown: gameState.countdown,
        calledNumbers: gameState.calledNumbers, currentNumber: gameState.currentNumber, totalPrize: gameState.totalPrize,
        totalCards: Object.keys(gameState.selectedCards).length, selectedCards: Object.keys(gameState.selectedCards).map(Number)
    });

    socket.on('start_broadcast', async (data) => {
        const { adminKey, message, imageUrl, buttonText, buttonUrl, isWebApp, targetAudience = 'ALL', customTelegramIds = [], speedMode = 'FAST' } = data || {};
        if (!safeCompare(String(adminKey || ''), CONFIG.ADMIN_SECRET)) return socket.emit('broadcast_error', 'የተሳሳተ Admin Key!');
        if (!message) return socket.emit('broadcast_error', 'መልእክት ማስገባት ግዴታ ነው!');
        if (broadcastEngine.isRunning) return socket.emit('broadcast_error', 'ቀደም ሲል የተጀመረ ማስታወቂያ አለ!');
        try {
            const audienceKey = String(targetAudience || 'ALL').toUpperCase();
            let targetIds = audienceKey === 'CUSTOM' ? parseCustomTelegramIds(customTelegramIds) : (await pool.query(AUDIENCE_QUERIES[audienceKey] || AUDIENCE_QUERIES.ALL)).rows.map(r => r.telegram_id).filter(Boolean);
            if (!targetIds.length) return socket.emit('broadcast_error', 'በተመረጠው ምድብ ውስጥ ምንም ተጠቃሚ አልተገኘም!');

            const speedKey = String(speedMode || 'FAST').toUpperCase();
            const batchSize = speedKey === 'SAFE' ? 6 : speedKey === 'NORMAL' ? 12 : 22;
            const minBatchMs = speedKey === 'SAFE' ? 1000 : speedKey === 'NORMAL' ? 950 : 900;
            Object.assign(broadcastEngine, { isRunning: true, isPaused: false, shouldStop: false, currentIndex: 0, totalUsers: targetIds.length, sentCount: 0, failedCount: 0, audience: audienceKey });

            const replyMarkup = (buttonText && buttonUrl) ? { inline_keyboard: [[isWebApp ? { text: buttonText, web_app: { url: buttonUrl } } : { text: buttonText, url: buttonUrl }]] } : undefined;
            const options = { parse_mode: 'HTML', reply_markup: replyMarkup };

            (async () => {
                for (let i = 0; i < targetIds.length; i += batchSize) {
                    if (broadcastEngine.shouldStop) break;
                    while (broadcastEngine.isPaused && !broadcastEngine.shouldStop) await new Promise(r => setTimeout(r, 350));
                    if (broadcastEngine.shouldStop) break;
                    const batchStart = Date.now();
                    const chunk = targetIds.slice(i, i + batchSize);
                    const results = await Promise.all(chunk.map(tgId => sendBroadcastSingle(tgId, message, imageUrl, options)));
                    for (const ok of results) { if (ok) broadcastEngine.sentCount++; else broadcastEngine.failedCount++; }
                    broadcastEngine.currentIndex = Math.min(i + chunk.length, targetIds.length);
                    io.emit('broadcast_progress', { total: broadcastEngine.totalUsers, current: broadcastEngine.currentIndex, sent: broadcastEngine.sentCount, failed: broadcastEngine.failedCount, percent: Math.round((broadcastEngine.currentIndex / broadcastEngine.totalUsers) * 100), audience: broadcastEngine.audience, status: 'RUNNING' });
                    const waitMs = Math.max(40, minBatchMs - (Date.now() - batchStart));
                    if (broadcastEngine.currentIndex < targetIds.length) await new Promise(r => setTimeout(r, waitMs));
                }
                io.emit('broadcast_finished', { status: broadcastEngine.shouldStop ? 'STOPPED' : 'COMPLETED', sent: broadcastEngine.sentCount, failed: broadcastEngine.failedCount, audience: broadcastEngine.audience });
                broadcastEngine.isRunning = false;
            })();
        } catch (err) { broadcastEngine.isRunning = false; socket.emit('broadcast_error', err.message); }
    });

    socket.on('pause_broadcast', () => { if (broadcastEngine.isRunning) { broadcastEngine.isPaused = true; io.emit('broadcast_paused'); } });
    socket.on('resume_broadcast', () => { if (broadcastEngine.isRunning && broadcastEngine.isPaused) { broadcastEngine.isPaused = false; io.emit('broadcast_resumed'); } });
    socket.on('stop_broadcast', () => { if (broadcastEngine.isRunning) { broadcastEngine.shouldStop = true; broadcastEngine.isPaused = false; } });

    socket.on('buy_card', async ({ telegramId, cardIndex, initData }) => {
        let verifiedId = telegramId;
        if (initData) {
            const checked = verifyTelegramInitData(initData);
            if (!checked) return socket.emit('error_msg', 'Invalid Telegram session!');
            verifiedId = checked;
        } else if (CONFIG.REQUIRE_TG_AUTH) return socket.emit('error_msg', 'Telegram authentication required!');

        const cIndex = parseInt(cardIndex, 10);
        if (isNaN(cIndex) || cIndex < 1 || cIndex > 999) return socket.emit('error_msg', 'የተሳሳተ የካርድ ቁጥር! (ከ 1 እስከ 999 ይምረጡ)');
        if (gameState.status !== 'SELECTION') return socket.emit('error_msg', 'የካርድ መቁረጫ ሰዓቱ አልቋል!');
        if (gameState.selectedCards[cIndex]) return socket.emit('error_msg', `ካርድ #${cIndex} ቀደም ሲል ተይዟል! እባክዎ ሌላ ይምረጡ።`);

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const userRes = await client.query('SELECT id, first_name, real_balance FROM users WHERE telegram_id = $1 FOR UPDATE', [verifiedId]);
            if (!userRes.rows.length) { await client.query('ROLLBACK'); return; }
            const user = userRes.rows[0], currentReal = parseFloat(user.real_balance || 0);
            if (currentReal < CONFIG.CARD_PRICE) { await client.query('ROLLBACK'); return socket.emit('error_msg', `ሒሳብዎ በቂ አይደለም! ካርድ ለመቁረጥ ቢያንስ ${CONFIG.CARD_PRICE} ETB ያስፈልጋል።`); }
            if (gameState.status !== 'SELECTION' || gameState.selectedCards[cIndex]) { await client.query('ROLLBACK'); return socket.emit('error_msg', 'ይቅርታ ካርዱ ተይዟል ወይም ሰዓቱ አልቋል!'); }

            await client.query('UPDATE users SET real_balance = real_balance - $1, balance = real_balance - $1, cards_bought_this_week = cards_bought_this_week + 1 WHERE id = $2', [CONFIG.CARD_PRICE, user.id]);
            await client.query(`INSERT INTO transactions (user_id, type, payment_method, amount, sms_text, status) VALUES ($1,'BINGO_CARD','INTERNAL',$2,$3,'APPROVED')`, [user.id, CONFIG.CARD_PRICE, `R#${gameState.roundNumber} C#${cIndex}`]);

            const generatedCard = generateBingoCard();
            gameState.selectedCards[cIndex] = { userId: user.id, userName: user.first_name, numbers: generatedCard, isBot: false };
            await client.query('COMMIT');

            const cardCount = Object.keys(gameState.selectedCards).length, totalPot = cardCount * CONFIG.CARD_PRICE;
            gameState.totalPrize = totalPot * (1 - CONFIG.HOUSE_COMMISSION);
            gameState.ownerProfit = totalPot * CONFIG.HOUSE_COMMISSION;
            io.emit('card_taken', { cardIndex: cIndex, userName: user.first_name, totalCards: cardCount, poolPrize: gameState.totalPrize });
            socket.emit('my_card', { cardIndex: cIndex, numbers: generatedCard });
        } catch (e) { await client.query('ROLLBACK'); console.error('Card purchase error:', e); }
        finally { client.release(); }
    });
});

// ================= 15. AUTO DB CLEANUP (PREVENTS DB STORAGE LIMIT LOCK) ================= //
async function cleanupOldLogs(manual = false) {
    try {
        const resTx = await pool.query(`DELETE FROM transactions WHERE type IN ('BINGO_CARD','KENO_BET','KENO_REFUND') AND created_at < NOW() - ($1 || ' days')::interval`, [String(CONFIG.LOG_RETENTION_DAYS)]);
        const resKeno = await pool.query(`DELETE FROM keno_bets WHERE created_at < NOW() - ($1 || ' days')::interval`, [String(CONFIG.LOG_RETENTION_DAYS)]);
        const resRounds = await pool.query(`DELETE FROM bingo_rounds WHERE created_at < NOW() - ($1 || ' days')::interval`, [String(CONFIG.ROUND_RETENTION_DAYS)]);
        if (manual || resTx.rowCount > 0 || resKeno.rowCount > 0 || resRounds.rowCount > 0) {
            console.log(`🧹 DB Cleanup: ${resTx.rowCount} tx logs, ${resKeno.rowCount} keno logs, ${resRounds.rowCount} old rounds removed`);
        }
        return { deletedTxLogs: resTx.rowCount, deletedKenoLogs: resKeno.rowCount, deletedRounds: resRounds.rowCount };
    } catch (err) {
        console.warn('DB Cleanup notice:', err.message);
        return { error: err.message };
    }
}
setInterval(() => cleanupOldLogs(false), 4 * 60 * 60 * 1000);
setTimeout(() => cleanupOldLogs(false), 45 * 1000);

// ================= 16. START SERVER ================= //
const PORT = process.env.PORT || 3000;
server.listen(PORT, async () => {
    console.log(`⚡ Dash Bingo & Fast Keno Server running on port ${PORT}`);
    try { await bot.telegram.deleteWebhook({ drop_pending_updates: true }); } catch {}
    bot.launch({ dropPendingUpdates: true })
        .then(() => console.log('🤖 Telegram Bot polling started successfully'))
        .catch(err => console.warn('⚠️ Telegram Bot Launch Notice:', err.message));
});

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
