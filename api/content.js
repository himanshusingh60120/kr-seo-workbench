'use strict';

// Content check: the log, and the free lookups when the browser cannot make them itself.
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
// Everyone signed in can use this (it is not limited to the check team).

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

function count(v) { return Math.max(0, Math.round(Number(v) || 0)); }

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
  }
});
