require('dotenv').config();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const QRCode = require('qrcode');
const PhoneNumber = require('awesome-phonenumber');

const bot = require('./index.js');

const PORT = Number(process.env.PORT) || 3000;
const PAIRING_PASSWORD = process.env.PAIRING_PASSWORD || '';
const LOCAL_TIER = 'local';
const LOCAL_SLOT = 1;
const SESSION_DIR = path.join(__dirname, `session_slot_${LOCAL_TIER}_${LOCAL_SLOT}`);
const MAX_LOGS = 40;
const managerMode = bot.isManagerConfigured();

const state = {
    status: 'idle',
    method: null,
    code: null,
    qrDataUrl: null,
    codeIssuedAt: null,
    number: null,
    name: null,
    error: null,
    logs: [],
    updatedAt: Date.now(),
};

let runner = null;

function touch(patch) {
    Object.assign(state, patch, { updatedAt: Date.now() });
}

function pushLog(message) {
    const text = String(message || '').trim();
    if (!text) return;
    state.logs.push({ at: Date.now(), message: text });
    if (state.logs.length > MAX_LOGS) state.logs.splice(0, state.logs.length - MAX_LOGS);
}

function maskNumber(number) {
    const digits = String(number || '').replace(/\D/g, '');
    if (digits.length < 6) return digits ? `+${digits}` : null;
    return `+${digits.slice(0, 3)}${'•'.repeat(Math.max(digits.length - 6, 2))}${digits.slice(-3)}`;
}

function readRegisteredNumber() {
    try {
        const creds = JSON.parse(fs.readFileSync(path.join(SESSION_DIR, 'creds.json'), 'utf8'));
        return (creds?.me?.id || '').split(':')[0].split('@')[0];
    } catch (e) {
        return null;
    }
}

async function handleRunnerEvent(event) {
    if (!event) return;
    if (event.type === 'log') return pushLog(event.message);

    if (event.type === 'error') {
        pushLog(event.message);
        return touch({ error: event.message, status: state.status === 'connected' ? 'connected' : 'error' });
    }

    if (event.type === 'code') {
        if (event.method === 'qr') {
            const qrDataUrl = await QRCode.toDataURL(event.code, {
                margin: 1,
                width: 320,
                errorCorrectionLevel: 'M',
                color: { dark: '#000000', light: '#FFFFFF' },
            }).catch(() => null);
            return touch({ status: 'pairing', method: 'qr', qrDataUrl, code: null, codeIssuedAt: Date.now(), error: null });
        }
        return touch({ status: 'pairing', method: 'pairing', code: event.code, qrDataUrl: null, codeIssuedAt: Date.now(), error: null });
    }

    if (event.type === 'status') {
        const patch = { status: event.status };
        if (event.method) patch.method = event.method;
        if (event.status === 'connected') {
            Object.assign(patch, {
                number: event.number || readRegisteredNumber(),
                name: event.name || null,
                code: null,
                qrDataUrl: null,
                codeIssuedAt: null,
                error: null,
            });
        }
        if (event.status === 'logged_out') {
            Object.assign(patch, { number: null, name: null, code: null, qrDataUrl: null, codeIssuedAt: null });
            runner = null;
        }
        if (event.status === 'pairing') {
            Object.assign(patch, { code: null, qrDataUrl: null, codeIssuedAt: null });
        }
        touch(patch);
    }
}

async function stopRunner() {
    if (!runner) return;
    const current = runner;
    runner = null;
    try { await current.stop({ markOffline: false }); } catch (e) {}
}

function clearSessionFiles() {
    try { fs.rmSync(SESSION_DIR, { recursive: true, force: true }); } catch (e) {}
}

async function startLocalRunner({ method, number }) {
    await stopRunner();
    runner = bot.createSlotRunner({
        tier: LOCAL_TIER,
        slot_number: LOCAL_SLOT,
        connection_method: method,
        whatsapp_number: number || '',
        onEvent: (event) => { handleRunnerEvent(event).catch(() => {}); },
    });
    touch({
        status: 'starting',
        method,
        code: null,
        qrDataUrl: null,
        codeIssuedAt: null,
        error: null,
        number: number || state.number,
    });
    runner.start();
}

function decodeSessionId(raw) {
    const value = String(raw || '').trim();
    if (!value) throw new Error('Session ID is empty.');
    const payload = value.includes('~') ? value.split('~').pop() : value.split(';;;').pop();
    let creds;
    try {
        creds = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
    } catch (e) {
        try { creds = JSON.parse(value); } catch (err) { throw new Error('Session ID is not valid base64 or JSON.'); }
    }
    if (!creds || typeof creds !== 'object' || !creds.noiseKey || !creds.signedIdentityKey) {
        throw new Error('Session ID does not contain WhatsApp credentials.');
    }
    if (!creds?.me?.id) throw new Error('Session ID is not linked to a WhatsApp account yet.');
    return creds;
}

function writeSessionCreds(creds) {
    clearSessionFiles();
    fs.mkdirSync(SESSION_DIR, { recursive: true });
    fs.writeFileSync(path.join(SESSION_DIR, 'creds.json'), JSON.stringify(creds));
}

function safeEqual(a, b) {
    const left = crypto.createHash('sha256').update(String(a)).digest();
    const right = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(left, right);
}

function hasValidKey(req) {
    if (!PAIRING_PASSWORD) return false;
    return safeEqual(req.get('x-pairing-key') || '', PAIRING_PASSWORD);
}

function requireKeyIfConfigured(req, res, next) {
    if (!PAIRING_PASSWORD || hasValidKey(req)) return next();
    return res.status(401).json({ error: 'Enter the pairing password to continue.' });
}

function requireKey(req, res, next) {
    if (!PAIRING_PASSWORD) {
        return res.status(403).json({ error: 'Set PAIRING_PASSWORD on the server to manage the linked session from the web.' });
    }
    if (!hasValidKey(req)) return res.status(401).json({ error: 'Incorrect pairing password.' });
    return next();
}

function requireStandalone(req, res, next) {
    if (managerMode) {
        return res.status(409).json({ error: 'This server is managed from the WALLYJAYTECH dashboard. Link WhatsApp from there.' });
    }
    return next();
}

const attempts = new Map();
function rateLimit(limit, windowMs) {
    return (req, res, next) => {
        const now = Date.now();
        const key = `${req.path}:${req.ip}`;
        const recent = (attempts.get(key) || []).filter((t) => now - t < windowMs);
        if (recent.length >= limit) {
            const retryAfter = Math.ceil((windowMs - (now - recent[0])) / 1000);
            res.set('Retry-After', String(retryAfter));
            return res.status(429).json({ error: `Too many attempts. Try again in ${retryAfter}s.` });
        }
        recent.push(now);
        attempts.set(key, recent);
        return next();
    };
}
setInterval(() => {
    const now = Date.now();
    for (const [key, list] of attempts.entries()) {
        if (!list.some((t) => now - t < 15 * 60 * 1000)) attempts.delete(key);
    }
}, 5 * 60 * 1000).unref();

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
    res.set({
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'X-Frame-Options': 'SAMEORIGIN',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    });
    if (req.secure) res.set('Strict-Transport-Security', 'max-age=63072000');
    if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
    next();
});
app.use(express.json({ limit: '64kb' }));
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html', maxAge: '1h' }));

app.get('/health', (req, res) => {
    res.json({
        status: 'healthy',
        bot: 'WALLYJAYTECH-MD',
        mode: managerMode ? 'dashboard' : 'standalone',
        whatsapp: managerMode ? 'managed' : state.status,
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
    });
});

app.get('/api/status', (req, res) => {
    const authorized = !PAIRING_PASSWORD || hasValidKey(req);
    const base = {
        mode: managerMode ? 'dashboard' : 'standalone',
        status: managerMode ? 'managed' : state.status,
        passwordRequired: Boolean(PAIRING_PASSWORD),
        authorized,
        updatedAt: state.updatedAt,
        uptime: Math.round(process.uptime()),
    };
    if (!authorized || managerMode) return res.json(base);
    return res.json({
        ...base,
        method: state.method,
        code: state.code,
        qr: state.qrDataUrl,
        codeIssuedAt: state.codeIssuedAt,
        number: maskNumber(state.number),
        name: state.name,
        error: state.error,
        logs: state.logs.slice(-20),
    });
});

app.post('/api/auth', rateLimit(10, 10 * 60 * 1000), (req, res) => {
    if (!PAIRING_PASSWORD) return res.json({ ok: true });
    if (!hasValidKey(req)) return res.status(401).json({ error: 'Incorrect pairing password.' });
    return res.json({ ok: true });
});

app.post('/api/pair', requireStandalone, rateLimit(6, 10 * 60 * 1000), requireKeyIfConfigured, async (req, res) => {
    const method = req.body?.method === 'qr' ? 'qr' : 'pairing';
    const digits = String(req.body?.number || '').replace(/\D/g, '');

    if (state.status === 'connected' || bot.isSessionRegistered(SESSION_DIR)) {
        return res.status(409).json({ error: 'A WhatsApp account is already linked. Unlink it first to pair a different number.' });
    }
    if (method === 'pairing') {
        if (digits.length < 8 || digits.length > 15 || !PhoneNumber('+' + digits).isValid()) {
            return res.status(400).json({ error: 'Enter a valid WhatsApp number with country code, e.g. 2348012345678.' });
        }
    }

    state.logs = [];
    clearSessionFiles();
    await startLocalRunner({ method, number: method === 'pairing' ? digits : '' });
    return res.json({ ok: true, method });
});

app.post('/api/cancel', requireStandalone, requireKeyIfConfigured, async (req, res) => {
    if (state.status === 'connected') return res.status(409).json({ error: 'The bot is connected. Use Unlink to remove the session.' });
    await stopRunner();
    if (!bot.isSessionRegistered(SESSION_DIR)) clearSessionFiles();
    touch({ status: 'idle', code: null, qrDataUrl: null, codeIssuedAt: null, error: null });
    return res.json({ ok: true });
});

app.post('/api/session', requireStandalone, rateLimit(6, 10 * 60 * 1000), requireKey, async (req, res) => {
    if (state.status === 'connected') {
        return res.status(409).json({ error: 'A WhatsApp account is already linked. Unlink it first.' });
    }
    let creds;
    try {
        creds = decodeSessionId(req.body?.sessionId);
    } catch (e) {
        return res.status(400).json({ error: e.message });
    }
    await stopRunner();
    writeSessionCreds(creds);
    state.logs = [];
    await startLocalRunner({ method: 'session', number: readRegisteredNumber() });
    return res.json({ ok: true });
});

app.post('/api/logout', requireStandalone, rateLimit(6, 10 * 60 * 1000), requireKey, async (req, res) => {
    const sock = runner?.getSocket?.();
    try { if (sock && state.status === 'connected') await sock.logout(); } catch (e) {}
    await stopRunner();
    clearSessionFiles();
    touch({ status: 'idle', method: null, code: null, qrDataUrl: null, codeIssuedAt: null, number: null, name: null, error: null });
    pushLog('Session removed. You can link a new WhatsApp account.');
    return res.json({ ok: true });
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

app.listen(PORT, () => {
    console.log(`Pairing page and keep-alive server running on port ${PORT}`);
    if (process.env.RENDER_EXTERNAL_URL) console.log(`Open ${process.env.RENDER_EXTERNAL_URL} to link WhatsApp`);
    else if (process.env.REPL_SLUG) console.log(`Open https://${process.env.REPL_SLUG}.${process.env.REPL_OWNER}.repl.co to link WhatsApp`);
    if (!managerMode && !PAIRING_PASSWORD) {
        console.log('Tip: set PAIRING_PASSWORD so only you can pair or unlink this bot from the web page.');
    }
});

async function bootStandalone() {
    if (managerMode) return;
    if (bot.isSessionRegistered(SESSION_DIR)) {
        pushLog('Saved session found, reconnecting...');
        return startLocalRunner({ method: 'session', number: readRegisteredNumber() });
    }
    if (process.env.SESSION_ID) {
        try {
            writeSessionCreds(decodeSessionId(process.env.SESSION_ID));
            pushLog('Restored session from SESSION_ID, connecting...');
            return startLocalRunner({ method: 'session', number: readRegisteredNumber() });
        } catch (e) {
            pushLog(`SESSION_ID ignored: ${e.message}`);
            touch({ error: `SESSION_ID could not be used: ${e.message}` });
        }
    }
}

bootStandalone().catch((e) => console.error('Standalone boot failed:', e.message));
