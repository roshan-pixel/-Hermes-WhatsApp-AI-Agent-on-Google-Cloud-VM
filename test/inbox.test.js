// Inbox parsing, filtering, triage formatting, owner-only gating, and draft handoff.
// Run: node --test "test/**/*.test.js"
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const inbox = require('../inboxService');
const { createMailInbox, formatTriage, formatInspect, heuristicTriage, extractIds } = require('../mailInbox');

function freshMail() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-inbox-'));
    fs.copyFileSync(path.join(__dirname, '..', 'mailAssistant.js'), path.join(dir, 'mailAssistant.js'));
    return { dir, mod: require(path.join(dir, 'mailAssistant.js')) };
}

const KYC_RAW = [
    'From: Ranu Saini <ranu.saini@example.com>',
    'To: Roshan <sgarmy200@gmail.com>',
    'Cc: kyc@asclepiuswellness.com',
    'Subject: KYC rejected for DS ID 8DCB54A2',
    'Date: Tue, 21 Oct 2026 10:15:00 +0530',
    'Message-ID: <kyc-8dcb54a2@example.com>',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Dear Roshan,',
    'The bank KYC for DS ID 8DCB54A2 was rejected because the PAN name does not match.',
    'Please resubmit the documents.',
    'Regards,',
    'Ranu Saini'
].join('\r\n');

const HTML_RAW = [
    'From: Dispatch Desk <dispatch@example.com>',
    'To: sgarmy200@gmail.com',
    'Subject: =?UTF-8?B?VXJnZW50IGRpc3BhdGNoIHBlbmRpbmcgZm9yIG9yZGVyIEJXLTEwMDE=?=',
    'Date: Wed, 22 Oct 2026 09:00:00 +0530',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Order BW-1001 is pending dispatch. Please confirm the address=2E',
    '--b1',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<html><body><p>Order <b>BW-1001</b> is pending.</p></body></html>',
    '--b1--',
    ''
].join('\r\n');

const PROMO_RAW = [
    'From: Deals <noreply@promo.example.com>',
    'To: sgarmy200@gmail.com',
    'Subject: 50% off this weekend',
    'Date: Wed, 22 Oct 2026 08:00:00 +0530',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Huge sale! Unsubscribe here.'
].join('\r\n');

function kycMsg() {
    return inbox.normalizeFetched({
        uid: 11,
        envelope: {
            from: [{ name: 'Ranu Saini', address: 'ranu.saini@example.com' }],
            to: [{ address: 'sgarmy200@gmail.com' }],
            cc: [{ address: 'kyc@asclepiuswellness.com' }],
            subject: 'KYC rejected for DS ID 8DCB54A2',
            date: new Date('2026-10-21T04:45:00.000Z'),
            messageId: '<kyc-8dcb54a2@example.com>'
        },
        source: Buffer.from(KYC_RAW),
        labels: new Set(['\\\\Inbox', 'CATEGORY_PERSONAL']),
        flags: new Set()
    }, 'sgarmy200@gmail.com');
}

function dispatchMsg() {
    return inbox.normalizeFetched({
        uid: 12,
        envelope: {
            from: [{ name: 'Dispatch Desk', address: 'dispatch@example.com' }],
            to: [{ address: 'sgarmy200@gmail.com' }],
            subject: 'Urgent dispatch pending for order BW-1001',
            date: new Date('2026-10-22T03:30:00.000Z')
        },
        source: Buffer.from(HTML_RAW),
        labels: new Set(['CATEGORY_PERSONAL']),
        flags: new Set(['\\\\Seen'])
    }, 'sgarmy200@gmail.com');
}

function promoMsg() {
    return inbox.normalizeFetched({
        uid: 13,
        envelope: {
            from: [{ name: 'Deals', address: 'noreply@promo.example.com' }],
            to: [{ address: 'sgarmy200@gmail.com' }],
            subject: '50% off this weekend',
            date: new Date('2026-10-22T02:30:00.000Z')
        },
        source: Buffer.from(PROMO_RAW),
        labels: new Set(['CATEGORY_PROMOTIONS']),
        flags: new Set()
    }, 'sgarmy200@gmail.com');
}

test('plain KYC mail is parsed without keeping raw headers in the snippet', () => {
    const parsed = inbox.parseRawMessage(KYC_RAW);
    assert.match(parsed.subject, /KYC rejected/);
    assert.match(parsed.text, /DS ID 8DCB54A2/);
    assert.doesNotMatch(parsed.text, /^From:/m);
    const msg = kycMsg();
    assert.equal(msg.fromEmail, 'ranu.saini@example.com');
    assert.equal(msg.fromName, 'Ranu Saini');
    assert.ok(msg.cc.includes('kyc@asclepiuswellness.com'));
    assert.match(msg.snippet, /PAN name does not match/);
    assert.ok(msg.snippet.length <= 420);
});

test('multipart quoted-printable mail prefers the plain part and decodes the subject', () => {
    const parsed = inbox.parseRawMessage(HTML_RAW);
    assert.match(parsed.subject, /Urgent dispatch pending/);
    assert.match(parsed.text, /Order BW-1001 is pending dispatch/);
    assert.doesNotMatch(parsed.text, /<html>/i);
    const msg = dispatchMsg();
    assert.match(msg.subject, /BW-1001/);
    assert.match(msg.snippet, /pending dispatch/);
});

test('promotions and social noise are filtered out', () => {
    assert.equal(inbox.isNoisy(promoMsg()), true);
    assert.equal(inbox.isNoisy(kycMsg()), false);
    assert.equal(inbox.isNoisy(dispatchMsg()), false);
});

test('IMAP fetch is read-only, uses BODY.PEEK source, and never stores flags', async () => {
    const recorded = { lock: null, fetchQuery: null, fetchOpts: null, storeCalled: false, search: null };
    const fake = {
        connect: async () => {},
        logout: async () => {},
        getMailboxLock: async (box, opts) => {
            recorded.lock = { box, opts };
            return { release() {} };
        },
        search: async (q) => { recorded.search = q; return [11, 12, 13]; },
        fetch: async function* (range, query, opts) {
            recorded.fetchQuery = query;
            recorded.fetchOpts = opts;
            recorded.range = range;
            yield { uid: 11, envelope: { from: [{ name: 'Ranu Saini', address: 'ranu.saini@example.com' }], to: [{ address: 'sgarmy200@gmail.com' }], subject: 'KYC rejected for DS ID 8DCB54A2', date: new Date('2026-10-21T04:45:00Z') }, source: Buffer.from(KYC_RAW), labels: new Set(['CATEGORY_PERSONAL']), flags: new Set() };
            yield { uid: 13, envelope: { from: [{ name: 'Deals', address: 'noreply@promo.example.com' }], to: [{ address: 'sgarmy200@gmail.com' }], subject: '50% off', date: new Date() }, source: Buffer.from(PROMO_RAW), labels: new Set(['CATEGORY_PROMOTIONS']), flags: new Set() };
        },
        messageFlagsAdd: async () => { recorded.storeCalled = true; },
        messageDelete: async () => { recorded.storeCalled = true; }
    };
    const list = await inbox.fetchRecentInbox({
        user: 'sgarmy200@gmail.com',
        pass: 'app-password',
        limit: 25,
        createClient: () => fake
    });
    assert.equal(recorded.lock.box, 'INBOX');
    assert.equal(recorded.lock.opts.readOnly, true);
    assert.equal(inbox.MAILBOX_LOCK.readOnly, true);
    assert.ok(recorded.fetchQuery.source, 'full source is requested');
    assert.equal(recorded.fetchOpts.uid, true);
    assert.equal(recorded.storeCalled, false);
    assert.equal(recorded.search.gmailraw.includes('category:primary'), true);
    assert.equal(list.length, 1);
    assert.equal(list[0].fromEmail, 'ranu.saini@example.com');
});

test('triage formatting names the person, DS ID and next step, and stays compact', () => {
    const messages = [kycMsg(), dispatchMsg()];
    const text = formatTriage({
        items: [
            { n: 1, priority: 'urgent', who: 'Ranu Saini', ids: 'DS ID 8DCB54A2', date: '21 Oct', summary: 'Bank KYC rejected', action: 'Resubmit matching PAN/bank proof', next: 'Draft a reply to #1' },
            { n: 2, priority: 'action', who: 'Dispatch Desk', ids: 'BW-1001', date: '22 Oct', summary: 'Dispatch pending', action: 'Confirm the address', next: 'Show #2' }
        ]
    }, messages, 2);
    assert.match(text, /Ranu Saini/);
    assert.match(text, /8DCB54A2/);
    assert.match(text, /BW-1001/);
    assert.match(text, /draft a reply to #1/i);
    assert.doesNotMatch(text, /DKIM-Signature|Message-ID:|MIME-Version/i);
    assert.ok(text.length < 1400);
    const inspect = formatInspect(messages[0], 1);
    assert.match(inspect, /Ranu Saini/);
    assert.match(inspect, /8DCB54A2/);
    assert.doesNotMatch(inspect, /Received:|Return-Path:/i);
    assert.ok(inspect.length < 900);
});

test('heuristic triage flags KYC and dispatch mail', () => {
    const t = heuristicTriage([kycMsg(), dispatchMsg()]);
    assert.equal(t.none, false);
    assert.ok(t.items.some(i => /Ranu Saini/.test(i.who) && /8DCB54A2/.test(i.ids + i.summary)));
    assert.ok(t.items.some(i => /Dispatch/.test(i.who)));
});

test('ID extraction keeps DS/order IDs and ignores ordinary English words', () => {
    const ids = extractIds('APPROVAL REQUEST AADHAAR GREETINGS for DS ID 8DCB54A2 and order BW-1001');
    assert.ok(ids.includes('8DCB54A2'));
    assert.ok(ids.includes('BW-1001'));
    assert.equal(ids.some(id => /^(APPROVAL|REQUEST|AADHAAR|GREETINGS)$/.test(id)), false);
});

function setupInbox({ isOwner = true, fetchFails = false, planReplies } = {}) {
    const { dir, mod } = freshMail();
    const chatHistory = new Map();
    const sent = [];
    const fetched = [];
    const queue = [...(planReplies || [])];
    const mail = mod.createMailAssistant({
        chatHistory,
        generateAIReply: async (key, prompt) => { chatHistory.set(key, []); return JSON.stringify(queue.shift() || { intent: 'unrelated' }); },
        sendEmail: async (opts) => { sent.push(opts); return { messageId: '<id@test>' }; },
        fetchFile: async () => ({ buffer: Buffer.from('x'), contentType: 'image/jpeg' }),
        fromAddress: 'sgarmy200@gmail.com',
        ownerName: 'Roshan'
    });
    const inboxBot = createMailInbox({
        chatHistory,
        generateAIReply: async () => JSON.stringify({
            items: [{ n: 1, priority: 'urgent', who: 'Ranu Saini', ids: 'DS ID 8DCB54A2', date: '21 Oct', summary: 'Bank KYC rejected', action: 'Resubmit KYC documents', next: 'Reply to Ranu Saini' }]
        }),
        fetchInbox: async () => {
            fetched.push(true);
            if (fetchFails) throw new Error('IMAP down');
            return [kycMsg(), dispatchMsg()];
        },
        mailAssistant: mail,
        stateFile: path.join(dir, 'inbox-state.json'),
        ownerName: 'Roshan'
    });
    const replies = [];
    const msg = { reply: async (t) => { replies.push(t); } };
    const sayInbox = (text, owner = isOwner) => inboxBot.handle(msg, { sender: 'own@lid', text, quotedBody: '', isOwner: owner });
    const sayMail = (text) => mail.handle(msg, { sender: 'own@lid', text, quotedBody: '' });
    return { mail, inboxBot, sayInbox, sayMail, replies, sent, fetched, dir };
}

test('owner-only gating: a non-owner never triggers an inbox fetch', async () => {
    const t = setupInbox({ isOwner: false });
    assert.equal(await t.sayInbox('check my mail', false), false);
    assert.equal(await t.sayInbox('/inbox', false), false);
    assert.equal(await t.sayInbox('what mails need action', false), false);
    assert.equal(t.fetched.length, 0);
    assert.equal(t.replies.length, 0);
});

test('owner can fetch and triage recent mail from natural WhatsApp phrasing', async () => {
    const t = setupInbox();
    assert.equal(t.inboxBot.isFetchCommand('check my mail'), true);
    assert.equal(t.inboxBot.isFetchCommand('fetch my emails'), true);
    assert.equal(t.inboxBot.isFetchCommand('what mails need action'), true);
    assert.equal(t.inboxBot.isFetchCommand('any new KYC/dispatch emails'), true);
    assert.equal(t.inboxBot.isFetchCommand('/mail'), true);
    assert.equal(t.inboxBot.isFetchCommand('/inbox'), true);
    assert.equal(t.inboxBot.isFetchCommand('make a mail to a@b.com about kyc'), false);

    assert.equal(await t.sayInbox('check my mail'), true);
    assert.equal(t.fetched.length, 1);
    const triage = t.replies.at(-1);
    assert.match(triage, /Ranu Saini/);
    assert.match(triage, /8DCB54A2/);
    assert.match(triage, /Inbox triage/);
    assert.doesNotMatch(triage, /MIME-Version|DKIM-Signature|Content-Type:/i);

    assert.equal(await t.sayInbox('show #1'), true);
    assert.match(t.replies.at(-1), /Mail #1/);
    assert.match(t.replies.at(-1), /ranu\.saini@example\.com/);
    assert.doesNotMatch(t.replies.at(-1), /Please resubmit the documents[\s\S]{500,}/);
});

test('draft a reply to #1 hands off to mailAssistant and still needs Yes', async () => {
    const t = setupInbox({
        planReplies: [{
            intent: 'compose',
            to: ['ranu.saini@example.com'],
            cc: ['kyc@asclepiuswellness.com'],
            subject: 'Re: KYC rejected for DS ID 8DCB54A2',
            body: 'Dear Ranu Saini,\nI will resubmit the KYC documents for DS ID 8DCB54A2.\nBest regards,\nRoshan',
            attachments: [],
            note: 'Reply drafted'
        }]
    });
    await t.sayInbox('/inbox');
    assert.equal(await t.sayInbox('draft a reply to #1'), true);
    const card = t.replies.at(-1);
    assert.match(card, /Mail ready/);
    assert.match(card, /ranu\.saini@example\.com/);
    assert.match(card, /Re: KYC rejected/);
    assert.match(card, /Reply \*Yes\* to send/);
    assert.equal(t.sent.length, 0, 'preview must not send');
    assert.ok(t.mail.getDraft('own@lid'));

    assert.equal(await t.sayInbox('Yes'), false, 'Yes is left for mailAssistant while a draft is open');
    assert.equal(await t.sayMail('Yes'), true);
    assert.equal(t.sent.length, 1);
    assert.equal(t.sent[0].to, 'ranu.saini@example.com');
    assert.match(t.sent[0].subject, /^Re:/);
    assert.match(t.replies.at(-1), /Mail sent/);
});

test('reply to a named KYC sender also opens the draft card', async () => {
    const t = setupInbox({
        planReplies: [{
            intent: 'compose',
            to: ['ranu.saini@example.com'],
            subject: 'KYC rejected for DS ID 8DCB54A2',
            body: 'Dear Ranu,\nPlease share the exact mismatch.\nBest regards,\nRoshan',
            attachments: [],
            note: 'Drafted'
        }]
    });
    await t.sayInbox('what mails need action');
    assert.equal(await t.sayInbox("reply to Ranu Saini's KYC mail"), true);
    assert.match(t.replies.at(-1), /Mail ready/);
    assert.match(t.replies.at(-1), /\*To:\* ranu\.saini@example\.com/);
    assert.match(t.replies.at(-1), /\*Subject:\* Re: KYC rejected/);
    assert.equal(t.sent.length, 0);
});

test('ordinary chat after triage is left alone', async () => {
    const t = setupInbox();
    await t.sayInbox('/inbox');
    assert.equal(await t.sayInbox('what time is it'), false);
});
