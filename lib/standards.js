'use strict';

// Market research standards that can be checked exactly, without AI. Every rule here gives the same answer every
// time and costs nothing. Used by the Publish and Live checks (api/pagecheck.js).
// - snapshotCheck: the Report Snapshot (read from the website's data service, see lib/page.js) against the
//   Description: base year, forecast and historical periods, market values, CAGR, the largest and the
//   fastest-growing region, and every segmentation category and segment (missing or extra, Oxford comma).
// - tocCheck: the Table of Contents: chapter numbering, chapters or tables about a different market, the segment
//   chapters against the segmentation, and the region chapters against the regions and their countries.
// - structureCheck: the standard sections of a report description, the subtitle against the segmentation table,
//   the key companies list, recent developments (dated, not in the future), and every region of the
//   segmentation discussed in the Regional Analysis.
// Findings use the same shape as every other check: { severity, section, quote, problem, fix }.
// Only definite problems are reported: when a part of the page cannot be read or parsed, its rules are skipped.

const { marketFigures, keyCompanies, norm } = require('./checks');
const { today } = require('./http');

function issue(severity, section, quote, problem, fix) {
  return { severity, section, quote: quote || '', problem, fix: fix || '' };
}

// Names compared without case, spacing, punctuation, "the" or the "&" / "and" difference ("The U.S." = "U.S.").
function key(s) {
  return String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/\bthe\b/g, ' ').replace(/[^a-z0-9]+/g, '');
}

function marketCore(h1) {
  return key(String(h1 || '').replace(/^\s*global\s+/i, '').replace(/\s+(?:market|markets|industry)\s*$/i, ''));
}

// Segmentation categories compared without their note in brackets: "By Type (IEEE Standards)" is "By Type".
function labelKey(s) { return key(String(s || '').replace(/\([^)]*\)/g, ' ')); }

// Two names that differ by one or two letters ("Speciality clinics" / "Specialty clinics").
function nearName(a, b) {
  const x = key(a);
  const y = key(b);
  if (!x || !y || x === y || Math.abs(x.length - y.length) > 2) return false;
  const d = [];
  for (let i = 0; i <= x.length; i++) { d[i] = [i]; }
  for (let j = 1; j <= y.length; j++) d[0][j] = j;
  for (let i = 1; i <= x.length; i++) for (let j = 1; j <= y.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
  return d[x.length][y.length] <= 2;
}

// Placeholders left from a template ("Global XYZ Market", "XX.X%" is fine in images but not in titles).
const PLACEHOLDER_RE = /\b(?:XYZ|ABC|XXX+|TBD|lorem)\b/i;

const REGION_NAMES = ['North America', 'Europe', 'Asia Pacific', 'Middle East & Africa', 'South & Central America', 'Latin America', 'South America', 'Central & South America'];
const REGION_KEYS = new Set(REGION_NAMES.map(key));
// A region named in a sentence (the first one, with its position).
const REGION_RE = /\b(North America|Europe|Asia[- ]Pacific|Middle East (?:&|and) Africa|South (?:&|and) Central America|Central (?:&|and) South America|Latin America|South America)\b/g;

// ---------- lists such as "Hybrid (A and B) and Fully Electric (C, D, and E)" ----------
// Splits at a separator that is not inside brackets.
function splitTop(s, sep) {
  const out = [];
  const t = String(s || '');
  const low = t.toLowerCase();
  let depth = 0;
  let cur = '';
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && low.startsWith(sep, i)) { out.push(cur); cur = ''; i += sep.length - 1; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

// The items of a list, each with the items in its brackets. Only the last part of a comma list is split at
// "and", so a segment such as "Oil and Gas" in "Oil and Gas, Chemicals, and Power" stays whole.
// Region names that contain "and" ("Rest of Middle East and Africa") are one item, never two.
const AND_NAMES_RE = /\b(Middle East|South|Central) and (Africa|Central America|South America)\b/g;

function parseList(value) {
  const parts = splitTop(String(value || '').replace(AND_NAMES_RE, '$1 & $2'), ',').map((p) => p.trim()).filter(Boolean);
  const items = [];
  parts.forEach((p, i) => {
    const q = p.replace(/^and\s+/i, '');
    const pieces = i === parts.length - 1 ? splitTop(q, ' and ') : [q];
    pieces.forEach((x) => {
      const t = x.trim();
      if (!t) return;
      const m = t.match(/^(.*?)\s*\((.*)\)\s*$/);
      items.push(m ? { name: m[1].trim(), sub: parseList(m[2]).map((y) => y.name) } : { name: t, sub: [] });
    });
  });
  return items;
}

// Lists of three or more items without the comma before "and" ("A, B and C"), at every level of brackets.
// Returns [{ quote, fix }]: the words around the "and" as written, and the same words with the comma added.
function oxfordMisses(value) {
  const out = [];
  const visit = (v) => {
    const parts = splitTop(v.replace(AND_NAMES_RE, '$1 & $2'), ',').map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) {
      const last = parts[parts.length - 1];
      const pieces = splitTop(last, ' and ');
      if (!/^and\s/i.test(last) && pieces.length > 1) {
        const head = pieces.slice(0, -1).join(' and ');
        const tail = pieces[pieces.length - 1].trim();
        const shortHead = head.length > 50 ? '...' + head.slice(-50).replace(/^\S*\s/, '') : head;
        out.push({ quote: shortHead + ' and ' + tail, fix: shortHead + ', and ' + tail });
      }
    }
    let depth = 0;
    let start = -1;
    for (let i = 0; i < v.length; i++) {
      if (v[i] === '(') { if (depth === 0) start = i + 1; depth++; } else if (v[i] === ')') { depth--; if (depth === 0 && start >= 0) { visit(v.slice(start, i)); start = -1; } }
    }
  };
  visit(String(value || ''));
  return out;
}

// ---------- the page's own parts ----------
// The lines of a "## " section of the description (without its heading), or null.
function sectionLines(text, headRe) {
  const L = String(text || '').split('\n');
  const i = L.findIndex((l) => headRe.test(l));
  if (i < 0) return null;
  const out = [];
  for (let k = i + 1; k < L.length; k++) {
    if (/^## /.test(L[k])) break;
    out.push(L[k]);
  }
  return out;
}

// The Market Segmentation table: { cats: [{ label, value, items }], regions: [{ name, countries }] }, or null.
// Read from a page ("By Type" on one line, its segments on the next) or from a pasted RD, where the table rows come
// as "By Type | Hybrid and Fully Electric" and the heading may be a plain line.
function segmentationTable(desc) {
  let lines = sectionLines(desc, /^##\s+market segmentation\b/i);
  if (!lines) {
    const L = String(desc || '').split('\n');
    const i = L.findIndex((l) => /^(?:#{1,6}\s+)?market segmentation\s*:?\s*$/i.test(l.trim()));
    if (i < 0) return null;
    lines = [];
    for (let k = i + 1; k < L.length && !/^#{1,6} /.test(L[k]); k++) lines.push(L[k]);
  }
  const cats = [];
  let cur = null;
  const rows = [];
  lines.forEach((raw) => {
    const t = raw.replace(/^[-*]\s+/, '').trim();
    if (t.indexOf(' | ') < 0) { rows.push(t); return; }
    t.split(' | ').map((x) => x.trim()).filter(Boolean).forEach((x) => rows.push(x));
  });
  rows.forEach((l) => {
    if (!l || /^(segmentation|details)$/i.test(l) || l.indexOf('[IMAGE') === 0) return;
    if (/^by [a-z][a-z &\/-]{1,40}$/i.test(l)) { cur = { label: l.replace(/\s+/g, ' '), lines: [] }; cats.push(cur); return; }
    if (cur) cur.lines.push(l);
  });
  const out = { cats: [], regions: [] };
  cats.forEach((c) => {
    if (/^by (region|geography|country)/i.test(c.label)) {
      let r = null;
      c.lines.forEach((l) => {
        if (REGION_KEYS.has(key(l))) { r = { name: l, countries: [] }; out.regions.push(r); } else if (r) r.countries = r.countries.concat(parseList(l).map((x) => x.name));
      });
      return;
    }
    const value = c.lines.join(' ').replace(/\s+/g, ' ').trim();
    if (value) out.cats.push({ label: c.label, value, items: parseList(value) });
  });
  return out.cats.length || out.regions.length ? out : null;
}

// The page subtitle: "<Market> Size, Share ... Analysis, By Type (A and B), By X (...) and Regional Analysis, 2026-2033".
function subtitleParts(subtitle) {
  const s = String(subtitle || '').replace(/\s+/g, ' ').trim();
  const cats = [];
  const re = /\b(By [A-Za-z][A-Za-z &\/-]*?)\s*\(((?:[^()]|\([^()]*\))*)\)/g;
  let m;
  while ((m = re.exec(s))) cats.push({ label: m[1].trim(), value: m[2].trim(), items: parseList(m[2]) });
  const p = s.match(/(\d{4})\s*[-\u2013\u2014]\s*(\d{4})\s*$/);
  const first = s.search(/\bBy [A-Z]/);
  const series = first >= 0 ? s.slice(first).replace(/,?\s*\d{4}\s*[-\u2013\u2014]\s*\d{4}\s*$/, '') : '';
  const labels = (s.match(/\bBy [A-Z][A-Za-z &\/-]*?(?=\s*(?:\(|,|\band\b|$))/g) || []).map((x) => x.trim());
  return { cats, labels, period: p ? [Number(p[1]), Number(p[2])] : null, series };
}

function overviewText(desc) {
  const L = String(desc || '').split('\n');
  const i = L.findIndex((l) => /^#{1,4} .*overview$/i.test(l));
  const out = [];
  for (let k = i >= 0 ? i + 1 : 0; k < L.length && out.length < 3; k++) {
    if (/^#/.test(L[k])) break;
    if (L[k].trim() && L[k].indexOf('[IMAGE') !== 0) out.push(L[k]);
  }
  return norm(out.join(' '));
}

const MULT = { trillion: 1e12, billion: 1e9, million: 1e6 };
function usd(n, unit) { return parseFloat(String(n).replace(/,/g, '')) * (MULT[String(unit || '').toLowerCase()] || 1); }

// Market values by year as the Overview states them: { 2025: { value, label }, ... }.
function overviewValues(desc) {
  const out = {};
  const re = /USD ([\d.,]+) (trillion|billion|million)(?: in| by(?: the end of)?) (\d{4})/gi;
  const t = overviewText(desc);
  let m;
  while ((m = re.exec(t))) {
    if (!out[m[3]]) out[m[3]] = { value: usd(m[1], m[2]), label: 'USD ' + m[1] + ' ' + m[2] };
  }
  return out;
}

function sentences(text) {
  return norm(text).split(/(?<=[.!?])\s+|\n+/).map((s) => s.replace(/^[-#\s]+/, '').trim()).filter(Boolean);
}

// The region the description calls the largest (or the fastest-growing): { region, quote } or null.
// Only clear statements count, with the region named before the claim ("Europe ... captured the highest share").
const LARGEST_RE = /\b(?:captured|held|accounted for|dominated|led|commanded|secured|generated|recorded)\b[^.]{0,40}?\b(?:largest|highest|leading|dominant|biggest|major)\b[^.]{0,25}?\b(?:share|revenue|position)\b|\b(?:largest|leading|dominant) region(?:al market)?\b/i;
const FASTEST_RE = /\bfastest[- ]growing\b|\bhighest CAGR\b|\bfastest (?:growth|CAGR|rate)\b|\bgrow at the fastest\b/i;

function regionClaim(desc, kind) {
  const lines = sectionLines(desc, /^##\s+regional analysis\b/i);
  const pool = sentences(lines ? lines.join('\n') : '').concat(sentences(desc));
  const re = kind === 'largest' ? LARGEST_RE : FASTEST_RE;
  for (const s of pool) {
    const m = s.match(re);
    if (!m) continue;
    if (kind === 'largest' && FASTEST_RE.test(s.slice(0, m.index + m[0].length)) && !/share|revenue/i.test(m[0])) continue;
    const before = s.slice(0, m.index);
    const found = new Set();
    let r;
    REGION_RE.lastIndex = 0;
    while ((r = REGION_RE.exec(before))) found.add(key(r[1]));
    if (found.size === 1) return { region: Array.from(found)[0], quote: s };
  }
  return null;
}

// ---------- Report Snapshot ----------
function snapshotCheck(pg) {
  const s = pg.snapshot || {};
  const data = Array.isArray(s.data) ? s.data : [];
  const scope = Array.isArray(s.scope) ? s.scope : [];
  if (!data.length && !scope.length) return [];
  const SEC = 'Report Snapshot';
  const out = [];
  const desc = pg.descriptionText || '';
  const f = marketFigures(desc);
  const vals = overviewValues(desc);
  const get = (re) => data.find((x) => re.test(x.label));
  const years = (v) => { const m = String(v || '').match(/(\d{4})\s*[-\u2013\u2014]\s*(\d{4})/); return m ? [Number(m[1]), Number(m[2])] : null; };

  const by = get(/^base year/i);
  const fy = get(/^forecast (?:year|period)/i);
  const hy = get(/^historical/i);
  const baseYear = by && /^\d{4}$/.test(by.value) ? Number(by.value) : null;
  const descBase = f.base ? f.base.year : (f.start && f.period ? f.period[0] - 1 : null);
  if (baseYear && descBase && baseYear !== descBase) {
    out.push(issue('error', SEC, by.label + ': ' + by.value, 'The Snapshot gives base year ' + baseYear + ', but the Description\'s base year is ' + descBase + '.', 'Set the base year to ' + descBase + '.'));
  }
  const fp = fy ? years(fy.value) : null;
  if (fp && f.period && (fp[0] !== f.period[0] || fp[1] !== f.period[1])) {
    out.push(issue('error', SEC, fy.label + ': ' + fy.value, 'The Snapshot forecast period is ' + fp.join('-') + ', but the Description\'s is ' + f.period.join('-') + '.', 'Use ' + f.period.join('-') + '.'));
  }
  if (fp && baseYear && fp[0] !== baseYear + 1) {
    out.push(issue('error', SEC, fy.label + ': ' + fy.value, 'The forecast period should start the year after the base year (' + baseYear + '), but it starts in ' + fp[0] + '.', 'Check the base year and the forecast period.'));
  }
  const hp = hy ? years(hy.value) : null;
  if (hp && baseYear && hp[1] !== baseYear - 1) {
    out.push(issue('error', SEC, hy.label + ': ' + hy.value, 'The historical period should end the year before the base year (' + baseYear + '), but it ends in ' + hp[1] + '.', 'Use ' + hp[0] + '-' + (baseYear - 1) + '.'));
  }

  // Market values and CAGR.
  data.forEach((x) => {
    const lm = x.label.match(/^(?:market|forecast) value\s*\((\d{4})\)/i);
    const vm = String(x.value).match(/USD\s*([\d.,]+)\s*(trillion|billion|million)/i);
    if (!lm || !vm) return;
    const ref = vals[lm[1]] || [f.base, f.start, f.end].filter(Boolean).find((r) => r.year === Number(lm[1]));
    const v = usd(vm[1], vm[2]);
    if (ref && ref.value > 0 && Math.abs(v - ref.value) / ref.value > 0.0005) {
      out.push(issue('error', SEC, x.label + ': ' + x.value, 'The Snapshot gives ' + x.value + ' for ' + lm[1] + ', but the Description gives ' + ref.label + '.', 'Use ' + ref.label + '.'));
    }
  });
  const cg = get(/^cagr/i);
  if (cg) {
    const c = parseFloat(String(cg.value).replace(/[^\d.]/g, ''));
    if (typeof f.cagr === 'number' && Number.isFinite(c) && Math.abs(c - f.cagr) > 0.001) {
      out.push(issue('error', SEC, cg.label + ': ' + cg.value, 'The Snapshot CAGR is ' + cg.value + ', but the Description gives ' + f.cagr + '%.', 'Use ' + f.cagr + '%.'));
    }
    const cp = years(cg.label);
    if (cp && f.period && (cp[0] !== f.period[0] || cp[1] !== f.period[1])) {
      out.push(issue('error', SEC, cg.label + ': ' + cg.value, 'The CAGR period in the Snapshot is ' + cp.join('-') + ', but the forecast period is ' + f.period.join('-') + '.', 'Write "CAGR (' + f.period.join('-') + ')".'));
    }
  }

  // Largest and fastest-growing region.
  [['largest', /^largest region/i, 'largest'], ['fastest', /^fastest growing region/i, 'fastest-growing']].forEach((r) => {
    const x = get(r[1]);
    if (!x || !REGION_KEYS.has(key(x.value))) return;
    const claim = regionClaim(desc, r[0]);
    if (claim && claim.region !== key(x.value)) {
      out.push(issue('error', SEC, x.label + ': ' + x.value, 'The Snapshot names ' + x.value + ' as the ' + r[2] + ' region, but the Description says: "' + claim.quote.slice(0, 220) + '"', 'Make the Snapshot and the Description name the same ' + r[2] + ' region.'));
    }
  });

  // Market Scope against the Market Segmentation table. (Not against the page subtitle: it often leaves out
  // "Others" or whole lists, so it is not a reliable reference.)
  const table = segmentationTable(desc);
  const ref = table && table.cats.length ? table.cats : [];
  const refName = 'the Market Segmentation table';
  if (scope.length && ref.length) {
    const refBy = new Map(ref.map((c) => [labelKey(c.label), c]));
    const scopeBy = new Map(scope.map((c) => [labelKey(c.label), c]));
    scope.forEach((c) => {
      const r = refBy.get(labelKey(c.label));
      if (!r) { out.push(issue('error', SEC, c.label + ': ' + c.value, 'The Snapshot has "' + c.label + '", which is not in ' + refName + '.', 'Use the same segmentation categories as ' + refName + '.')); return; }
      const diff = compareItems(parseList(c.value), r.items);
      if (diff.missing.length || diff.extra.length) {
        out.push(issue('error', SEC, c.label + ': ' + c.value, 'The Snapshot "' + c.label + '" list differs from ' + refName + (diff.missing.length ? ': missing ' + diff.missing.join(', ') : '') + (diff.extra.length ? (diff.missing.length ? ';' : ':') + ' not in ' + refName + ': ' + diff.extra.join(', ') : '') + '.', 'Use: ' + r.value));
      }
    });
    ref.forEach((r) => {
      if (!scopeBy.has(labelKey(r.label))) out.push(issue('error', SEC, '', 'The Snapshot Market Scope has no "' + r.label + '" category, which is in ' + refName + '.', 'Add "' + r.label + ': ' + r.value + '".'));
    });
  }
  scope.forEach((c) => oxfordMisses(c.value).forEach((o) => out.push(issue('warning', SEC, o.quote, 'House style uses the Oxford comma in lists ("A, B, and C"): "' + c.label + '".', 'Write "' + o.fix + '".'))));
  return out;
}

// Items compared by name, with their bracketed sub-items. topOnly: only the top-level segments, and "Others" is
// left out (the page subtitle lists only the top-level segments and often leaves "Others" out).
function compareItems(a, b, topOnly) {
  const ka = new Map();
  const kb = new Map();
  const skip = (name) => topOnly && /^others?$/i.test(String(name).trim());
  a.forEach((x) => { if (!skip(x.name)) ka.set(key(x.name), x); if (!topOnly) x.sub.forEach((s) => ka.set(key(s), { name: s, sub: [] })); });
  b.forEach((x) => { if (!skip(x.name)) kb.set(key(x.name), x); if (!topOnly) x.sub.forEach((s) => kb.set(key(s), { name: s, sub: [] })); });
  const missing = [];
  const extra = [];
  kb.forEach((x, k) => { if (!ka.has(k)) missing.push(x.name); });
  ka.forEach((x, k) => { if (!kb.has(k)) extra.push(x.name); });
  return { missing, extra };
}

// ---------- Table of Contents ----------
// Numbered entries before the lists of tables and figures: { num: [12, 2, 1], title, line }.
function tocEntries(text) {
  const out = [];
  for (const raw of String(text || '').split('\n')) {
    const l = raw.replace(/^#+\s*/, '').trim();
    if (/^list of\b/i.test(l)) break;
    const m = l.match(/^(\d{1,2}(?:\.\d{1,2}){0,3})\.?\s+(\S.*)$/);
    if (m) out.push({ num: m[1].split('.').map(Number), title: m[2].trim(), line: l });
  }
  return out;
}

// The entries one level below entry i, by layout (not by number), so a numbering mistake is reported once and
// does not also make the chapter's sections look missing.
function childrenOf(entries, i) {
  const d = entries[i].num.length;
  const out = [];
  for (let k = i + 1; k < entries.length; k++) {
    const n = entries[k].num.length;
    if (n <= d) break;
    if (n === d + 1) out.push({ e: entries[k], i: k });
  }
  return out;
}

// Lenient name match: the same name, or one inside the other ("Passenger Car" / "Passenger Cars").
function sameName(a, b) {
  const x = key(a);
  const y = key(b);
  return !!x && !!y && (x === y || x.indexOf(y) >= 0 || y.indexOf(x) >= 0);
}

function tocCheck(pg) {
  const toc = pg.toc || {};
  const text = String(toc.text || '');
  const entries = tocEntries(text);
  if (entries.length < 5) return [];
  const SEC = 'Table of Contents';
  const out = [];

  // 1. Numbering: chapters 1, 2, 3 ...; inside each, 1, 2, 3 ... with no gap, repeat or wrong parent.
  const stack = [];
  let quiet = false; // the entry above was already reported, so the run of sections after it is not reported again
  entries.forEach((e) => {
    const n = e.num;
    const d = n.length - 1;
    if (!n.slice(0, d).every((v, i) => stack[i] === v)) {
      if (!quiet) out.push(issue('error', SEC, e.line, 'Section ' + n.join('.') + ' does not belong to the chapter it follows (' + stack.slice(0, d).join('.') + ').', 'Renumber it to follow ' + stack.slice(0, d).join('.') + '.'));
      quiet = true;
      // The chapter it follows stays; this entry takes its place one level below it.
      stack[d] = n[d];
      stack.length = d + 1;
      return;
    }
    quiet = false;
    const expected = (stack[d] || 0) + 1;
    if (n[d] !== expected) {
      if (d === 0) quiet = true;
      const want = n.slice(0, d).concat([expected]).join('.');
      out.push(issue('error', SEC, e.line, n[d] < expected ? 'Section number ' + n.join('.') + ' is used twice or goes backwards.' : 'The numbering jumps to ' + n.join('.') + '; ' + want + ' is missing.', 'Number it ' + want + '.'));
    }
    stack[d] = n[d];
    stack.length = d + 1;
  });

  // 2. A chapter, table or figure about a different market (copied from another report).
  const core = marketCore(pg.h1);
  const table = segmentationTable(pg.descriptionText || '');
  const places = ['global'].concat(REGION_NAMES, (table ? table.regions : []).reduce((a, r) => a.concat(r.countries), []))
    .map((p) => String(p).replace(/^rest of .*/i, '')).filter(Boolean);
  const placeRe = new RegExp('\\b(?:' + places.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ (?:&|and) /g, ' (?:&|and) ')).join('|') + ')\\s+(.+?)\\s+markets?\\b', 'i');
  if (core) {
    const seen = new Set();
    text.split('\n').forEach((raw) => {
      const l = raw.replace(/^#+\s*/, '').trim();
      const m = l.match(placeRe);
      if (!m) return;
      // "Global Electric Ship Absolute Market Opportunity" is still this market: only a phrase without this
      // market's name is another market.
      const k = key(m[1].replace(/^(?:the\s+)?(?:global\s+)?/i, ''));
      if (!k || k.indexOf(core) >= 0 || seen.has(k)) return;
      seen.add(k);
      const ph = m[1].match(PLACEHOLDER_RE);
      if (ph) out.push(issue('error', SEC, l, 'A template placeholder ("' + ph[0] + '") was left in this line instead of the market name.', 'Replace it: "' + l.replace(PLACEHOLDER_RE, pg.h1.replace(/\s+market$/i, '')) + '".'));
      else out.push(issue('error', SEC, l, 'This line names the "' + m[1].trim() + '" market, not the ' + pg.h1 + '. It may be copied from another report.', 'Use "' + pg.h1 + '".'));
    });
  }

  // 3. Segment chapters ("... MARKET, BY TYPE") against the segmentation table, or the Snapshot scope, or the subtitle.
  const snap = (pg.snapshot && pg.snapshot.scope) || [];
  let ref = [];
  let refName = '';
  // The segmentation table, or the Snapshot's Market Scope (the page subtitle is not reliable enough).
  if (table && table.cats.length) { ref = table.cats; refName = 'the Market Segmentation table'; } else if (snap.length) { ref = snap.map((c) => ({ label: c.label, value: c.value, items: parseList(c.value) })); refName = 'the Report Snapshot'; }
  const tocCats = [];
  entries.forEach((e, i) => {
    // A bracketed note is part of the chapter's category: "..., BY TYPE (IEEE STANDARDS)".
    const m = e.title.match(/\bmarkets?,?\s+(by\s+[a-z][a-z &\/-]*?(?:\s*\([^)]*\))?)\s*$/i);
    if (!m || /^by (region|geography|country)/i.test(m[1])) return;
    tocCats.push({ label: m[1], e, i });
  });
  if (ref.length && tocCats.length) {
    // One TOC category and one segmentation category without a partner are the same category named differently.
    const loneToc = tocCats.filter((c) => !ref.some((x) => labelKey(x.label) === labelKey(c.label)));
    const loneRef = ref.filter((r) => !tocCats.some((c) => labelKey(c.label) === labelKey(r.label)));
    const renamed = loneToc.length === 1 && loneRef.length === 1;
    if (renamed) out.push(issue('error', SEC, loneToc[0].e.line, 'The TOC calls this category "' + loneToc[0].label + '", but ' + refName + ' calls it "' + loneRef[0].label + '".', 'Use one name in the TOC, the Snapshot and the description: "' + loneRef[0].label + '".'));
    tocCats.forEach((c) => {
      const r = ref.find((x) => labelKey(x.label) === labelKey(c.label)) || (renamed && c === loneToc[0] ? loneRef[0] : null);
      if (!r) { out.push(issue('error', SEC, c.e.line, 'The TOC has a chapter "' + c.label + '", but ' + refName + ' has no such category.', 'Use the segmentation categories of ' + refName + '.')); return; }
      const kids = childrenOf(entries, c.i).filter((k) => !/^overview$/i.test(k.e.title));
      const names = kids.map((k) => k.e.title);
      const paired = new Set();
      r.items.forEach((it) => {
        if (!names.some((n) => sameName(n, it.name))) {
          const j = names.findIndex((n, k) => !paired.has(k) && nearName(n, it.name));
          if (j >= 0) {
            paired.add(j);
            out.push(issue('error', SEC, kids[j].e.line, 'The TOC writes "' + names[j] + '", but ' + refName + ' writes "' + it.name + '".', 'Use one spelling everywhere (US English: "' + it.name + '" if that is the US form).'));
          } else {
            out.push(issue('error', SEC, c.e.line, 'The "' + c.label + '" chapter has no section for "' + it.name + '", which is in ' + refName + '.', 'Add "' + it.name + '" to chapter ' + c.e.num.join('.') + '.'));
          }
        }
        const kid = kids.find((k) => sameName(k.e.title, it.name));
        if (!kid) return;
        const subNames = childrenOf(entries, kid.i).map((k) => k.e.title);
        if (!subNames.length) return;
        it.sub.filter((s) => !/^others?$/i.test(s)).forEach((s) => {
          if (!subNames.some((n) => sameName(n, s))) out.push(issue('warning', SEC, kid.e.line, '"' + s + '" (under ' + it.name + ' in ' + refName + ') has no section in the TOC.', 'Add "' + s + '" under ' + kid.e.num.join('.') + '.'));
        });
      });
      names.forEach((n, j) => {
        const inRef = paired.has(j) || r.items.some((it) => sameName(n, it.name)) || key(r.value).indexOf(key(n)) >= 0;
        if (!inRef) out.push(issue('error', SEC, kids[j].e.line, '"' + n + '" is in the TOC "' + c.label + '" chapter but not in ' + refName + '.', 'Use the segments of ' + refName + ': ' + r.value));
      });
    });
    ref.forEach((r) => {
      if (!tocCats.some((c) => labelKey(c.label) === labelKey(r.label)) && !(renamed && r === loneRef[0])) out.push(issue('error', SEC, '', 'The TOC has no chapter for "' + r.label + '", which is in ' + refName + '.', 'Add a "Market, ' + r.label + '" chapter.'));
    });
  }

  // 4. Regions and their countries.
  const tocRegions = [];
  entries.forEach((e, i) => { if (REGION_KEYS.has(key(e.title))) tocRegions.push({ name: e.title, e, countries: childrenOf(entries, i).map((k) => k.e.title) }); });
  if (table && table.regions.length && tocRegions.length) {
    table.regions.forEach((r) => {
      const t = tocRegions.find((x) => key(x.name) === key(r.name));
      if (!t) { out.push(issue('error', SEC, '', 'The TOC has no chapter for ' + r.name + ', which is in the segmentation.', 'Add ' + r.name + ' with its countries.')); return; }
      const missing = r.countries.filter((c) => !t.countries.some((x) => key(x) === key(c)));
      // ("Rest of North America" is reported once, by the North America rule below.)
      const extra = t.countries.filter((c) => !r.countries.some((x) => key(x) === key(c)) && !/^rest of north america$/i.test(c.trim()));
      if (missing.length || extra.length) {
        out.push(issue('warning', SEC, t.e.line, 'The countries under ' + t.name + ' differ from the segmentation' + (missing.length ? ': missing ' + missing.join(', ') : '') + (extra.length ? (missing.length ? ';' : ':') + ' not in the segmentation: ' + extra.join(', ') : '') + '.', 'Use: ' + r.countries.join(', ') + '.'));
      }
    });
    tocRegions.forEach((t) => {
      if (!table.regions.some((r) => key(r.name) === key(t.name))) out.push(issue('error', SEC, t.e.line, t.name + ' is in the TOC but not in the segmentation.', 'Use the regions of the segmentation.'));
    });
  }
  tocRegions.forEach((t) => {
    const na = key(t.name) === key('North America');
    const rest = t.countries.find((c) => /^rest of\b/i.test(c));
    if (na && rest) out.push(issue('error', SEC, rest, 'North America is always "U.S., Canada, and Mexico"; there is no "' + rest + '".', 'Remove "' + rest + '".'));
    if (!na && t.countries.length && !rest) out.push(issue('warning', SEC, t.e.line, 'The countries under ' + t.name + ' do not end with "Rest of ' + t.name + '".', 'Add "Rest of ' + t.name + '" as the last item.'));
  });

  // 5. Region names written with "and" (house style: "Middle East & Africa", "South & Central America").
  [['Middle East and Africa', 'Middle East & Africa'], ['South and Central America', 'South & Central America']].forEach((p) => {
    const lines = text.split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).filter((l) => l.toLowerCase().indexOf(p[0].toLowerCase()) >= 0);
    if (lines.length) out.push(issue('warning', SEC, lines[0], 'House style writes the region as "' + p[1] + '", but the TOC writes "' + p[0] + '"' + (lines.length > 1 ? ' (' + lines.length + ' lines)' : '') + '.', 'Replace "' + p[0] + '" with "' + p[1] + '" in every TOC line.'));
  });
  return out;
}

// ---------- the description's structure ----------
// (The "<Market> Overview" heading is checked with Meta & SEO in api/pagecheck.js.)
const SECTIONS = [
  ['Key Market Highlights', /key (?:market )?highlights/i], ['Market Dynamics', /market dynamics/i],
  ['Market Segmentation', /market segmentation/i], ['Segmental Analysis', /segment(?:al|ation) analysis/i],
  ['Regional Analysis', /regional analysis/i], ['Competitive Landscape', /competitive landscape/i]
];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DEV_RE = /^(?:-\s*)?(?:In|On|As of)\s+(?:\d{1,2}\s+)?(January|February|March|April|May|June|July|August|September|October|November|December)\s+(?:\d{1,2},\s+)?((?:19|20)\d{2})\b/;

function structureCheck(pg) {
  const SEC = 'Structure';
  const out = [];
  const desc = pg.descriptionText || '';
  if (!pg.descriptionFound) return out;
  // A section counts at any heading level. A page that lacks three or more of them uses the older description
  // layout: that is one finding (plan a revamp), not one warning per section.
  const heads = (pg.headings || []).map((h) => h.text);
  const missing = SECTIONS.filter((s) => !heads.some((t) => s[1].test(t))).map((s) => s[0]);
  if (missing.length >= 3) {
    out.push(issue('check', SEC, '', 'The description uses an older layout: it has no ' + missing.join(', ') + ' section' + (missing.length > 1 ? 's' : '') + '.', 'Plan a revamp to the current report description layout.'));
  } else {
    missing.forEach((s) => out.push(issue('warning', SEC, '', 'The description has no "' + s + '" section, which every report description has.', 'Add the "' + s + '" section.')));
  }
  // Market Dynamics needs its driver, restraint or challenge, and opportunity sub-sections.
  const dyn = sectionLines(desc, /^##\s+market dynamics\b/i);
  if (dyn && dyn.filter((l) => /^### /.test(l)).length < 2) {
    out.push(issue('warning', SEC, '', 'Market Dynamics has ' + dyn.filter((l) => /^### /.test(l)).length + ' sub-section(s); a report description covers a driver, a restraint or challenge, and an opportunity.', 'Add the missing Market Dynamics sub-sections.'));
  }

  // The subtitle against the segmentation table, and the Oxford comma in the subtitle and the table.
  const table = segmentationTable(desc);
  const sub = subtitleParts(pg.subtitle);
  if (table && table.cats.length && sub.cats.length) {
    sub.cats.forEach((c) => {
      const r = table.cats.find((x) => labelKey(x.label) === labelKey(c.label));
      if (!r) { out.push(issue('error', SEC, c.label + ' (' + c.value + ')', 'The page subtitle has "' + c.label + '", which is not in the Market Segmentation table.', 'Make the subtitle and the segmentation table match.')); return; }
      const diff = compareItems(c.items, r.items, true);
      if (diff.missing.length || diff.extra.length) {
        out.push(issue('error', SEC, c.label + ' (' + c.value + ')', 'The page subtitle "' + c.label + '" differs from the Market Segmentation table' + (diff.missing.length ? ': missing ' + diff.missing.join(', ') : '') + (diff.extra.length ? (diff.missing.length ? ';' : ':') + ' not in the table: ' + diff.extra.join(', ') : '') + '.', 'Use: ' + r.value));
      }
    });
    table.cats.forEach((r) => {
      if (!sub.cats.some((c) => labelKey(c.label) === labelKey(r.label)) && !sub.labels.some((l) => labelKey(l) === labelKey(r.label))) out.push(issue('error', SEC, r.label, 'The Market Segmentation table has "' + r.label + '", but the page subtitle does not.', 'Add "' + r.label + ' (' + r.value + ')" to the subtitle.'));
    });
  }
  const oxford = new Map();
  const note = (list, where) => list.forEach((o) => { if (!oxford.has(o.quote)) oxford.set(o.quote, Object.assign({ where }, o)); });
  if (sub.series) note(oxfordMisses(sub.series), 'the page subtitle');
  sub.cats.forEach((c) => note(oxfordMisses(c.value), 'the page subtitle'));
  if (table) table.cats.forEach((c) => note(oxfordMisses(c.value), 'the Market Segmentation table'));
  oxford.forEach((o) => out.push(issue('warning', SEC, o.quote, 'House style uses the Oxford comma in lists ("A, B, and C") (' + o.where + ').', 'Write "' + o.fix + '".')));

  // North America is always "U.S., Canada, and Mexico".
  if (table) table.regions.forEach((r) => {
    if (key(r.name) === key('North America') && r.countries.some((c) => /^rest of/i.test(c))) out.push(issue('error', SEC, 'Rest of North America', 'North America is always "U.S., Canada, and Mexico"; there is no "Rest of North America".', 'Remove "Rest of North America".'));
  });

  // Every region of the segmentation is discussed in the Regional Analysis.
  const ra = sectionLines(desc, /^##\s+regional analysis\b/i);
  if (table && table.regions.length && ra) {
    const raKey = key(ra.join(' '));
    table.regions.forEach((r) => {
      if (raKey.indexOf(key(r.name)) < 0) out.push(issue('warning', SEC, '', 'The Regional Analysis does not mention ' + r.name + ', which is in the segmentation.', 'Add a few lines on ' + r.name + '.'));
    });
  }

  // Key companies and recent developments.
  const cl = sectionLines(desc, /^##\s+competitive landscape\b/i);
  if (cl) {
    if (!keyCompanies(desc).length) out.push(issue('warning', SEC, '', 'The Competitive Landscape has no list of key companies.', 'Add the "Who are the key players ...?" list.'));
    const devs = cl.map((l) => ({ l, m: l.trim().match(DEV_RE) })).filter((x) => x.m);
    if (!devs.length) out.push(issue('warning', SEC, '', 'The Competitive Landscape has no dated recent developments ("In <Month> <Year>, ...").', 'Add two or three recent developments of key companies.'));
    const t = today();
    const nowY = Number(t.slice(0, 4));
    const nowM = Number(t.slice(5, 7));
    devs.forEach((x) => {
      const y = Number(x.m[2]);
      const mo = MONTH_NAMES.indexOf(x.m[1]) + 1;
      if (y > nowY || (y === nowY && mo > nowM)) {
        out.push(issue('error', SEC, x.l.replace(/^-\s*/, '').slice(0, 160), 'This development is dated ' + x.m[1] + ' ' + y + ', which is after today (' + t + ').', 'Correct the date.'));
      } else if (y < nowY - 3) {
        out.push(issue('check', SEC, x.l.replace(/^-\s*/, '').slice(0, 160), 'This "recent" development is from ' + y + ', more than three years ago.', 'Use a development from the last two or three years.'));
      }
    });
  }
  return out;
}

// "Segment A is the fastest" and "segment B is the fastest" do not conflict when A and B are in different segmentation
// categories (house rule 2). The AI sometimes reports them anyway (seen in live checks on 2026-12-14): such findings
// are dropped. Regions count as their own category.
function crossCategory(list, desc) {
  const table = segmentationTable(desc);
  if (!table) return list || [];
  const where = [];
  table.cats.forEach((c) => c.items.forEach((it) => [it.name].concat(it.sub).forEach((n) => {
    const k = String(n || '').trim().toLowerCase();
    if (k.length >= 3 && !/^others?$/.test(k)) where.push({ name: k, cat: labelKey(c.label) });
  })));
  table.regions.forEach((r) => where.push({ name: String(r.name).toLowerCase(), cat: 'region' }));
  return (list || []).filter((x) => {
    const t = (String(x.problem || '') + ' ' + String(x.quote || '')).toLowerCase().replace(/ and /g, ' & ');
    if (!/\b(?:fastest|largest|highest|leading|dominant|dominat\w*|biggest|major share)\b/.test(t)) return true;
    const cats = new Set(where.filter((w) => t.indexOf(w.name.replace(/ and /g, ' & ')) >= 0).map((w) => w.cat));
    return cats.size < 2;
  });
}

module.exports = { crossCategory, labelKey, snapshotCheck, tocCheck, structureCheck, parseList, oxfordMisses, segmentationTable, subtitleParts, tocEntries, regionClaim, key };
