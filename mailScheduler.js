// Owner-only Gmail schedules: morning important-mail brief and incremental inbox updates.
// IMAP stays read-only (EXAMINE + BODY.PEEK). WhatsApp alerts go only to the owner chat.
// Cursor lives in data/ so restarts never duplicate alerts; first boot seeds to the latest UID.
const fs = require('fs');
const path = require('path');
const inboxService = require('./inboxService');
const { formatTriage, heuristicTriage } = require('./mailInbox');

const CURSOR_FILE_DEFAULT = path.join(__dirname, 'data', 'inbox-cursor.json');
const OWNER_CHAT_DEFAULT = '257487752175866@lid';
const TZ = 'Asia/Kolkata';

function envFlag(name, defaultOn = true) {
    const raw = process.env[name];
    if (raw == null || raw === '') return defaultOn;
    return !/^(0|false|off|no)$/i.test(String(raw).trim());
}

function parseHm(value, fallback = '08:00') {
    const m = String(value || fallback).trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return parseHm(fallback, '08:00');
    const hour = Math.min(23, Math.max(0, Number(m[1])));
    const minute = Math.min(59, Math.max(0, Number(m[2])));
    return { hour, minute, text: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}` };
}

function istParts(date = new Date()) {
    const fmt = new Intl.DateTimeFormat('en-GB', {
        timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    });
    const parts = Object.fromEntries(fmt.formatToParts(date).map(p => [p.type, p.value]));
    return {
        date: `${parts.year}-${parts.month}-${parts.day}`,
        hour: Number(parts.hour),
        minute: Number(parts.minute),
        second: Number(parts.second)
    };
}

function msUntilNextMorning(now, timeText) {
    const t = parseHm(timeText);
    const p = istParts(now);
    const nowMins = p.hour * 60 + p.minute;
    const target = t.hour * 60 + t.minute;
    let deltaMins = target - nowMins;
    if (deltaMins <= 0) deltaMins += 24 * 60;
    return Math.max(1000, deltaMins * 60 * 1000 - p.second * 1000);
}

function intervalMs(hours) {
    const h = Number(hours);
    const safe = Number.isFinite(h) && h > 0 ? h : 2;
    return Math.max(60 * 1000, Math.round(safe * 60 * 60 * 1000));
}

function clip(s, n = 1400) {
    const t = String(s || '').trim();
    return t.length <= n ? t : `${t.slice(0, n - 20).trim()}\n…`;
}

function formatUpdate(messages) {
    const lines = [`📬 *New mail* — ${messages.length} update${messages.length === 1 ? '' : 's'}`, ''];
    messages.slice(0, 8).forEach((m, i) => {
        lines.push(`${i + 1}. *${m.fromName || m.fromEmail || 'Unknown'}* — ${(m.subject || '(no subject)').slice(0, 80)}`);
        if (m.snippet) lines.push(`   ${String(m.snippet).slice(0, 90)}`);
    });
    lines.push('', 'Say *show #1* to inspect, or *draft a reply to #1*. Nothing is sent until you reply *Yes*.');
    return clip(lines.join('\n'));
}

function formatMorning(triage, messages) {
    const body = formatTriage(triage, messages, messages.length);
    return clip(`🌅 *Morning mail brief*\n\n${body}`);
}

function loadCursor(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return null; }
}

function saveCursor(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
}

function createMailScheduler(deps = {}) {
    const cursorFile = deps.cursorFile || CURSOR_FILE_DEFAULT;
    const ownerChat = deps.ownerChat || OWNER_CHAT_DEFAULT;
    const sendOwner = deps.sendOwner;
    const mailInbox = deps.mailInbox;
    const fetchRecent = deps.fetchRecent || ((opts) => inboxService.fetchRecentInbox(opts));
    const fetchSince = deps.fetchSinceUid || ((uid, opts) => inboxService.fetchSinceUid(uid, opts));
    const latestUid = deps.getLatestUid || ((opts) => inboxService.getLatestUid(opts));
    const generateAIReply = deps.generateAIReply;
    const nowFn = deps.now || (() => new Date());
    const log = deps.log || console;

    const morningEnabled = deps.morningEnabled != null ? deps.morningEnabled : envFlag('GMAIL_MORNING_BRIEF_ENABLED', true);
    const updatesEnabled = deps.updatesEnabled != null ? deps.updatesEnabled : envFlag('GMAIL_UPDATES_ENABLED', true);
    const morningTime = parseHm(deps.morningTime || process.env.GMAIL_MORNING_BRIEF_TIME || '08:00').text;
    const updateEveryMs = intervalMs(deps.updateIntervalHours || process.env.GMAIL_UPDATE_INTERVAL_HOURS || 2);

    let timers = [];
    let started = false;
    let busy = false;
    let cursor = loadCursor(cursorFile) || { lastUid: null, seeded: false, lastMorningDate: '' };

    function persist() { saveCursor(cursorFile, cursor); }

    async function withLock(fn) {
        if (busy) return null;
        busy = true;
        try { return await fn(); } finally { busy = false; }
    }

    async function seedIfNeeded() {
        if (cursor.seeded && Number.isFinite(Number(cursor.lastUid))) return cursor;
        const uid = Number(await latestUid()) || 0;
        cursor = { ...cursor, lastUid: uid, seeded: true };
        persist();
        log.log(`[MAIL SCHED] seeded inbox cursor at UID ${uid} (no historical flood)`);
        return cursor;
    }

    async function triageImportant(messages) {
        const important = (messages || []).filter(inboxService.isImportantMail);
        if (!important.length) return { important: [], triage: { items: [], none: true } };
        if (typeof generateAIReply === 'function') {
            try {
                const compact = inboxService.compactForPrompt(important);
                const raw = await generateAIReply('inbox:morning', compact, 'Return ONLY JSON {"items":[{"n":1,"priority":"urgent|action","who":"","ids":"","date":"","summary":"","action":"","next":""}]} listing only important actionable mail.', 800);
                const i = String(raw || '').indexOf('{'), j = String(raw || '').lastIndexOf('}');
                if (i >= 0 && j > i) {
                    const parsed = JSON.parse(String(raw).slice(i, j + 1));
                    if (parsed && Array.isArray(parsed.items)) {
                        parsed.items = parsed.items.map(it => ({ ...it, n: Number(it.n) })).filter(it => it.n >= 1 && it.n <= important.length && it.priority !== 'fyi');
                        if (parsed.items.length) return { important, triage: parsed };
                    }
                }
            } catch (e) {
                log.warn('[MAIL SCHED] morning triage AI failed:', e.message);
            }
        }
        return { important, triage: heuristicTriage(important) };
    }

    async function runMorningBrief({ force = false } = {}) {
        if (!morningEnabled && !force) return { sent: false, reason: 'disabled' };
        const today = istParts(nowFn()).date;
        if (!force && cursor.lastMorningDate === today) return { sent: false, reason: 'already-sent' };
        return withLock(async () => {
            const recent = await fetchRecent({ limit: inboxService.DEFAULT_LIMIT });
            const dayAgo = nowFn().getTime() - 24 * 60 * 60 * 1000;
            const windowed = (recent || []).filter(m => !m.date || new Date(m.date).getTime() >= dayAgo);
            const { important, triage } = await triageImportant(windowed);
            cursor.lastMorningDate = today;
            persist();
            if (!important.length || !(triage.items && triage.items.length)) {
                log.log('[MAIL SCHED] morning brief: nothing important, staying quiet');
                return { sent: false, reason: 'quiet', important: [] };
            }
            const surfaced = important;
            if (mailInbox && mailInbox.rememberSurfaced) mailInbox.rememberSurfaced(surfaced, triage);
            const text = formatMorning(triage, surfaced);
            if (sendOwner) await sendOwner(ownerChat, text);
            log.log(`[MAIL SCHED] morning brief sent (${surfaced.length} important)`);
            return { sent: true, text, important: surfaced };
        });
    }

    async function runUpdateCheck({ force = false } = {}) {
        if (!updatesEnabled && !force) return { sent: false, reason: 'disabled' };
        return withLock(async () => {
            await seedIfNeeded();
            const since = Number(cursor.lastUid) || 0;
            const result = await fetchSince(since);
            const latest = Math.max(since, Number(result.latestUid) || since);
            const fresh = (result.messages || []).filter(m => Number(m.uid) > since);
            cursor.lastUid = latest;
            persist();
            const visible = fresh.filter(m => !inboxService.isNoisy(m));
            if (!visible.length) {
                log.log('[MAIL SCHED] 2-hour update: no new mail, staying quiet');
                return { sent: false, reason: 'quiet', messages: [], lastUid: cursor.lastUid };
            }
            if (mailInbox && mailInbox.rememberSurfaced) mailInbox.rememberSurfaced(visible, { items: [] });
            const text = formatUpdate(visible);
            if (sendOwner) await sendOwner(ownerChat, text);
            log.log(`[MAIL SCHED] 2-hour update sent (${visible.length} new)`);
            return { sent: true, text, messages: visible, lastUid: cursor.lastUid };
        });
    }

    function clearTimers() {
        for (const t of timers) {
            clearTimeout(t);
            clearInterval(t);
        }
        timers = [];
    }

    function scheduleMorning() {
        if (!morningEnabled) return;
        const tick = async () => {
            try { await runMorningBrief(); } catch (e) { log.warn('[MAIL SCHED] morning brief failed:', e.message); }
            scheduleMorning();
        };
        const wait = msUntilNextMorning(nowFn(), morningTime);
        const p = istParts(nowFn());
        const target = parseHm(morningTime);
        const dueNow = (p.hour * 60 + p.minute) >= (target.hour * 60 + target.minute) && cursor.lastMorningDate !== p.date;
        timers.push(setTimeout(tick, dueNow ? 5000 : wait));
    }

    async function start() {
        if (started) return;
        started = true;
        try { await seedIfNeeded(); } catch (e) { log.warn('[MAIL SCHED] cursor seed failed:', e.message); }
        scheduleMorning();
        if (updatesEnabled) {
            timers.push(setInterval(() => {
                runUpdateCheck().catch(e => log.warn('[MAIL SCHED] update check failed:', e.message));
            }, updateEveryMs));
        }
        log.log(`[MAIL SCHED] started (morning ${morningEnabled ? morningTime + ' IST' : 'off'}, updates ${updatesEnabled ? (updateEveryMs / 3600000) + 'h' : 'off'})`);
    }

    function stop() {
        started = false;
        clearTimers();
        log.log('[MAIL SCHED] stopped');
    }

    return {
        start,
        stop,
        seedIfNeeded,
        runMorningBrief,
        runUpdateCheck,
        getCursor: () => ({ ...cursor }),
        isStarted: () => started,
        timerCount: () => timers.length
    };
}

module.exports = {
    createMailScheduler,
    envFlag,
    parseHm,
    istParts,
    msUntilNextMorning,
    intervalMs,
    formatUpdate,
    formatMorning
};
