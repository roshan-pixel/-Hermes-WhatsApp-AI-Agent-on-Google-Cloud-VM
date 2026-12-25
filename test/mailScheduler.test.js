// Morning brief filtering, incremental UID cursor, first-boot seeding, and scheduler helpers.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const inbox = require('../inboxService');
const { createMailInbox } = require('../mailInbox');
const {
    createMailScheduler,
    envFlag,
    parseHm,
    msUntilNextMorning,
    inMorningCatchupWindow,
    intervalMs,
    formatUpdate,
    ERROR_BACKOFF_MS
} = require('../mailScheduler');

function tmpDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'mail-sched-'));
}

function mail(partial) {
    return {
        uid: 1,
        fromName: 'Ranu Saini',
        fromEmail: 'ranu.saini@example.com',
        subject: 'KYC rejected for DS ID 8DCB54A2',
        snippet: 'Bank KYC was rejected. Please resubmit.',
        text: 'Bank KYC was rejected. Please resubmit.',
        date: new Date().toISOString(),
        labels: ['CATEGORY_PERSONAL'],
        to: ['sgarmy200@gmail.com'],
        cc: [],
        replyTo: [],
        ...partial
    };
}

test('scheduler helpers parse flags, times, and intervals', () => {
    const prev = process.env.GMAIL_UPDATES_ENABLED;
    process.env.GMAIL_UPDATES_ENABLED = 'false';
    assert.equal(envFlag('GMAIL_UPDATES_ENABLED', true), false);
    process.env.GMAIL_UPDATES_ENABLED = 'true';
    assert.equal(envFlag('GMAIL_UPDATES_ENABLED', false), true);
    if (prev == null) delete process.env.GMAIL_UPDATES_ENABLED;
    else process.env.GMAIL_UPDATES_ENABLED = prev;

    assert.deepEqual(parseHm('08:00'), { hour: 8, minute: 0, text: '08:00' });
    assert.equal(parseHm('bad').text, '08:00');
    assert.equal(intervalMs(2), 2 * 60 * 60 * 1000);
    assert.equal(intervalMs(0), 2 * 60 * 60 * 1000);

    const wait = msUntilNextMorning(new Date('2026-12-25T01:00:00.000Z'), '08:00'); // 06:30 IST
    assert.ok(wait > 60 * 60 * 1000 && wait < 3 * 60 * 60 * 1000);
});

test('important-mail filter keeps KYC and real people, drops promos and newsletters', () => {
    assert.equal(inbox.isImportantMail(mail()), true);
    assert.equal(inbox.isImportantMail(mail({
        fromName: 'Dispatch Desk',
        fromEmail: 'dispatch@example.com',
        subject: 'Urgent dispatch pending for order BW-1001',
        snippet: 'Please confirm the address'
    })), true);
    assert.equal(inbox.isImportantMail(mail({
        fromName: 'Deals',
        fromEmail: 'noreply@promo.example.com',
        subject: '50% off this weekend',
        snippet: 'Huge sale! Unsubscribe here.',
        labels: ['CATEGORY_PROMOTIONS']
    })), false);
    assert.equal(inbox.isImportantMail(mail({
        fromName: 'Weekly News',
        fromEmail: 'newsletter@example.com',
        subject: 'This week in gadgets',
        snippet: 'Read our roundup. Unsubscribe anytime.',
        labels: ['CATEGORY_UPDATES']
    })), false);
});

test('morning brief sends only important mail and stays quiet when nothing matters', async () => {
    const dir = tmpDir();
    const sent = [];
    const inboxBot = createMailInbox({
        chatHistory: new Map(),
        generateAIReply: async () => '{}',
        fetchInbox: async () => [],
        stateFile: path.join(dir, 'inbox-state.json')
    });
    const kyc = mail({ uid: 21 });
    const promo = mail({
        uid: 22,
        fromName: 'Deals',
        fromEmail: 'noreply@promo.example.com',
        subject: 'Weekend sale',
        snippet: 'Unsubscribe here',
        labels: ['CATEGORY_PROMOTIONS']
    });
    const sched = createMailScheduler({
        cursorFile: path.join(dir, 'inbox-cursor.json'),
        morningEnabled: true,
        updatesEnabled: false,
        fetchRecent: async () => [kyc, promo],
        generateAIReply: async () => JSON.stringify({
            items: [{ n: 1, priority: 'urgent', who: 'Ranu Saini', ids: '8DCB54A2', date: 'today', summary: 'KYC rejected', action: 'Resubmit documents', next: 'Reply to #1' }]
        }),
        sendOwner: async (chat, text) => { sent.push({ chat, text }); },
        mailInbox: inboxBot,
        log: { log() {}, warn() {} }
    });
    const first = await sched.runMorningBrief({ force: true });
    assert.equal(first.sent, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].chat, '257487752175866@lid');
    assert.match(sent[0].text, /Morning mail brief/);
    assert.match(sent[0].text, /Ranu Saini/);
    assert.match(sent[0].text, /8DCB54A2/);
    assert.doesNotMatch(sent[0].text, /Weekend sale|noreply@promo/);

    const replies = [];
    const handled = await inboxBot.handle({ reply: async (t) => replies.push(t) }, {
        sender: '257487752175866@lid',
        text: 'show #1',
        isOwner: true
    });
    assert.equal(handled, true);
    assert.match(replies.at(-1), /Ranu Saini/);

    const quiet = createMailScheduler({
        cursorFile: path.join(dir, 'inbox-cursor-quiet.json'),
        fetchRecent: async () => [promo],
        sendOwner: async () => { throw new Error('should stay quiet'); },
        log: { log() {}, warn() {} }
    });
    const none = await quiet.runMorningBrief({ force: true });
    assert.equal(none.sent, false);
    assert.equal(none.reason, 'quiet');
});

test('first boot seeds the UID cursor and does not flood old mail', async () => {
    const dir = tmpDir();
    const sent = [];
    let sinceSeen = null;
    const sched = createMailScheduler({
        cursorFile: path.join(dir, 'inbox-cursor.json'),
        morningEnabled: false,
        updatesEnabled: true,
        getLatestUid: async () => 40,
        fetchSinceUid: async (since) => {
            sinceSeen = since;
            return { messages: [mail({ uid: 41, subject: 'New KYC note' })], latestUid: 41, newUids: [41] };
        },
        sendOwner: async (chat, text) => { sent.push(text); },
        log: { log() {}, warn() {} }
    });
    await sched.seedIfNeeded();
    assert.equal(sched.getCursor().seeded, true);
    assert.equal(sched.getCursor().lastUid, 40);
    assert.equal(sent.length, 0);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'inbox-cursor.json'), 'utf8'));
    assert.equal(saved.lastUid, 40);

    const update = await sched.runUpdateCheck({ force: true });
    assert.equal(sinceSeen, 40);
    assert.equal(update.sent, true);
    assert.equal(sched.getCursor().lastUid, 41);
    assert.match(sent[0], /New KYC note/);
});

test('2-hour updates dedupe by UID and stay quiet when nothing new arrived', async () => {
    const dir = tmpDir();
    const sent = [];
    let calls = 0;
    const sched = createMailScheduler({
        cursorFile: path.join(dir, 'inbox-cursor.json'),
        morningEnabled: false,
        updatesEnabled: true,
        getLatestUid: async () => 10,
        fetchSinceUid: async (since) => {
            calls += 1;
            if (since >= 12) return { messages: [], latestUid: since, newUids: [] };
            return {
                messages: [mail({ uid: 11 }), mail({ uid: 12, fromName: 'Dispatch Desk', fromEmail: 'dispatch@example.com', subject: 'Dispatch pending BW-1001', snippet: 'Please confirm' })],
                latestUid: 12,
                newUids: [11, 12]
            };
        },
        sendOwner: async (_chat, text) => { sent.push(text); },
        log: { log() {}, warn() {} }
    });
    await sched.seedIfNeeded();
    const first = await sched.runUpdateCheck({ force: true });
    assert.equal(first.sent, true);
    assert.equal(first.messages.length, 2);
    assert.equal(sched.getCursor().lastUid, 12);
    const second = await sched.runUpdateCheck({ force: true });
    assert.equal(second.sent, false);
    assert.equal(second.reason, 'quiet');
    assert.equal(sent.length, 1);
    assert.equal(calls, 2);
});

test('fetchSinceUid and getLatestUid stay read-only', async () => {
    const recorded = { lock: null, storeCalled: false, search: [] };
    const fake = {
        mailbox: { uidNext: 15, uidValidity: 99n },
        connect: async () => {},
        logout: async () => {},
        on() { return this; },
        getMailboxLock: async (box, opts) => {
            recorded.lock = { box, opts };
            return { release() {} };
        },
        search: async (q) => {
            recorded.search.push(q);
            if (q.uid) return [13, 14];
            return [11, 12, 13, 14];
        },
        fetch: async function* (uids) {
            for (const uid of uids) {
                yield {
                    uid,
                    envelope: { from: [{ name: 'Ranu Saini', address: 'ranu.saini@example.com' }], to: [{ address: 'sgarmy200@gmail.com' }], subject: 'KYC update', date: new Date() },
                    source: Buffer.from('From: Ranu Saini <ranu.saini@example.com>\r\nSubject: KYC update\r\n\r\nPlease check KYC.\r\n'),
                    labels: new Set(['CATEGORY_PERSONAL']),
                    flags: new Set()
                };
            }
        },
        messageFlagsAdd: async () => { recorded.storeCalled = true; }
    };
    const latest = await inbox.getLatestUid({ user: 'sgarmy200@gmail.com', pass: 'x', createClient: () => fake });
    assert.equal(latest, 14);
    const got = await inbox.fetchSinceUid(12, { user: 'sgarmy200@gmail.com', pass: 'x', createClient: () => fake });
    assert.equal(recorded.lock.opts.readOnly, true);
    assert.equal(recorded.storeCalled, false);
    assert.deepEqual(got.newUids, [13, 14]);
    assert.equal(got.latestUid, 14);
    assert.equal(got.messages.length, 2);
    assert.equal(got.uidValidity, '99');
});

test('late-day boot waits for the next morning window instead of firing immediately', () => {
    const afternoon = new Date('2026-12-25T10:30:00.000Z'); // 16:00 IST
    assert.equal(inMorningCatchupWindow(afternoon, '08:00'), false);
    const wait = msUntilNextMorning(afternoon, '08:00');
    assert.ok(wait > 10 * 60 * 60 * 1000);
    const morning = new Date('2026-12-25T03:00:00.000Z'); // 08:30 IST
    assert.equal(inMorningCatchupWindow(morning, '08:00'), true);
    assert.equal(ERROR_BACKOFF_MS, 15 * 60 * 1000);
});

test('failed WhatsApp delivery does not persist lastMorningDate or lastUid', async () => {
    const dir = tmpDir();
    const cursorFile = path.join(dir, 'inbox-cursor.json');
    const kyc = mail({ uid: 21 });
    const morning = createMailScheduler({
        cursorFile,
        fetchRecent: async () => [kyc],
        generateAIReply: async () => JSON.stringify({
            items: [{ n: 1, priority: 'urgent', who: 'Ranu Saini', ids: '8DCB54A2', summary: 'KYC rejected', action: 'Resubmit', next: 'Reply' }]
        }),
        sendOwner: async () => { throw new Error('WhatsApp down'); },
        log: { log() {}, warn() {} }
    });
    await assert.rejects(() => morning.runMorningBrief({ force: true }), /WhatsApp down/);
    assert.equal(morning.getCursor().lastMorningDate || '', '');

    const updates = createMailScheduler({
        cursorFile: path.join(dir, 'upd-cursor.json'),
        getLatestUid: async () => 10,
        fetchSinceUid: async () => ({ messages: [mail({ uid: 11 })], latestUid: 11, newUids: [11] }),
        sendOwner: async () => { throw new Error('WhatsApp down'); },
        log: { log() {}, warn() {} }
    });
    await updates.seedIfNeeded();
    await assert.rejects(() => updates.runUpdateCheck({ force: true }), /WhatsApp down/);
    assert.equal(updates.getCursor().lastUid, 10);
});

test('quiet runs still persist cursor after confirming there is nothing to send', async () => {
    const dir = tmpDir();
    const sched = createMailScheduler({
        cursorFile: path.join(dir, 'inbox-cursor.json'),
        getLatestUid: async () => 5,
        fetchRecent: async () => [],
        fetchSinceUid: async () => ({ messages: [], latestUid: 5, newUids: [] }),
        sendOwner: async () => { throw new Error('should stay quiet'); },
        log: { log() {}, warn() {} }
    });
    const morning = await sched.runMorningBrief({ force: true });
    assert.equal(morning.reason, 'quiet');
    assert.ok(sched.getCursor().lastMorningDate);
    await sched.seedIfNeeded();
    const update = await sched.runUpdateCheck({ force: true });
    assert.equal(update.reason, 'quiet');
    assert.equal(sched.getCursor().lastUid, 5);
});

test('empty UID search is treated as no new mail and does not scan the whole mailbox', async () => {
    const recorded = { searches: [] };
    const fake = {
        mailbox: { uidNext: 20, uidValidity: 7 },
        connect: async () => {},
        logout: async () => {},
        on() { return this; },
        getMailboxLock: async () => ({ release() {} }),
        search: async (q) => {
            recorded.searches.push(q);
            if (q.uid) return [];
            recorded.fullScan = true;
            return [1, 2, 3, 19];
        },
        fetch: async function* () {},
        messageFlagsAdd: async () => {}
    };
    const got = await inbox.fetchSinceUid(19, { user: 'sgarmy200@gmail.com', pass: 'x', createClient: () => fake });
    assert.equal(got.messages.length, 0);
    assert.equal(got.latestUid, 19);
    assert.equal(recorded.fullScan, undefined);
    assert.equal(recorded.searches.some(q => q.all), false);
});

test('UID search errors fall back to a capped mailbox scan', async () => {
    const fake = {
        mailbox: { uidValidity: 3 },
        connect: async () => {},
        logout: async () => {},
        on() { return this; },
        getMailboxLock: async () => ({ release() {} }),
        search: async (q) => {
            if (q.uid) throw new Error('SEARCH failed');
            return Array.from({ length: 40 }, (_, i) => i + 1);
        },
        fetch: async function* (uids) {
            for (const uid of uids) {
                yield {
                    uid,
                    envelope: { from: [{ name: 'Ranu Saini', address: 'ranu.saini@example.com' }], subject: 'KYC', date: new Date() },
                    source: Buffer.from('From: Ranu Saini <ranu.saini@example.com>\r\nSubject: KYC\r\n\r\nPlease check.\r\n'),
                    labels: new Set(['CATEGORY_PERSONAL']),
                    flags: new Set()
                };
            }
        }
    };
    const got = await inbox.fetchSinceUid(0, { user: 'sgarmy200@gmail.com', pass: 'x', createClient: () => fake, maxUids: 30 });
    assert.equal(got.newUids.length, 30);
    assert.equal(got.latestUid, 30);
});

test('IMAP client error events are swallowed instead of crashing the process', async () => {
    const { EventEmitter } = require('events');
    const fake = new EventEmitter();
    fake.mailbox = { uidNext: 2, uidValidity: 1 };
    fake.connect = async () => {};
    fake.logout = async () => {};
    fake.getMailboxLock = async () => ({ release() {} });
    fake.search = async () => [];
    inbox.attachImapErrorHandler(fake);
    assert.doesNotThrow(() => fake.emit('error', new Error('socket hang up')));
    const latest = await inbox.getLatestUid({ user: 'sgarmy200@gmail.com', pass: 'x', createClient: () => fake });
    assert.equal(latest, 1);
});

test('UIDVALIDITY change re-seeds the cursor and stays quiet', async () => {
    const dir = tmpDir();
    const cursorFile = path.join(dir, 'inbox-cursor.json');
    fs.writeFileSync(cursorFile, JSON.stringify({ lastUid: 10, seeded: true, lastMorningDate: '', uidValidity: '1' }));
    const sent = [];
    const sched = createMailScheduler({
        cursorFile,
        getMailboxState: async () => ({ latestUid: 50, uidValidity: '2' }),
        fetchSinceUid: async () => ({ messages: [mail({ uid: 11 })], latestUid: 11, newUids: [11], uidValidity: '2' }),
        sendOwner: async (_c, text) => { sent.push(text); },
        log: { log() {}, warn() {} }
    });
    const result = await sched.runUpdateCheck({ force: true });
    assert.equal(result.sent, false);
    assert.equal(result.reason, 'uidvalidity');
    assert.equal(sched.getCursor().lastUid, 50);
    assert.equal(sched.getCursor().uidValidity, '2');
    assert.equal(sent.length, 0);
});

test('morning brief clears inbox:morning chat history', async () => {
    const dir = tmpDir();
    const chatHistory = new Map([['inbox:morning', [{ role: 'user', content: 'old' }]]]);
    const sched = createMailScheduler({
        cursorFile: path.join(dir, 'inbox-cursor.json'),
        chatHistory,
        fetchRecent: async () => [mail({ uid: 21 })],
        generateAIReply: async (key) => {
            chatHistory.set(key, [{ role: 'assistant', content: 'tmp' }]);
            return JSON.stringify({ items: [{ n: 1, priority: 'action', who: 'Ranu Saini', ids: '8DCB54A2', summary: 'KYC', action: 'Reply', next: 'Show #1' }] });
        },
        sendOwner: async () => {},
        log: { log() {}, warn() {} }
    });
    await sched.runMorningBrief({ force: true });
    assert.equal(chatHistory.has('inbox:morning'), false);
});

test('stop during an in-flight morning tick does not leave timers running', async () => {
    const dir = tmpDir();
    let release;
    const blocked = new Promise(resolve => { release = resolve; });
    const sched = createMailScheduler({
        cursorFile: path.join(dir, 'inbox-cursor.json'),
        morningEnabled: true,
        updatesEnabled: false,
        now: () => new Date('2026-12-25T03:00:00.000Z'), // 08:30 IST catch-up window
        getLatestUid: async () => 1,
        fetchRecent: async () => { await blocked; return []; },
        sendOwner: async () => {},
        log: { log() {}, warn() {} }
    });
    await sched.start();
    await new Promise(r => setTimeout(r, 20));
    const running = sched.runMorningBrief({ force: true });
    sched.stop();
    release();
    await running;
    assert.equal(sched.isStarted(), false);
    assert.equal(sched.timerCount(), 0);
});

test('scheduler start seeds cursor, arms timers, and stop clears them', async () => {
    const dir = tmpDir();
    const sched = createMailScheduler({
        cursorFile: path.join(dir, 'inbox-cursor.json'),
        morningEnabled: true,
        updatesEnabled: true,
        updateIntervalHours: 2,
        getLatestUid: async () => 7,
        sendOwner: async () => {},
        log: { log() {}, warn() {} }
    });
    await sched.start();
    assert.equal(sched.isStarted(), true);
    assert.ok(sched.timerCount() >= 1);
    assert.equal(sched.getCursor().lastUid, 7);
    sched.stop();
    assert.equal(sched.isStarted(), false);
    assert.equal(sched.timerCount(), 0);
});

test('update formatter stays compact and points at follow-ups', () => {
    const text = formatUpdate([mail(), mail({ uid: 2, fromName: 'Dispatch Desk', subject: 'Dispatch pending BW-1001' })]);
    assert.match(text, /New mail/);
    assert.match(text, /Ranu Saini/);
    assert.match(text, /draft a reply to #1/);
    assert.ok(text.length < 1400);
});
