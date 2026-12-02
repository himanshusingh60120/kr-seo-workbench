'use strict';

// Content check: the log.
// The check itself (keywords, US English spelling, company names, repeated sentences, spacing) runs in the browser
// with a dictionary, plain rules and a Wikipedia lookup. No AI is used. It runs in the Content tab and, since
// js/autocheck.js, also beside the RD and DM tabs (those entries carry "(RD tab)" or "(DM tab)" in the name).
// - save: adds one row to the "Content" sheet tab: when, who (the signed-in email), the name given to the content,
//   and the findings. The findings go in the "Notes" column: a summary line, then one line per finding in the
//   same format as the other checks: N. [severity] Section: problem -> fix | "quote"
// - list / get: the saved checks, newest first, so the team can read who checked what and what was found.
// Everyone signed in can use this (it is not limited to the check team).

const { handler, HttpError, nowIST, cap } = require('../lib/http');
const sheets = require('../lib/sheets');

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
  }
});
