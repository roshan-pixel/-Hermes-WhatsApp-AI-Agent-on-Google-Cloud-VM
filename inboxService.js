// Read-only Gmail inbox fetch over IMAP using the same App Password as SMTP.
// Never sends, deletes, archives, or marks mail as read: the mailbox is opened with EXAMINE
// (readOnly) and bodies are fetched with BODY.PEEK[]. Credentials come only from .env.
const { ImapFlow } = require('imapflow');

const GMAIL_USER = process.env.GMAIL_USER || 'sgarmy200@gmail.com';
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD || '';
const IMAP_HOST = process.env.GMAIL_IMAP_HOST || 'imap.gmail.com';
const IMAP_PORT = Number(process.env.GMAIL_IMAP_PORT || 993);
const DEFAULT_LIMIT = Math.min(30, Math.max(1, Number(process.env.GMAIL_INBOX_LIMIT || 25)));
const DEFAULT_QUERY = process.env.GMAIL_INBOX_QUERY || 'in:inbox category:primary';
const SOURCE_MAX_BYTES = 80 * 1024;
const BODY_KEEP = 1800;
const MAX_NEW_UIDS_PER_TICK = 30;

const MAILBOX_LOCK = { readOnly: true };
const FETCH_QUERY = {
    uid: true,
    flags: true,
    envelope: true,
    labels: true,
    source: { maxLength: SOURCE_MAX_BYTES }
};
const FETCH_OPTIONS = { uid: true };

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const NOISY_LABELS = new Set(['CATEGORY_PROMOTIONS', '\\CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', '\\CATEGORY_SOCIAL']);
const NOISY_FROM = /\b(noreply|no-reply|donotreply|do-not-reply|newsletter|mailer-daemon|notifications?@|promo|marketing)\b/i;
const ACTION_HINT = /\b(kyc|reject(?:ed|ion)?|dispatch|pending|urgent|asap|correction|deactivat|invoice|bill|order|please\s+(?:reply|confirm|approve|update)|waiting|action\s+required|id\s*card)\b/i;
const IMPORTANT_HINT = /\b(kyc|reject(?:ed|ion)?|approv(?:e|ed|al)|dispatch|pending|urgent|asap|correction|deactivat|invoice|bill|order|support|please\s+(?:reply|confirm|approve|update)|waiting|action\s+required|id\s*card|awpl|asclepius)\b/i;
const AUTOMATED_FROM = /\b(noreply|no-reply|donotreply|do-not-reply|notification|newsletter|mailer-daemon|updates@|news@|promo|marketing|calendar-notification|no\.reply)\b/i;

function creds() {
    const user = process.env.GMAIL_USER || GMAIL_USER;
    const pass = String(process.env.GMAIL_APP_PASSWORD || GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
    return { user, pass };
}

function decodeRfc2047(value) {
    return String(value || '').replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, (_, cs, enc, data) => {
        try {
            if (enc.toUpperCase() === 'B') return Buffer.from(data, 'base64').toString(charsetOf(cs));
            const qp = data.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
            return Buffer.from(qp, 'latin1').toString(charsetOf(cs));
        } catch (_) { return data; }
    });
}

function charsetOf(cs) {
    const c = String(cs || 'utf-8').toLowerCase().replace(/utf8/, 'utf-8');
    return ['utf-8', 'utf-16le', 'latin1', 'ascii', 'windows-1252'].includes(c) ? (c === 'windows-1252' ? 'latin1' : c) : 'utf-8';
}

function unfold(headers) {
    return String(headers || '').replace(/\r\n[ \t]+/g, ' ').replace(/\n[ \t]+/g, ' ');
}

function parseHeaderBlock(raw) {
    const headers = {};
    for (const line of unfold(raw).split(/\r?\n/)) {
        const i = line.indexOf(':');
        if (i < 1) continue;
        const k = line.slice(0, i).trim().toLowerCase();
        const v = decodeRfc2047(line.slice(i + 1).trim());
        headers[k] = headers[k] ? `${headers[k]}, ${v}` : v;
    }
    return headers;
}

function decodeTransfer(body, encoding) {
    const enc = String(encoding || '7bit').toLowerCase();
    const text = String(body || '');
    if (enc === 'base64') {
        try { return Buffer.from(text.replace(/\s+/g, ''), 'base64'); } catch (_) { return Buffer.from(text); }
    }
    if (enc === 'quoted-printable') {
        const qp = text.replace(/=\r?\n/g, '').replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
        return Buffer.from(qp, 'latin1');
    }
    return Buffer.from(text, 'utf8');
}

function contentTypeOf(headers) {
    const raw = headers['content-type'] || 'text/plain';
    const mime = (raw.split(';')[0] || 'text/plain').trim().toLowerCase();
    const bound = (raw.match(/boundary\s*=\s*"([^"]+)"/i) || raw.match(/boundary\s*=\s*([^;\s]+)/i) || [])[1] || '';
    const charset = (raw.match(/charset\s*=\s*"?([^";\s]+)"?/i) || [])[1] || 'utf-8';
    return { mime, boundary: bound.replace(/^"|"$/g, ''), charset };
}

function splitMultipart(body, boundary) {
    if (!boundary) return [];
    const parts = String(body || '').split(new RegExp(`(?:^|\\r?\\n)--${escapeRe(boundary)}(?:--)?[ \\t]*(?:\\r?\\n|$)`));
    return parts.map(p => p.replace(/^\r?\n/, '')).filter(p => p && p !== '--' && !/^--/.test(p));
}

function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function stripHtml(html) {
    return String(html || '')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}

function extractTextFromPart(rawPart) {
    const split = String(rawPart || '').split(/\r?\n\r?\n/);
    const headers = parseHeaderBlock(split.shift() || '');
    const body = split.join('\n\n');
    const { mime, boundary, charset } = contentTypeOf(headers);
    if (mime.startsWith('multipart/')) {
        const kids = splitMultipart(body, boundary).map(extractTextFromPart);
        const plain = kids.find(k => k.kind === 'plain' && k.text);
        const html = kids.find(k => k.kind === 'html' && k.text);
        return plain || html || { kind: 'plain', text: kids.map(k => k.text).filter(Boolean).join('\n') };
    }
    const decoded = decodeTransfer(body, headers['content-transfer-encoding']);
    let text = '';
    try { text = decoded.toString(charsetOf(charset)); } catch (_) { text = decoded.toString('utf8'); }
    if (mime === 'text/html') return { kind: 'html', text: stripHtml(text) };
    if (mime === 'text/plain' || mime.startsWith('text/')) return { kind: 'plain', text: text.trim() };
    return { kind: 'other', text: '' };
}

function parseRawMessage(source) {
    const raw = Buffer.isBuffer(source) ? source.toString('utf8') : String(source || '');
    const idx = raw.search(/\r?\n\r?\n/);
    const headerRaw = idx >= 0 ? raw.slice(0, idx) : raw;
    const bodyRaw = idx >= 0 ? raw.slice(idx).replace(/^\r?\n\r?\n/, '') : '';
    const headers = parseHeaderBlock(headerRaw);
    const extracted = extractTextFromPart(`${headerRaw}\n\n${bodyRaw}`);
    return {
        headers,
        text: String(extracted.text || '').replace(/\u0000/g, '').trim(),
        from: headers.from || '',
        to: headers.to || '',
        cc: headers.cc || '',
        replyTo: headers['reply-to'] || '',
        subject: headers.subject || '',
        date: headers.date || '',
        messageId: headers['message-id'] || '',
        inReplyTo: headers['in-reply-to'] || ''
    };
}

function addrsIn(s) {
    return [...new Set((String(s || '').match(EMAIL_RE) || []).map(a => a.toLowerCase()))];
}

function displayName(fromHeader, envelopeFrom) {
    const env = Array.isArray(envelopeFrom) && envelopeFrom[0];
    if (env && env.name) return decodeRfc2047(env.name);
    const m = String(fromHeader || '').match(/^"?([^"<]+)"?\s*</);
    if (m) return m[1].trim();
    const addr = (addrsIn(fromHeader)[0] || (env && env.address) || '').trim();
    return addr ? addr.split('@')[0] : 'Unknown';
}

function envelopeAddrs(list) {
    return (Array.isArray(list) ? list : []).map(x => String(x.address || '').toLowerCase()).filter(Boolean);
}

function labelList(labels) {
    if (!labels) return [];
    if (labels instanceof Set) return [...labels];
    if (Array.isArray(labels)) return labels.map(String);
    return [];
}

function isNoisy(msg) {
    const labels = labelList(msg.labels).map(l => String(l).toUpperCase());
    if (labels.some(l => NOISY_LABELS.has(l) || /PROMOTION|SOCIAL/.test(l))) return true;
    const hay = `${msg.from || ''} ${msg.fromEmail || ''} ${msg.subject || ''}`;
    if (NOISY_FROM.test(hay) && !ACTION_HINT.test(`${msg.subject || ''} ${msg.snippet || ''}`)) return true;
    if (/\bunsubscribe\b/i.test(msg.snippet || '') && !ACTION_HINT.test(msg.subject || '')) return true;
    return false;
}

function isImportantMail(msg) {
    if (!msg || isNoisy(msg) || msg.mine) return false;
    const hay = `${msg.subject || ''} ${msg.snippet || ''} ${msg.text || ''}`;
    if (IMPORTANT_HINT.test(hay)) return true;
    const from = `${msg.fromName || ''} ${msg.fromEmail || ''} ${msg.from || ''}`;
    if (AUTOMATED_FROM.test(from) || NOISY_FROM.test(from)) return false;
    // Real people writing in, even without a KYC/dispatch keyword.
    return Boolean((msg.fromName && String(msg.fromName).trim().length > 1) || (msg.fromEmail && msg.fromEmail.includes('@')));
}

function snippetOf(text, n = 420) {
    return String(text || '').replace(/\s+/g, ' ').trim().slice(0, n);
}

function normalizeFetched(imapMsg, selfEmail) {
    const parsed = imapMsg.source ? parseRawMessage(imapMsg.source) : { headers: {}, text: '' };
    const env = imapMsg.envelope || {};
    const fromEmail = (envelopeAddrs(env.from)[0] || addrsIn(parsed.from)[0] || '').toLowerCase();
    const to = envelopeAddrs(env.to).length ? envelopeAddrs(env.to) : addrsIn(parsed.to);
    const cc = envelopeAddrs(env.cc).length ? envelopeAddrs(env.cc) : addrsIn(parsed.cc);
    const replyTo = envelopeAddrs(env.replyTo).length ? envelopeAddrs(env.replyTo) : addrsIn(parsed.replyTo);
    const subject = decodeRfc2047(env.subject || parsed.subject || '(no subject)');
    const date = env.date ? new Date(env.date) : (parsed.date ? new Date(parsed.date) : null);
    const text = String(parsed.text || '').slice(0, BODY_KEEP);
    const self = String(selfEmail || '').toLowerCase();
    return {
        uid: imapMsg.uid,
        messageId: env.messageId || parsed.messageId || '',
        fromName: displayName(parsed.from, env.from),
        fromEmail,
        from: parsed.from || (fromEmail ? `${displayName(parsed.from, env.from)} <${fromEmail}>` : ''),
        to,
        cc,
        replyTo,
        subject,
        date: date && !isNaN(date.getTime()) ? date.toISOString() : '',
        snippet: snippetOf(text),
        text,
        labels: labelList(imapMsg.labels),
        flags: imapMsg.flags ? [...imapMsg.flags] : [],
        mine: Boolean(self && fromEmail === self)
    };
}

function attachImapErrorHandler(client) {
    if (!client || typeof client.on !== 'function' || client._hermesImapErrorHooked) return client;
    client._hermesImapErrorHooked = true;
    client.on('error', (err) => console.warn('[INBOX] IMAP error:', err && err.message ? err.message : err));
    return client;
}

function mailboxUidValidity(client) {
    const v = client && client.mailbox && client.mailbox.uidValidity;
    return v == null ? null : String(v);
}

function createImapClient({ user, pass } = creds()) {
    if (!pass) throw new Error('GMAIL_APP_PASSWORD is not set in .env');
    return attachImapErrorHandler(new ImapFlow({
        host: IMAP_HOST,
        port: IMAP_PORT,
        secure: true,
        auth: { user, pass },
        logger: false,
        emitLogs: false
    }));
}

async function withReadOnlyInbox(opts, fn) {
    const { user, pass } = { ...creds(), ...opts };
    if (!pass) throw new Error('GMAIL_APP_PASSWORD is not set in .env');
    const createClient = opts.createClient || createImapClient;
    const client = attachImapErrorHandler(createClient({ user, pass }));
    await client.connect();
    const lock = await client.getMailboxLock('INBOX', MAILBOX_LOCK);
    try {
        return await fn(client, user);
    } finally {
        try { lock.release(); } catch (_) { /* ignore */ }
        try { await client.logout(); } catch (_) { try { client.close(); } catch (__) { /* ignore */ } }
    }
}

async function listInboxUids(client) {
    let uids = [];
    try { uids = await client.search({ all: true }, { uid: true }) || []; } catch (_) { uids = []; }
    return [...uids].map(Number).filter(n => n > 0).sort((a, b) => a - b);
}

async function getLatestUid(opts = {}) {
    const state = await getMailboxState(opts);
    return state.latestUid;
}

async function getMailboxState(opts = {}) {
    return withReadOnlyInbox(opts, async (client) => {
        const next = client.mailbox && Number(client.mailbox.uidNext);
        let latestUid = 0;
        if (next > 1) latestUid = next - 1;
        else {
            const uids = await listInboxUids(client);
            latestUid = uids.length ? uids[uids.length - 1] : 0;
        }
        return { latestUid, uidValidity: mailboxUidValidity(client) };
    });
}

async function fetchUidList(client, user, uids) {
    if (!uids.length) return [];
    const out = [];
    for await (const msg of client.fetch(uids, FETCH_QUERY, FETCH_OPTIONS)) {
        out.push(normalizeFetched(msg, user));
    }
    return out;
}

/**
 * Fetch messages with UID greater than sinceUid. Read-only; advances nothing on the server.
 * @returns {Promise<{messages: Array, latestUid: number, newUids: number[]}>}
 */
async function fetchSinceUid(sinceUid, opts = {}) {
    const since = Math.max(0, Number(sinceUid) || 0);
    const cap = Math.max(1, Number(opts.maxUids || MAX_NEW_UIDS_PER_TICK));
    return withReadOnlyInbox(opts, async (client, user) => {
        let uids = [];
        let searchFailed = false;
        try {
            uids = await client.search({ uid: `${since + 1}:*` }, { uid: true }) || [];
        } catch (e) {
            searchFailed = true;
            console.warn('[INBOX] UID range search failed:', e && e.message);
        }
        // Empty result means zero new mail. Fall back to a full UID scan only if SEARCH threw.
        if (searchFailed) {
            const all = await listInboxUids(client);
            uids = all.filter(u => u > since);
        }
        uids = [...uids].map(Number).filter(u => u > since).sort((a, b) => a - b);
        const capped = uids.slice(0, cap);
        const latestUid = capped.length ? capped[capped.length - 1] : since;
        const fetched = await fetchUidList(client, user, capped);
        fetched.sort((a, b) => String(b.date).localeCompare(String(a.date)) || (b.uid - a.uid));
        return { messages: fetched, latestUid, newUids: capped, uidValidity: mailboxUidValidity(client) };
    });
}

async function searchUids(client, query, limit) {
    let uids = [];
    try {
        uids = await client.search({ gmailraw: query }, { uid: true }) || [];
    } catch (e) {
        console.warn('[INBOX] Gmail primary search failed, falling back to INBOX:', e.message);
        uids = [];
    }
    if (!uids.length) {
        try { uids = await client.search({ all: true }, { uid: true }) || []; } catch (_) { uids = []; }
    }
    uids = [...uids].map(Number).filter(n => n > 0).sort((a, b) => a - b);
    return uids.slice(-Math.max(limit * 2, limit));
}

/**
 * Fetch recent inbox messages without changing flags or mailbox state.
 * @returns {Promise<Array>}
 */
async function fetchRecentInbox(opts = {}) {
    const limit = Math.min(30, Math.max(1, Number(opts.limit || DEFAULT_LIMIT)));
    const query = opts.query || DEFAULT_QUERY;
    return withReadOnlyInbox(opts, async (client, user) => {
        const uids = await searchUids(client, query, limit);
        if (!uids.length) return [];
        const out = [];
        for await (const msg of client.fetch(uids, FETCH_QUERY, FETCH_OPTIONS)) {
            out.push(normalizeFetched(msg, user));
        }
        const kept = out.filter(m => !isNoisy(m));
        kept.sort((a, b) => String(b.date).localeCompare(String(a.date)) || (b.uid - a.uid));
        return kept.slice(0, limit);
    });
}

function compactForPrompt(messages) {
    return (messages || []).map((m, i) => {
        const when = m.date ? new Date(m.date).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
        return `#${i + 1} | ${when} | From: ${m.fromName} <${m.fromEmail}> | Subj: ${m.subject}\n${snippetOf(m.snippet || m.text, 380)}`;
    }).join('\n\n');
}

module.exports = {
    fetchRecentInbox,
    fetchSinceUid,
    getLatestUid,
    getMailboxState,
    attachImapErrorHandler,
    MAX_NEW_UIDS_PER_TICK,
    parseRawMessage,
    normalizeFetched,
    isNoisy,
    isImportantMail,
    compactForPrompt,
    snippetOf,
    addrsIn,
    createImapClient,
    MAILBOX_LOCK,
    FETCH_QUERY,
    FETCH_OPTIONS,
    DEFAULT_LIMIT,
    DEFAULT_QUERY,
    GMAIL_USER
};
