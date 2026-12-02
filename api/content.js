'use strict';

// Content check: the log, and the free lookups the browser cannot make itself.
// The check itself (keywords, US English spelling, company names, repeated sentences, spacing) runs in the browser
// with a dictionary, plain rules and free lookups. No AI is used. It runs in the Content tab and, since
// js/autocheck.js, also beside the RD and DM tabs (those entries carry "(RD tab)" or "(DM tab)").
// - save: adds one row to the "Content" sheet tab: when, who (the signed-in email), the name given to the content,
//   and the findings. The findings go in the "Notes" column: a summary line, then one line per finding in the
//   same format as the other checks: N. [severity] Section: problem -> fix | "quote"
// - list / get: the saved checks, newest first, so the team can read who checked what and what was found.
// - wiki: asks one of the free lookup sources for the browser: Wikipedia, Wiktionary, Wikidata or the GLEIF
//   register of legal company names. Used only when the browser's own request failed (a network or browser
//   block). It can reach those four addresses and nothing else.
// - site: looks for a company's own website. It builds the addresses the company's name would have
//   ("AIRSENSE Analytics GmbH" -> airsenseanalytics.com, airsense-analytics.com, .de, airsense.com ...), opens
//   them, and counts a site only when the company's name is written on it and it is not a "domain for sale" page.
// Everyone signed in can use this (it is not limited to the check team).

const cheerio = require('cheerio');
const { handler, HttpError, nowIST, cap, fetchWithTimeout } = require('../lib/http');
const sheets = require('../lib/sheets');

// Wikimedia asks automated requests to say who they are.
const LOOKUP_UA = 'KR-SEO-Workbench/1.0 (https://www.kingsresearch.com; hsingh@kingsresearch.com)';
// Each source: its address, and how a question to it must start. public/js/content.js has the same list.
const LOOKUP_SITES = {
  wikipedia: { url: 'https://en.wikipedia.org/w/api.php?format=json&', start: 'action=query&' },
  wiktionary: { url: 'https://en.wiktionary.org/w/api.php?format=json&', start: 'action=query&' },
  wikidata: { url: 'https://www.wikidata.org/w/api.php?format=json&', start: 'action=wbsearchentities&' },
  gleif: { url: 'https://api.gleif.org/api/v1/fuzzycompletions?', start: 'field=entity.legalName&q=' }
};

// Company websites are opened the way a browser would open them.
const SITE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 KR-SEO-Workbench/1.0';
const PARKED = /domain (?:name )?(?:is|may be) for sale|buy this domain|this domain is parked|parked free|hugedomains|sedo\.com|afternic|domain has expired|domain is available/i;
// Words that are part of a company's legal form, not of its name (the same list as in public/js/content.js).
const LEGAL = new Set(('inc incorporated ltd limited llc llp lp plc corp corporation company co ag ab se sa sas srl spa gmbh mbh kgaa kg nv bv asa oyj pvt pte pty ' +
  'aktiengesellschaft group holdings the and').split(' '));
// The country ending a legal form points to, tried next to .com.
const ENDINGS = [
  [/\bgmbh\b|\bag\b|\bkg\b/, 'de'], [/\bb\.?v\b|\bn\.?v\b/, 'nl'], [/\bs\.?a\.?s?\b|\bsarl\b/, 'fr'], [/\blimited\b|\bltd\b|\bplc\b/, 'co.uk'],
  [/\bpvt\b/, 'in'], [/\bpty\b/, 'com.au'], [/\bs\.?p\.?a\b|\bsrl\b/, 'it'], [/\bab\b/, 'se'], [/\boyj?\b/, 'fi'], [/\bk\.?k\b/, 'jp']
];

function count(v) { return Math.max(0, Math.round(Number(v) || 0)); }

// The words of a company's own name: no accents, no bracketed note, no legal form.
function nameWords(name) {
  return String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\([^)]*\)/g, ' ').toLowerCase()
    .replace(/\bs\.p\.a\b|\bs\.a\b|\bl\.l\.c\b|\bn\.v\b|\bb\.v\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim()
    .split(' ').filter((w) => w && !LEGAL.has(w));
}

// The website addresses a company with this name would have, most likely first (at most 6).
function hostsFor(name, words) {
  const low = String(name || '').toLowerCase();
  const joined = words.join('');
  const hyphen = words.join('-');
  const endings = ['com'];
  ENDINGS.forEach((x) => { if (x[0].test(low) && endings.indexOf(x[1]) < 0 && endings.length < 2) endings.push(x[1]); });
  const stems = [joined];
  if (hyphen !== joined) stems.push(hyphen);
  if (words.length > 1 && words[0].length >= 6) stems.push(words[0]);
  const out = [];
  stems.forEach((s) => endings.forEach((e) => {
    const host = s + '.' + e;
    if (/^[a-z0-9-]{3,40}\.[a-z.]{2,6}$/.test(host) && out.indexOf(host) < 0) out.push(host);
  }));
  return out.slice(0, 6);
}

// Opens one address. Returns { url, host, title } when the page is this company's site, otherwise null.
async function trySite(host, words) {
  let r = null;
  for (const start of ['https://' + host + '/', 'https://www.' + host + '/']) {
    try {
      const x = await fetchWithTimeout(start, { headers: { 'User-Agent': SITE_UA, Accept: 'text/html,application/xhtml+xml' }, redirect: 'follow' }, 6000);
      if (x.ok && /html/i.test(String(x.headers.get('content-type') || ''))) { r = x; break; }
    } catch (e) { /* try the next form of the address */ }
  }
  if (!r) return null;
  let html = '';
  try { html = (await r.text()).slice(0, 400000); } catch (e) { return null; }
  const $ = cheerio.load(html);
  const title = $('title').first().text().replace(/\s+/g, ' ').trim();
  const head = [title, $('meta[property="og:site_name"]').attr('content') || '', $('meta[property="og:title"]').attr('content') || '',
    $('h1').map((i, el) => $(el).text()).get().join(' ')].join(' ');
  $('script,style,noscript').remove();
  const body = $('body').text().replace(/\s+/g, ' ').slice(0, 200000);
  if (PARKED.test(head + ' ' + body.slice(0, 5000))) return null;
  // The name must be written on the page: its words in order, with or without spaces or hyphens between them.
  const phrase = new RegExp(words.join('[\\s-]*'), 'i');
  if (!phrase.test(head + ' ' + body)) return null;
  let finalHost = host;
  try { finalHost = new URL(r.url || ('https://' + host + '/')).hostname.replace(/^www\./, ''); } catch (e) { /* keep the address that was asked */ }
  return { url: r.url || ('https://' + host + '/'), host: finalHost, title: title.slice(0, 140) };
}

module.exports = handler({
  async save(b, req) {
    const user = String((req && req.user) || '').trim();
    if (!user) throw new HttpError(419, 'Please sign in to continue.');
    const c = b.counts || {};
    const keywords = count(c.keywords);
    const spelling = count(c.spelling);
    const names = count(c.names);
    const repeated = count(c.repeated);
    const spacing = count(c.spacing);
    const total = keywords + spelling + names + repeated + spacing;
    const head = 'Content check (no AI) · ' + count(b.words) + ' words · ' + total + ' issue(s): ' + keywords + ' keyword, ' +
      spelling + ' spelling, ' + names + ' company name, ' + repeated + ' repeated, ' + spacing + ' spacing';
    const findings = String(b.findings || '').trim();
    const at = nowIST();
    await sheets.appendRows('CONTENT', [{
      'Date': at,
      'Writer': user,
      'Report Name': cap(String(b.name || '').replace(/\s+/g, ' ').trim(), 200),
      'Notes': cap(head + '\n' + (findings || 'No issues found.'), 45000)
    }]);
    return { saved: true, at, by: user, total };
  },

  // The latest saved checks (newest first), without the full findings.
  async list() {
    const rows = await sheets.readTab('CONTENT');
    const all = rows.map((r) => ({
      row: r._row,
      at: String(r['Date'] || ''),
      by: String(r['Writer'] || ''),
      name: String(r['Report Name'] || ''),
      summary: String(r['Notes'] || '').split('\n')[0].slice(0, 240)
    })).reverse();
    return { results: all.slice(0, 200), total: all.length };
  },

  // Every finding of one saved check.
  async get(b) {
    const row = Number(b.row);
    const rows = await sheets.readTab('CONTENT');
    const r = rows.find((x) => x._row === row);
    if (!r || (b.at && String(r['Date']) !== String(b.at))) throw new HttpError(404, 'This entry has moved in the sheet. Refresh the list.');
    return {
      row: r._row,
      at: String(r['Date'] || ''),
      by: String(r['Writer'] || ''),
      name: String(r['Report Name'] || ''),
      notes: String(r['Notes'] || '')
    };
  },

  // One read-only question to a lookup source, asked by the server for the browser.
  // site: a key of LOOKUP_SITES; query: the rest of the address, which must start the way that source expects.
  async wiki(b) {
    const site = LOOKUP_SITES[String(b.site || '')];
    const query = String(b.query || '');
    if (!site) throw new HttpError(400, 'Unknown lookup source.');
    if (query.indexOf(site.start) !== 0 || !/^[\w=&%.|:*+\-~!'()]+$/.test(query) || query.length > 4000) throw new HttpError(400, 'This lookup is not allowed.');
    let r;
    try {
      r = await fetchWithTimeout(site.url + query, { headers: { 'User-Agent': LOOKUP_UA, 'Api-User-Agent': LOOKUP_UA, Accept: 'application/vnd.api+json, application/json' } }, 12000);
    } catch (e) {
      throw new HttpError(504, e.name === 'AbortError' ? 'no answer in 12 seconds' : e.message);
    }
    if (!r.ok) throw new HttpError(502, 'HTTP ' + r.status);
    let data = {};
    try { data = await r.json(); } catch (e) { throw new HttpError(502, 'the answer could not be read'); }
    return { data };
  },

  // Looks for the company's own website. Returns { found, url, host, title, tried }.
  async site(b) {
    const name = String(b.name || '').slice(0, 200);
    const words = nameWords(name);
    if (!words.length || words.join('').length < 3) return { found: false, tried: [] };
    const hosts = hostsFor(name, words);
    const results = await Promise.all(hosts.map((h) => trySite(h, words).catch(() => null)));
    const hit = results.find(Boolean);
    return hit ? { found: true, url: hit.url, host: hit.host, title: hit.title, tried: hosts } : { found: false, tried: hosts };
  }
});
