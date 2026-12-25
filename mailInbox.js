// Owner-only Gmail inbox reader and action triage for WhatsApp.
// Fetches recent Primary/INBOX mail over IMAP (read-only), summarises what needs action, and can
// hand a chosen thread to mailAssistant.js for the existing draft-preview-and-confirm reply flow.
// index.js loads this the same way as mailAssistant.js so it can be reloaded without restarting WhatsApp.
const fs = require('fs');
const path = require('path');
const inboxService = require('./inboxService');

const STATE_FILE_DEFAULT = path.join(__dirname, 'data', 'inbox-state.json');
const TRIAGE_TTL_MS = 12 * 60 * 60 * 1000;
const OWNER_SURFACE_KEY = 'owner';
const MAX_REPLY_CHARS = 1400;

const FETCH_RE = /^\s*(?:\/(?:mail|inbox)|check(?:\s+my)?\s+(?:e-?mails?|mails?|inbox)|fetch(?:\s+my)?\s+(?:e-?mails?|mails?|inbox)|(?:what|which)\s+(?:e-?mails?|mails?)\s+need(?:s)?\s+action|any\s+new\s+(?:kyc|dispatch|inbox|e-?mails?|mails?)|(?:show|read|open)\s+(?:my\s+)?(?:inbox|e-?mails?|mails?)|inbox(?:\s+triage)?|mail\s+triage)\b/i;
const COMPOSE_RE = /\b(?:make|write|send|compose|draft)\s+(?:a\s+|an\s+|the\s+)?(?:e-?mail|mail)\b/i;
const SHOW_RE = /^(?:show|open|read|inspect|details?(?:\s+of)?|what(?:'s| is)\s+in)\s+(?:e-?mail|mail|thread|item)?\s*#?\s*(\d+)\b/i;
const REPLY_NUM_RE = /\b(?:draft\s+(?:a\s+)?)?(?:reply|respond)(?:\s+to)?\s+(?:e-?mail|mail|thread|item)?\s*#?\s*(\d+)\b/i;
const REPLY_ANY_RE = /\b(?:draft\s+(?:a\s+)?reply|reply\s+to|respond\s+to)\b/i;
const ACTION_HINT = /\b(kyc|reject(?:ed|ion)?|dispatch|pending|urgent|asap|correction|deactivat|invoice|bill|order|please\s+(?:reply|confirm|approve|update)|waiting|action\s+required|id\s*card)\b/i;
const DS_ID_RE = /\bDS\s*(?:ID)?[:\s-]*([A-Z0-9]{6,12})\b/i;
const LABELED_ID_RE = /\b(?:bill|order|invoice)\s*(?:no\.?|#|:)?\s*([A-Z0-9\-\/]{4,})\b/gi;
const BARE_ID_RE = /\b(?=[A-Z0-9]*\d)[A-Z0-9]{6,12}\b/gi;

const when = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
};

function parseJson(raw) {
    const s = String(raw || '');
    const i = s.indexOf('{'), j = s.lastIndexOf('}');
    if (i < 0 || j <= i) return null;
    try { return JSON.parse(s.slice(i, j + 1)); } catch (_) { return null; }
}

function extractIds(text) {
    const ids = [];
    const s = String(text || '');
    const ds = s.match(DS_ID_RE);
    if (ds) ids.push(ds[1].toUpperCase());
    let m;
    const labeled = new RegExp(LABELED_ID_RE.source, 'gi');
    while ((m = labeled.exec(s))) {
        const v = String(m[1] || '').toUpperCase();
        if (v) ids.push(v);
    }
    const bare = new RegExp(BARE_ID_RE.source, 'gi');
    while ((m = bare.exec(s))) ids.push(String(m[0] || '').toUpperCase());
    return [...new Set(ids.filter(Boolean))].slice(0, 4);
}

function heuristicTriage(messages) {
    const items = [];
    messages.forEach((m, idx) => {
        const hay = `${m.subject || ''} ${m.snippet || ''} ${m.text || ''}`;
        if (!ACTION_HINT.test(hay) && !/\?/.test(m.subject || '')) return;
        const ids = extractIds(hay);
        const urgent = /\b(urgent|asap|reject|overdue|immediately)\b/i.test(hay);
        items.push({
            n: idx + 1,
            priority: urgent ? 'urgent' : 'action',
            who: m.fromName || m.fromEmail,
            ids: ids.join(', '),
            date: when(m.date),
            summary: (m.subject || '').slice(0, 90),
            action: urgent ? 'Needs a prompt reply or follow-up' : 'Needs your attention',
            next: `Say "show #${idx + 1}" or "draft a reply to #${idx + 1}"`
        });
    });
    return { items: items.slice(0, 8), none: items.length === 0 };
}

function formatTriage(triage, messages, scanned) {
    const items = Array.isArray(triage && triage.items) ? triage.items : [];
    const lines = [`📬 *Inbox triage* — ${scanned} recent mail${scanned === 1 ? '' : 's'} checked`, ''];
    if (!items.length) {
        lines.push('Nothing looks like it needs action right now.');
        const preview = (messages || []).slice(0, 3).map((m, i) => `${i + 1}. ${m.fromName}: ${(m.subject || '').slice(0, 70)}`);
        if (preview.length) lines.push('', '*Latest*', ...preview);
        lines.push('', 'Say *check my mail* again later, or *show #1* to inspect one.');
        return clip(lines.join('\n'));
    }
    const urgent = items.filter(x => x.priority === 'urgent');
    const rest = items.filter(x => x.priority !== 'urgent');
    const block = (title, list) => {
        if (!list.length) return;
        lines.push(`*${title}*`);
        for (const it of list.slice(0, 6)) {
            const n = Number(it.n) || '';
            const who = it.who || 'Unknown';
            const ids = it.ids ? ` · ${it.ids}` : '';
            const date = it.date ? ` · ${it.date}` : '';
            lines.push(`${n}. *${who}*${ids}${date}`);
            if (it.summary) lines.push(`   ${String(it.summary).slice(0, 110)}`);
            if (it.action) lines.push(`   Action: ${String(it.action).slice(0, 110)}`);
            if (it.next) lines.push(`   Next: ${String(it.next).slice(0, 110)}`);
        }
        lines.push('');
    };
    block('Needs action now', urgent);
    block(urgent.length ? 'Also waiting' : 'Needs action', rest);
    lines.push('Say *show #1* to inspect, or *draft a reply to #1* to prepare a reply. Nothing is sent until you reply *Yes*.');
    return clip(lines.join('\n'));
}

function formatInspect(email, n) {
    const ids = extractIds(`${email.subject || ''} ${email.snippet || ''} ${email.text || ''}`);
    const lines = [
        `✉️ *Mail #${n}*`,
        `*From:* ${email.fromName || ''} <${email.fromEmail || ''}>`,
        `*Date:* ${when(email.date) || 'unknown'}`,
        `*Subject:* ${email.subject || '(no subject)'}`,
        ids.length ? `*IDs:* ${ids.join(', ')}` : '',
        '───────────',
        String(email.snippet || email.text || '').slice(0, 420) || '(no preview)',
        '───────────',
        `Say *draft a reply to #${n}* if you want a reply drafted. Nothing is sent until you reply *Yes*.`
    ];
    return clip(lines.filter(Boolean).join('\n'));
}

function clip(s) {
    const t = String(s || '').trim();
    return t.length <= MAX_REPLY_CHARS ? t : `${t.slice(0, MAX_REPLY_CHARS - 20).trim()}\n…`;
}

function looksLikeRawDump(s) {
    return /^(from|to|cc|bcc|subject|message-id|mime-version|content-type|dkim-signature|received):/im.test(s) ||
        /return-path:|x-gm-msgid|arc-seal:/i.test(s);
}

function createMailInbox(deps) {
    const generateAIReply = deps.generateAIReply;
    const chatHistory = deps.chatHistory || new Map();
    const fetchInbox = deps.fetchInbox || ((opts) => inboxService.fetchRecentInbox(opts));
    const mailAssistant = deps.mailAssistant;
    const ownerName = deps.ownerName || 'Roshan';
    const STATE_FILE = deps.stateFile || STATE_FILE_DEFAULT;
    const limit = deps.limit || inboxService.DEFAULT_LIMIT;

    let state = { last: {} };
    try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }; } catch (_) { /* first run */ }
    function save() {
        try {
            fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
            fs.writeFileSync(STATE_FILE, JSON.stringify(state));
        } catch (e) { console.warn('[INBOX] could not save state:', e.message); }
    }

    function readLast(key) {
        const row = state.last[key];
        if (!row || Date.now() - row.ts > TRIAGE_TTL_MS) {
            if (row) { delete state.last[key]; save(); }
            return null;
        }
        return row;
    }
    function getLast(sender) {
        return readLast(sender) || (sender !== OWNER_SURFACE_KEY ? readLast(OWNER_SURFACE_KEY) : null);
    }
    function putLast(sender, payload) {
        const row = { ...payload, ts: Date.now() };
        state.last[sender] = row;
        state.last[OWNER_SURFACE_KEY] = row;
        save();
    }
    function rememberSurfaced(messages, triage) {
        const list = Array.isArray(messages) ? messages : [];
        if (mailAssistant && mailAssistant.rememberInboxMails) mailAssistant.rememberInboxMails(OWNER_SURFACE_KEY, list);
        putLast(OWNER_SURFACE_KEY, { messages: list, triage: triage || { items: [] } });
    }

    function isFetchCommand(text) {
        const t = String(text || '').trim();
        if (!t || COMPOSE_RE.test(t)) return false;
        return FETCH_RE.test(t);
    }

    function resolveEmail(text, last) {
        if (!last || !Array.isArray(last.messages) || !last.messages.length) return null;
        const t = String(text || '');
        const num = (t.match(SHOW_RE) || t.match(REPLY_NUM_RE) || t.match(/#\s*(\d+)\b/) || [])[1];
        if (num) {
            const i = Number(num);
            if (i >= 1 && i <= last.messages.length) return { email: last.messages[i - 1], n: i };
        }
        const lower = t.toLowerCase();
        const hits = last.messages.map((m, i) => ({ m, i })).filter(({ m }) => {
            const name = String(m.fromName || '').toLowerCase();
            const subj = String(m.subject || '').toLowerCase();
            if (name && name.length > 2 && lower.includes(name)) return true;
            const first = name.split(/\s+/)[0];
            if (first && first.length > 2 && lower.includes(first) && /kyc|dispatch|reply|mail|email|thread/.test(lower)) return true;
            if (subj && subj.length > 8 && lower.includes(subj.slice(0, 24))) return true;
            return false;
        });
        if (hits.length === 1) return { email: hits[0].m, n: hits[0].i + 1 };
        if (hits.length > 1) {
            const kyc = hits.find(h => /kyc/i.test(`${h.m.subject} ${h.m.snippet}`) && /kyc/i.test(lower));
            if (kyc) return { email: kyc.m, n: kyc.i + 1 };
        }
        return null;
    }

    async function runTriage(sender, messages) {
        const compact = inboxService.compactForPrompt(messages);
        const prompt =
`You triage ${ownerName}'s recent Gmail inbox. He is an AWPL / direct-selling owner.

EMAILS (newest first, already truncated):
${compact || '(none)'}

Return ONLY valid JSON:
{"items":[{"n":1,"priority":"urgent|action|fyi","who":"","ids":"","date":"","summary":"","action":"","next":""}],"none":false}

Rules:
- Include only mails that need ${ownerName} to act: rejected/pending KYC, dispatch or order issues, ID correction or deactivation, people waiting on a reply, unpaid/urgent bills, or similar.
- Skip newsletters, promotions, FYI receipts with nothing to do, and social noise.
- n is the email number from the list above.
- who: the person's name. ids: DS ID, order/bill number, or other key IDs copied exactly. date: short date from the mail.
- summary: one short line. action: what is needed. next: one concrete next step.
- Keep every field short. Never copy raw headers or the full email body.
- If nothing needs action, return {"items":[],"none":true}.`;
        const key = `inbox:${sender}`;
        try {
            const raw = await generateAIReply(key, prompt, 'You are a precise inbox triage assistant. Return ONLY valid JSON.', 900);
            const parsed = parseJson(raw);
            if (parsed && Array.isArray(parsed.items)) {
                parsed.items = parsed.items
                    .map(it => ({ ...it, n: Number(it.n) }))
                    .filter(it => it.n >= 1 && it.n <= messages.length && it.priority !== 'fyi');
                return parsed;
            }
        } catch (e) {
            console.warn('[INBOX] triage AI failed:', e.message);
        } finally {
            chatHistory.delete(key);
        }
        return heuristicTriage(messages);
    }

    async function fetchAndTriage(msg, sender) {
        await msg.reply('📥 Checking your recent inbox…');
        let messages;
        try {
            messages = await fetchInbox({ limit });
        } catch (e) {
            console.error('[INBOX] fetch failed:', e.message);
            await msg.reply(`⚠️ I could not read the inbox: ${e.message || 'IMAP error'}. Check GMAIL_USER / GMAIL_APP_PASSWORD and that IMAP is enabled.`);
            return true;
        }
        messages = Array.isArray(messages) ? messages : [];
        if (mailAssistant && mailAssistant.rememberInboxMails) mailAssistant.rememberInboxMails(sender, messages);
        if (!messages.length) {
            putLast(sender, { messages: [], triage: { items: [] } });
            await msg.reply('📭 No recent Primary inbox mail turned up. Promotions and social mail are skipped.');
            return true;
        }
        const triage = await runTriage(sender, messages);
        putLast(sender, { messages, triage });
        const reply = formatTriage(triage, messages, messages.length);
        await msg.reply(looksLikeRawDump(reply) ? formatTriage(heuristicTriage(messages), messages, messages.length) : reply);
        return true;
    }

    // Returns true when handled. Non-owners never fetch mail: the call is ignored so nothing leaks.
    async function handle(msg, ctx) {
        const text = String(ctx.text || '').trim();
        const sender = ctx.sender;
        if (!ctx.isOwner) return false;
        if (!text) return false;

        const draftOpen = Boolean(mailAssistant && mailAssistant.getDraft && mailAssistant.getDraft(sender));
        if (draftOpen && /^(yes|yeah|yep|send|cancel|no)\b/i.test(text)) return false;

        if (isFetchCommand(text)) return fetchAndTriage(msg, sender);

        const last = getLast(sender);
        if (!last) return false;

        if (SHOW_RE.test(text) || (/^(?:show|open|read|inspect)\b/i.test(text) && resolveEmail(text, last))) {
            const hit = resolveEmail(text, last);
            if (!hit) {
                await msg.reply('👉 Which mail? Say *show #1* (use the number from the last triage).');
                return true;
            }
            await msg.reply(formatInspect(hit.email, hit.n));
            return true;
        }

        if (REPLY_NUM_RE.test(text) || (REPLY_ANY_RE.test(text) && resolveEmail(text, last))) {
            const hit = resolveEmail(text, last);
            if (!hit) {
                await msg.reply('👉 Which mail should I reply to? Say *draft a reply to #1* or name the person.');
                return true;
            }
            if (!mailAssistant || !mailAssistant.startInboxReply) {
                await msg.reply('⚠️ Reply drafting is unavailable right now.');
                return true;
            }
            return mailAssistant.startInboxReply(msg, { sender, text, inboxEmail: hit.email });
        }

        return false;
    }

    return { handle, isFetchCommand, getLast, rememberSurfaced, formatTriage, formatInspect, heuristicTriage, runTriage };
}

module.exports = {
    createMailInbox,
    formatTriage,
    formatInspect,
    heuristicTriage,
    extractIds,
    FETCH_RE
};
