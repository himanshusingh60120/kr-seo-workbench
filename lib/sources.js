'use strict';

// Sources: which websites count as OFFICIAL, and whether a source page really states a sentence's facts.
// Used by the Publish / Live checks (api/pagecheck.js), the RD fact-check (api/rd.js) and the external link
// suggestions, so the same rule applies everywhere.
// - Official = the organization's own website, or a government, regulator or intergovernmental institution website.
//   News sites, press-release wires, blogs, social media, aggregators and market-research sellers are not official.
// - pageProof() opens the source page and looks for the sentence's own names, numbers and dates. It uses no AI and
//   costs nothing, so a link is only suggested when its page really says what the sentence says.

const { hostOf, isCompetitor, cap } = require('./http');

// Government, regulator and institution websites. "(?:^|\.)" also accepts an address that is only the ending,
// such as gov.uk (the UK government's own site, which hostOf() returns without "www.").
// National government sites that do not end in a .gov form (regjeringen.no, canada.ca ...) and UN and other
// intergovernmental bodies are listed by name.
const OFFICIAL_HOST_RE = /(?:^|\.)(?:gov|mil|int|edu)(?:\.[a-z]{2})?$|(?:^|\.)(?:gc\.ca|gouv\.fr|nic\.in|go\.jp|go\.kr|go\.id|go\.th|govt\.nz|gob\.[a-z]{2}|ac\.[a-z]{2})$|(?:^|\.)(?:europa\.eu|un\.org|who\.int|oecd\.org|iea\.org|worldbank\.org|imf\.org|wto\.org|opec\.org|irena\.org|unesco\.org|fao\.org|ilo\.org|imo\.org|unep\.org|undp\.org|unctad\.org|unido\.org|unicef\.org|wfp\.org|bis\.org|adb\.org|afdb\.org|iadb\.org|eib\.org|ebrd\.com|ifc\.org|regjeringen\.no|government\.no|government\.se|regeringen\.se|canada\.ca|bund\.de|bundesregierung\.de|gouvernement\.fr|rijksoverheid\.nl|government\.nl|admin\.ch|gov\.scot|gov\.wales)$/;
// Two-letter names written in capitals ("TE Connectivity" -> te.com) are matched to the first part of the address
// only, so they cannot match inside a longer address. Country and bloc short forms are left out.
const SHORT_NAME_SKIP = new Set(['us', 'uk', 'eu', 'un', 'ai', 'it', 'ev', 'ad']);
// Well-known third parties (used when the link text names no organization to compare with).
const THIRD_PARTY_RE = /(?:wikipedia|prnewswire|businesswire|globenewswire|einpresswire|accesswire|openpr|reuters|bloomberg|yahoo|forbes|medium|linkedin|statista|cnbc|marketwatch|investopedia|facebook|twitter|x\.com|youtube|blogspot|wordpress|substack|quora|reddit)/;
// Market-research sellers: never a source, whatever the page says.
const SELLER_RE = /(marketsandmarkets|grandviewresearch|mordorintelligence|fortunebusinessinsights|alliedmarketresearch|imarcgroup|precedenceresearch|persistencemarketresearch|futuremarketinsights|marketresearchfuture|researchandmarkets|technavio|straitsresearch|databridgemarketresearch|verifiedmarketresearch|coherentmarketinsights|transparencymarketresearch|polarismarketresearch|sphericalinsights|zionmarketresearch|kingsresearch|gminsights|skyquestt|emergenresearch|thebusinessresearchcompany|marketdataforecast|factmr|reportlinker|openpr|marketresearch|marketreport|marketinsights|marketanalysis)/;
// Words that do not identify an organization.
const ORG_STOP = new Set(('the and for with from inc incorporated ltd limited llc plc corp corporation company companies group holdings holding international ' +
  'global national oil gas energy power petroleum natural technologies technology systems solutions services industries industry research market ' +
  'markets bank ministry department agency administration authority commission association organization council institute university according report ' +
  'january february march april may june july august september october november december based new announced').split(' '));

// The words and short forms that should appear in an organization's own web address: "Baker Hughes Company (KOC)"
// -> baker, hughes, koc. Short forms written in capitals count from 3 letters, other words from 4.
function orgTokens(text) {
  const out = new Set();
  // Accents are dropped ("Sjögren's Foundation" -> sjogren, as in sjogrens.org).
  const t = String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  (t.match(/\b[A-Z][A-Z0-9]{2,9}\b/g) || []).forEach((a) => out.add(a.toLowerCase()));
  (t.match(/[A-Za-z][A-Za-z0-9]+/g) || []).forEach((w) => {
    const lw = w.toLowerCase();
    if (lw.length >= 4 && !ORG_STOP.has(lw) && /^[A-Z]/.test(w)) out.add(lw);
  });
  const caps = (t.match(/\b[A-Z][a-z]+/g) || []).filter((w) => !ORG_STOP.has(w.toLowerCase()) || /^(Oil|Gas|Energy|National|International|Company|Corporation)$/.test(w));
  if (caps.length >= 3) out.add(caps.map((w) => w.charAt(0)).join('').toLowerCase());
  return Array.from(out).filter((x) => x.length >= 3);
}

// True when the address is a government / institution site, or the organization's own site.
// orgText = the organization's name, or the sentence that names it.
function officialSource(orgText, url) {
  const h = hostOf(url);
  if (!h) return false;
  if (isCompetitor(url) || SELLER_RE.test(h)) return false;
  if (OFFICIAL_HOST_RE.test(h)) return true;
  const flat = h.replace(/[^a-z0-9]/g, '');
  if (orgTokens(orgText).some((t) => flat.indexOf(t) >= 0)) return true;
  const first = h.split('.')[0];
  return (String(orgText || '').match(/\b[A-Z]{2}\b/g) || []).some((a) => {
    const t = a.toLowerCase();
    return !SHORT_NAME_SKIP.has(t) && t === first;
  });
}

// Official for this fact: judged by the organization that carries the link (the anchor, "Google"), so a site named
// after something else in the sentence ("C2PA" -> c2paviewer.com) does not count as Google's own site. The whole
// sentence is used only when the anchor names no organization ("the Act").
function officialFor(anchor, sentence, url) {
  const a = String(anchor || '');
  const named = orgTokens(a).length > 0 || /\b[A-Z]{2}\b/.test(a);
  return officialSource(named ? a : a + ' ' + String(sentence || ''), url);
}

// A source that can never be used: a competitor or any market-research seller.
function sellerSource(url) {
  const h = hostOf(url);
  return !!h && (isCompetitor(url) || SELLER_RE.test(h));
}

// ---------- does the source page state the sentence's facts? ----------
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH_RE = /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(?:\d{1,2},?\s+)?((?:19|20)\d{2})\b|\b\d{1,2}\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+((?:19|20)\d{2})\b/g;

// The facts a source page must show for a sentence: its distinctive numbers (not years, not single digits), its
// month-and-year dates and the organization's name words.
function keyFacts(c) {
  const text = String(c.sentence || c.claim || '');
  const numbers = [];
  (text.match(/\d[\d,]*(?:\.\d+)?/g) || []).forEach((n) => {
    const v = n.replace(/,/g, '').replace(/\.$/, '');
    if (/^(?:19|20)\d{2}$/.test(v) || v.replace(/\D/g, '').length < 2 || numbers.indexOf(v) >= 0) return;
    numbers.push(v);
  });
  const dates = [];
  let m;
  MONTH_RE.lastIndex = 0;
  while ((m = MONTH_RE.exec(text))) {
    const month = String(m[1] || m[3]).toLowerCase();
    const year = m[2] || m[4];
    if (!dates.some((d) => d.month === month && d.year === year)) dates.push({ month, year });
  }
  const names = orgTokens(c.anchor || text).slice(0, 6);
  return { numbers: numbers.slice(0, 6), dates: dates.slice(0, 3), names };
}

// Page text as it is searched: lower case, thousands separators removed ("35,000" -> "35000").
function searchable(text) {
  return ' ' + String(text || '').toLowerCase().replace(/(\d),(?=\d{3}\b)/g, '$1').replace(/\s+/g, ' ') + ' ';
}

function hasNumber(page, n) {
  const re = new RegExp('(^|[^0-9.])' + n.replace(/\./g, '\\.') + '(?![0-9])');
  return re.test(page);
}

function hasDate(page, d) {
  if (page.indexOf(d.year) < 0) return false;
  const short = d.month.slice(0, 3);
  const num = String(MONTHS.indexOf(d.month) + 1);
  const iso = new RegExp(d.year + '[-/.]0?' + num + '\\b|\\b0?' + num + '[-/.]\\d{1,2}[-/.]' + d.year);
  return page.indexOf(d.month) >= 0 || new RegExp('\\b' + short + '\\b').test(page) || iso.test(page);
}

// Compares a page's text with the sentence. Returns { status, found, missing }:
//   "states"  = the organization and every distinctive number and date of the sentence are on the page;
//   "partial" = the organization is there but a number or date is missing;
//   "missing" = the page does not name the organization, or has none of the sentence's numbers.
function compareText(pageText, c) {
  const page = searchable(pageText);
  const f = keyFacts(c);
  const found = [];
  const missing = [];
  let nameOk = !f.names.length;
  f.names.forEach((n) => { if (page.indexOf(n) >= 0) { nameOk = true; found.push(n); } });
  if (!nameOk) missing.push(f.names.join(' / '));
  let numFound = 0;
  f.numbers.forEach((n) => { if (hasNumber(page, n)) { numFound++; found.push(n); } else missing.push(n); });
  let dateFound = 0;
  f.dates.forEach((d) => {
    const label = d.month.charAt(0).toUpperCase() + d.month.slice(1) + ' ' + d.year;
    if (hasDate(page, d)) { dateFound++; found.push(label); } else missing.push(label);
  });
  let status = 'states';
  if (!nameOk || (f.numbers.length && !numFound)) status = 'missing';
  else if (numFound < f.numbers.length || dateFound < f.dates.length) status = 'partial';
  return { status, found, missing };
}

// Opens the page and compares it with the sentence. Never throws.
// Returns { status: 'states' | 'partial' | 'missing' | 'unread', found, missing, title, error }.
async function pageProof(url, c) {
  const u = String(url || '').trim();
  if (!/^https?:\/\//i.test(u)) return { status: 'unread', found: [], missing: [], title: '', error: 'no address' };
  let pg;
  try {
    pg = await require('./factcheck').readPage(u);
  } catch (e) {
    pg = { ok: false, error: e.message };
  }
  if (!pg || !pg.ok) return { status: 'unread', found: [], missing: [], title: '', error: (pg && pg.error) || 'could not be read' };
  return Object.assign(compareText(pg.title + ' ' + pg.text, c), { title: cap(pg.title || '', 200), error: '' });
}

// One line for people: what the page check found.
function proofNote(p) {
  if (!p) return '';
  if (p.status === 'states') return 'The page was opened and states ' + (p.found.length ? p.found.join(', ') : 'this fact') + '.';
  if (p.status === 'partial') return 'The page was opened: it has ' + (p.found.join(', ') || 'the organization') + ' but not ' + p.missing.join(', ') + '.';
  if (p.status === 'missing') return 'The page was opened but does not mention ' + p.missing.join(', ') + '.';
  return 'The page could not be opened automatically (' + (p.error || 'blocked') + '); open it to confirm.';
}

module.exports = {
  OFFICIAL_HOST_RE, THIRD_PARTY_RE, SELLER_RE, orgTokens, officialSource, officialFor, sellerSource,
  keyFacts, compareText, pageProof, proofNote
};
