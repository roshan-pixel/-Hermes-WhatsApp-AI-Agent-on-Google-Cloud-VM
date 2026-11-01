// jvvnl.js â€” anonymous Bijli Mitra (JVVNL) bill fetcher for Hermes WhatsApp agent.
// Flow: /jvvnl -> pick SDO (7 digits) -> last 5-6 digits of K -> bill PDF -> COS short link.
// Read-only public endpoints, no credentials. Authorized-engagement use only.
'use strict';
const crypto = require('crypto');
const https = require('https');
// fetch() needs Node >= 18 â€” minimal https fallback for older runtimes
const _fetch = (typeof fetch === 'function')
  ? fetch
  : ((url, opts = {}) => new Promise((resolve, reject) => {
      const req = https.request(new URL(url), { method: 'GET', headers: opts.headers || {} }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const b = Buffer.concat(chunks);
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            headers: new Map(Object.entries(res.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(',') : v])),
            text: async () => b.toString('utf8'),
            arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length),
          });
        });
      });
      req.on('error', reject);
      req.end();
    }));
require('./jvvnl-hashids'); // sets globalThis.Hashids (verified: 210474047291 <-> QlK5alGg)
const SALT = '9vZkqYw1QhX3lB2z+7tHhA6pWm9rJcF0yDqzXnVb5gU=';
const KEY = Buffer.from('1234567890abcdef');
const IV = Buffer.from('1234567890123456');
const LOOKUP = 'https://bijlimitra.com/accountdetailsByKno/';
const BILL = 'https://api-jvvnl.bijliprabandh.com/billPrintByAccountNoFromNcms/download';
const MONTHS = ['202610', '202609', '202608'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
const LIVE = new Set(require('./sdo_live_final.json').live_sdos);
const TTL = 10 * 60 * 1000;
const RATE = new Map(); // sender -> last fetch ts (1 bill / 60 s / sender)

const H = new globalThis.Hashids(SALT, 8);
const sessions = new Map(); // sender -> { stage: 'sdo'|'serial', sdo, ts }

function encP(s) {
  const c = crypto.createCipheriv('aes-128-cbc', KEY, IV);
  return Buffer.concat([c.update(Buffer.from(s, 'utf8')), c.final()]).toString('base64');
}
function alive(sender) {
  const s = sessions.get(sender);
  if (!s) return false;
  if (Date.now() - s.ts > TTL) { sessions.delete(sender); return false; }
  s.ts = Date.now();
  return true;
}
function sdoList() {
  const a = [...LIVE].sort();
  const lines = [];
  for (let i = 0; i < a.length; i += 8) lines.push(a.slice(i, i + 8).join('  '));
  return lines.join('\n');
}
async function lookupAccno(k) {
  const r = await _fetch(LOOKUP + H.encode(parseInt(k, 10)), {
    headers: { 'User-Agent': UA, 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
  });
  const t = (await r.text()).trim();
  if (!r.ok) throw new Error('lookup HTTP ' + r.status);
  if (t === '1') throw new Error('K number *' + k + '* not found (no consumer on that serial)');
  const arr = JSON.parse(t);
  const rec = Array.isArray(arr) ? arr[0] : arr;
  const acc = rec && (rec.accno || rec.rrno || rec.rrnumberval);
  if (!acc) throw new Error('lookup returned no account number');
  return { acc: String(acc), name: rec.name || rec.consumernm || '', tariff: rec.tariffcode || '1000XA' };
}
async function fetchBill(acc, month, sdo, tariff) {
  const url = BILL +
    '?accountNo=' + encodeURIComponent(encP(acc)) +
    '&billMonth=' + encodeURIComponent(encP(month)) +
    '&sdocode=' + encodeURIComponent(encP(sdo)) +
    '&tariffCode=' + encodeURIComponent(encP(tariff));
  const r = await _fetch(url, { headers: { 'User-Agent': UA } });
  const buf = Buffer.from(await r.arrayBuffer());
  const ct = (r.headers.get('content-type') || '').toLowerCase();
  if (r.ok && (ct.includes('pdf') || buf.slice(0, 5).toString('latin1') === '%PDF-')) return buf;
  return null;
}
function sdoListText() {
  return 'ðŸ“‹ Live SDO codes (122):\n' + sdoList() + '\n\nSend one to continue, or *cancel*.';
}
async function finish(sender, sdo, serial, deps) {
  const k = sdo + serial.padStart(5, '0');
  const last = RATE.get(sender) || 0;
  if (Date.now() - last < 60 * 1000) {
    return 'â³ One fetch per minute â€” try again in a moment.';
  }
  RATE.set(sender, Date.now());
  let acc = '', name = '', tariff = '1000XA';
  try {
    ({ acc, name, tariff } = await lookupAccno(k));
  } catch (e) {
    sessions.delete(sender);
    return 'âŒ ' + (e.message || e) + '\n/jvvnl to start over.';
  }
  let buf = null;
  for (const m of MONTHS) {
    try { buf = await fetchBill(acc, m, sdo, tariff); } catch (_) { buf = null; }
    if (buf) break;
  }
  if (!buf) {
    sessions.delete(sender);
    return 'âŒ No bill PDF found for K *' + k + '* (A/C ' + acc + ') in the last 3 months.';
  }
  let link = '';
  try {
    const objectKey = 'jvvnl/bill_' + k + '_' + Date.now() + '.pdf';
    await deps.uploadToCOS(buf, objectKey, 'application/pdf');
    link = deps.PUBLIC_BASE_URL + '/f/' + deps.makeShortLink(objectKey);
  } catch (e) {
    return 'âœ… Bill downloaded (' + buf.length + ' bytes) but hosting failed: ' + (e.message || e);
  }
  sessions.delete(sender);
  return 'âœ… *Bill ready* â€” tap to view:\n' + link +
    '\n\nK: *' + k + '*' + (name ? '\nName: ' + name.trim() : '') + '\nA/C: ' + acc +
    '\n\n(_anonymous fetch â€” no login was used_)';
}

function isCommand(t) { return /^\s*\/jvvnl\b/i.test(t || ''); }
function active(sender) { return alive(sender); }

async function handle(sender, text, deps) {
  const t = (text || '').trim();
  const s = sessions.get(sender);
  if (isCommand(t)) {
    const rest = t.replace(/^\s*\/jvvnl\b/i, '').trim();
    if (/^\d{12}$/.test(rest)) {
      sessions.set(sender, { stage: 'serial', sdo: rest.slice(0, 7), ts: Date.now() });
      return finish(sender, rest.slice(0, 7), rest.slice(7), deps);
    }
    sessions.set(sender, { stage: 'sdo', ts: Date.now() });
    return 'âš¡ *JVVNL bill fetch* (no login)\n' +
      'Step 1/2 â€” send the *7-digit SDO code*\n' +
      'e.g. *2104730* (62%) Â· *2115340* (63%) Â· *2104740* (47%)\n' +
      'Send *list* for all 122 live codes Â· *cancel* to exit.';
  }
  if (s && /^(list|all)$/i.test(t)) return sdoListText();
  if (s && /^(cancel|exit|stop)$/i.test(t)) {
    sessions.delete(sender);
    return 'JVVNL session closed.';
  }
  if (s && s.stage === 'sdo') {
    if (!/^\d{7}$/.test(t)) {
      return 'Send the *7-digit SDO code* (e.g. *2104730*), *list* for all codes, or *cancel*.';
    }
    sessions.set(sender, { stage: 'serial', sdo: t, ts: Date.now() });
    return 'SDO *' + t + '* selected âœ“' + (LIVE.has(t) ? '' : ' (âš  not in verified live list â€” trying anyway)') +
      '\nStep 2/2 â€” send the *last 5â€“6 digits* of the K number (e.g. *47291*).';
  }
  if (s && s.stage === 'serial') {
    if (!/^\d{5,6}$/.test(t)) {
      return 'Send the *last 5â€“6 digits* of the K number (e.g. *47291*), or *cancel*.';
    }
    return finish(sender, s.sdo, t, deps);
  }
  return null;
}

function createJvvnl(deps) {
  return {
    isCommand,
    active: (sender) => alive(sender),
    handle: (sender, text) => handle(sender, text, deps),
    sdoCount: LIVE.size,
  };
}
module.exports = { createJvvnl };
