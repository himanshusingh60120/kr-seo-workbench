'use strict';

// Publish Check (preview URL) and Live Check (live URL): extract the page, run each check, save to the sheet.
// The browser (public/js/pagereview.js) calls "last" (the saved check of this page, if any), "extract", then each
// "check" kind in parallel (each fits in one function call), "verify" for the facts, and "save".
// Report Snapshot and Table of Contents are checked only in Live Check (the browser skips them for preview pages).
//
// The checks follow the editor's checklist agreed with the owner:
//   1. Spelling in US English.          2. Grammar in US English.
//   3. Facts, verified against OFFICIAL sources only (the organization's own website, government, regulators,
//      institutions). News sites, press-release wires and other third parties are not accepted as sources.
//   4. Exact repetition (the same sentence twice). Conceptual repetition is not checked.
//   5. Internal consistency: no statement may contradict another statement on the page.
// plus links (internal and external; an external link must go to an official source), the image and the text in
// the image (masked values such as X.XX% are fine), meta and the report keywords.
// Only things that must be changed are reported. Every AI finding is tested before it is shown: its quote must
// really be on the page, its fix must change something, and it must state a definite problem.
//
// "decide" records who accepted a correction (the "Issue Decisions" tab, Report = "PAGE <page address>"), and
// "last" returns the saved check with those decisions, so a page that was already checked is shown from the log.

const { handler, HttpError, nowIST, today, hostOf, isCompetitor, isChecker, competitors, cap } = require('../lib/http');
const page = require('../lib/page');
const checks = require('../lib/checks');
const ai = require('../lib/openai');
const P = require('../lib/prompts');
const sheets = require('../lib/sheets');
const FC = require('../lib/factcheck');
const { checkUrls } = require('../lib/linkcheck');

function requirePage(pg) {
  if (!pg || typeof pg !== 'object' || typeof pg.descriptionText !== 'string') throw new HttpError(400, 'Run "extract" first and send the page data.');
  return pg;
}

function requireChecker(req) {
  const user = String((req && req.user) || '').trim();
  if (!isChecker(user)) throw new HttpError(403, 'Checks are run by the check team only. You can read their results in the "Check results" tab.');
  return user;
}

function issue(severity, section, problem, fix, quote) {
  return { severity, section, quote: quote || '', problem, fix: fix || '' };
}

function lowerNorm(s) { return checks.norm(s).toLowerCase().replace(/\s+/g, ' ').trim(); }

// The editor's standard, added in front of every AI task.
const EDITOR = 'EDITORIAL STANDARD (a professional market research publication):\n' +
  '- US English spelling and grammar. A British spelling (colour, organisation, centre, programme, analyse, labour) is an error: give the US form.\n' +
  '- Report only objective errors, never preferences. Do not rewrite a sentence that is already correct.\n' +
  '- No statement may contradict another statement on the page (numbers, dates, names, rankings or plain facts).\n' +
  '- Include an item ONLY when the text must be changed, and put the exact corrected text in "fix".\n' +
  '- Masked values such as X.XX%, XX.X% or USD XX are intentional and are never an error.\n\n';

// ---------- tests every AI finding must pass ----------
// Text reduced to lower-case letters, digits, % and dots, so quotes can be compared whatever the spacing or quote marks.
function plain(s) { return checks.norm(s).toLowerCase().replace(/[^a-z0-9%.]+/g, ' ').replace(/\s+/g, ' ').trim(); }

// The quoted text must really be in the source. The AI sometimes "quotes" words that are not on the page
// (an invented typo, a reworded sentence); such findings are dropped. Very short quotes cannot be judged and stay.
function inSource(quote, src) {
  const pieces = String(quote || '').split(/\.{3,}|\u2026/).map((p) => plain(p).replace(/^[.\s]+|[.\s]+$/g, '')).filter((p) => p.length >= 8);
  if (!pieces.length) return true;
  return pieces.every((p) => src.indexOf(p.slice(0, 120)) >= 0);
}

function grounded(list, sourceText) {
  const src = plain(sourceText);
  return (list || []).filter((x) => inSource(x.quote, src));
}

const SOFT_FIX_RE = /^(?:please\s+)?(?:double-?check|verify|confirm|ensure|review|recheck)\b/i;
const HARD_RE = /\b(?:mismatch\w*|differ\w*|contradict\w*|conflict\w*|incorrect|wrong|instead of|typo\w*|misspel\w*|duplicat\w*|does not match|doesn't match|missing|extra)\b/i;
const NOT_ELSEWHERE_RE = /\bnot (?:supported|mentioned|given|stated|provided)\b[^.]{0,60}\b(?:elsewhere|anywhere else|in the (?:description|main text|report))\b/i;

// A real finding changes the text, states a definite problem, and is not just "this figure appears only once".
function real(list) {
  return (list || []).filter((x) => {
    if (x.quote && x.fix && plain(x.quote) === plain(x.fix)) return false;
    if (NOT_ELSEWHERE_RE.test(x.problem)) return false;
    if (SOFT_FIX_RE.test(x.fix || '') && !HARD_RE.test(x.problem)) return false;
    return true;
  });
}

// The key companies list ends where the developments heading starts.
function companyNames(pg) {
  return checks.keyCompanies(pg.descriptionText).filter((c) => !/\bdevelopments?\s*:?$/i.test(c));
}

// The infographic check needs the page's figures, which sit all through the description (regional values come
// near the end). This keeps the opening text and every later sentence that holds a figure.
function figuresDigest(text) {
  const t = String(text || '');
  if (t.length <= 8500) return t;
  const rest = t.slice(3000).split(/(?<=[.!?])\s+|\n+/).filter((s) => /\d/.test(s) && /(USD|\$|%|million|billion|CAGR)/i.test(s));
  return (t.slice(0, 3000) + '\n...\nOther sentences with figures:\n' + rest.join('\n')).slice(0, 8800);
}

// Infographic: masked values (XX.X%) are intentional and numbers the content does not mention are fine.
const IMAGE_SKIP_RE = /\b(?:font|bold|styl\w*|layout|clarity|clarif\w*|label\w*|unspecified|does not specify|not specified|placeholder\w*|masked|uncorroborated|unsupported)\b|\bnot (?:given|mentioned|stated|specified|included|present|provided|confirmed|verifiable) in the description\b|\bnot in the description\b|\bdoes not (?:provide|give|mention|state|include)\b|\bnot (?:mentioned|supported|given|stated)\b[^.]{0,40}\bdescription\b|\bcannot be verified\b|\bnot verifiable\b|\bshould be verified\b|\bseems unusually\b|\bno contradictory\b|\bmay create confusion\b|\b[x]{1,3}(?:[.,][x]{1,3})?\s?%|\$\s?x{1,3}/i;
const TOC_SKIP_RE = /compan(?:y|ies)|key players?|table of contents?["'\s]*(?:heading|label|title)|["']table of content["']/i;
// Labels of the website's own tabs are not part of the report text.
const NAV_LABEL_RE = /^(?:table of contents?|report snapshot|description)$/;

// ---------- official sources ----------
// Government, regulator and institution websites.
const OFFICIAL_HOST_RE = /\.(?:gov|mil|int|edu)(?:\.[a-z]{2})?$|\.(?:gc\.ca|gouv\.fr|nic\.in|go\.jp|go\.kr|gob\.[a-z]{2}|ac\.[a-z]{2})$|(?:^|\.)(?:europa\.eu|un\.org|who\.int|oecd\.org|iea\.org|worldbank\.org|imf\.org|wto\.org|opec\.org|irena\.org)$/;
// Well-known third parties (used when the link text names no organization to compare with).
const THIRD_PARTY_RE = /(?:wikipedia|prnewswire|businesswire|globenewswire|einpresswire|accesswire|openpr|reuters|bloomberg|yahoo|forbes|medium|linkedin|statista|cnbc|marketwatch|investopedia|facebook|twitter|x\.com|youtube|blogspot|wordpress|substack|quora|reddit)/;
// Words that do not identify an organization.
const ORG_STOP = new Set(('the and for with from inc incorporated ltd limited llc plc corp corporation company companies group holdings holding international ' +
  'global national oil gas energy power petroleum natural technologies technology systems solutions services industries industry research market ' +
  'markets bank ministry department agency administration authority commission association organization council institute university according report ' +
  'january february march april may june july august september october november december based new announced').split(' '));

// The words and short forms that should appear in an organization's own web address: "Baker Hughes Company (KOC)"
// -> baker, hughes, koc. Short forms written in capitals count from 3 letters, other words from 4.
function orgTokens(text) {
  const out = new Set();
  const t = String(text || '');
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
function officialSource(orgText, url) {
  const h = hostOf(url);
  if (!h) return false;
  if (OFFICIAL_HOST_RE.test(h)) return true;
  const flat = h.replace(/[^a-z0-9]/g, '');
  return orgTokens(orgText).some((t) => flat.indexOf(t) >= 0);
}

// ---------- exact repetition ----------
const ABBR_RE = /(?:\b(?:U\.S|U\.K|U\.A\.E|E\.U|Inc|Ltd|Corp|Co|Dr|Mr|Mrs|Ms|St|No|vs|approx|est|Jr|Sr|Pvt|Plc|Bros|e\.g|i\.e|Fig)|\b[A-Z])\.$/;

function sentencesOf(line) {
  const out = [];
  let cur = '';
  String(line || '').split(/(?<=[.!?])\s+(?=["'(\[]?[A-Z0-9])/).forEach((p) => {
    cur = cur ? cur + ' ' + p : p;
    if (ABBR_RE.test(cur)) return;
    out.push(cur.trim());
    cur = '';
  });
  if (cur) out.push(cur.trim());
  return out;
}

// The same sentence written twice in the description. The Key Market Highlights list restates the body on
// purpose, and FAQ answers may repeat the description, so neither counts as repetition.
function repeatedSentences(text) {
  const seen = new Map();
  let inHighlights = false;
  String(text || '').split('\n').forEach((raw) => {
    const line = raw.trim();
    if (!line || line.indexOf('[IMAGE') === 0) return;
    if (/^#{1,6} /.test(line)) { inHighlights = /key (market )?highlights/i.test(line); return; }
    if (inHighlights) return;
    sentencesOf(line.replace(/^- /, '')).forEach((s) => {
      const key = s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      if (key.length < 35 || key.split(' ').length < 6) return;
      if (!seen.has(key)) seen.set(key, { text: s, n: 0 });
      seen.get(key).n++;
    });
  });
  const out = [];
  seen.forEach((v) => {
    if (v.n < 2) return;
    out.push(issue('warning', 'Repeated sentence', 'This sentence appears ' + v.n + ' times in the description.', 'Keep it once and remove the repeat.', v.text.slice(0, 380)));
  });
  return out;
}

const KINDS = {
  async data(pg) {
    const det = checks.figuresCheck(pg.descriptionText);
    const lintData = checks.lint(pg.descriptionText).filter((i) => i.category === 'data');
    const out = await ai.chatJSON({
      system: P.qcSystem(),
      user: EDITOR + 'Also report two statements that contradict each other even when no number is involved (for example two different companies named as the acquirer in the same deal, or a region called both the largest and the second largest). Quote one statement and name the other in "problem".\n\n' + P.dataTask(pg, det.figures)
    });
    const found = grounded(real(checks.normIssues(out.issues, 'Description')), pg.descriptionText + '\n' + checks.faqText(pg.faqs));
    return checks.result(det.issues.concat(lintData, found), { figures: det.figures });
  },

  async faq(pg) {
    const issues = [];
    const companies = companyNames(pg);
    const faqs = pg.faqs || [];
    if (!faqs.length) {
      issues.push(issue('warning', 'FAQs', 'No FAQs were found on the page.', 'Add the standard FAQs (growth, drivers, key players, challenges, fastest-growing region, opportunities).'));
      return checks.result(issues, { companies });
    }
    const kp = faqs.find((f) => /key (players|companies)|major (players|companies)|leading (players|companies)/i.test(f.q));
    if (companies.length && kp) {
      companies.forEach((c) => {
        if (kp.a.indexOf(c) < 0) issues.push(issue('error', 'FAQ: key players', '"' + c + '" is in the key companies list but missing, or named differently, in the FAQ key players answer.', 'Use the exact name "' + c + '" in the FAQ answer.', c));
      });
    }
    const out = await ai.chatJSON({ system: P.qcSystem(), user: EDITOR + P.faqTask(pg, companies) });
    const desc = lowerNorm(pg.descriptionText);
    // An FAQ answer that repeats the description word for word cannot contradict it.
    const ai2 = grounded(real(checks.normIssues(out.issues, 'FAQs')), checks.faqText(faqs) + '\n' + pg.descriptionText).filter((x) => {
      const q = lowerNorm(x.quote);
      return !(q.length > 40 && desc.indexOf(q.slice(0, 220)) >= 0 && /conflict|mismatch|differ|instead|incorrect|inconsistent|contradict|mix/i.test(x.problem));
    });
    return checks.result(issues.concat(ai2), { companies, faqCount: faqs.length });
  },

  // Spelling and grammar in US English.
  async language(pg) {
    const text = pg.descriptionText + '\n\nFAQS:\n' + checks.faqText(pg.faqs);
    const lint = checks.lint(text).filter((i) => i.category !== 'data');
    const out = await ai.chatJSON({
      system: P.qcSystem(),
      user: EDITOR + 'Check subject-verb agreement, tense, articles, prepositions, pronouns, singular and plural agreement, sentence fragments and run-ons, parallelism, comparative and superlative forms, punctuation that changes the grammar, and the same term spelled or capitalised two ways. Do not flag correct industry terms because a general dictionary lacks them.\n\n' + P.languageTask(text)
    });
    const found = grounded(real(checks.normIssues(out.issues, 'Description')), text).filter((x) => !NAV_LABEL_RE.test(plain(x.quote)));
    return checks.result(lint.concat(found));
  },

  // Exact repetition only (no AI).
  async repeat(pg) {
    return checks.result(repeatedSentences(pg.descriptionText));
  },

  async image(pg) {
    const issues = [];
    const h1 = String(pg.h1 || '').trim();
    const content = (pg.images || []).filter((i) => !i.standard && /\.(jpe?g|png|webp|gif)(\?|$)/i.test(i.src));
    (pg.images || []).forEach((img) => {
      if (!img.alt) issues.push(issue(img.standard ? 'warning' : 'error', 'Image alt text', 'Image has no alt text: ' + img.src, img.standard ? 'Add a short descriptive alt text.' : 'Add alt "' + h1 + ' Size & Share, By Revenue, <forecast period>".'));
    });
    if (!content.length) {
      issues.push(issue('error', 'Infographic', 'No infographic image was found in the description.', 'Add the market infographic below the Overview section.'));
      return checks.result(issues, { images: [] });
    }
    const figures = checks.marketFigures(pg.descriptionText);
    const forImage = Object.assign({}, pg, { descriptionText: figuresDigest(pg.descriptionText) });
    const transcripts = [];
    for (const img of content.slice(0, 2)) {
      if (img.alt && h1 && img.alt.toLowerCase().indexOf(h1.toLowerCase()) < 0) issues.push(issue('warning', 'Image alt text', 'Alt text "' + img.alt + '" does not contain the market name "' + h1 + '".', 'Use "' + h1 + ' Size & Share, By Revenue, ' + (figures.period ? figures.period.join('-') : '<forecast period>') + '".', img.alt));
      try {
        const out = await ai.chatJSON({ system: P.qcSystem(), user: EDITOR + 'Also report a misspelled word in the image text.\n\n' + P.imageTask(forImage, figures, img.alt), images: [img.src] });
        transcripts.push({ src: img.src, alt: img.alt, text: String(out.transcription || '') });
        real(checks.normIssues(out.issues, 'Infographic'))
          .filter((x) => !IMAGE_SKIP_RE.test(x.problem + ' ' + x.quote + ' ' + x.fix))
          .forEach((x) => issues.push(Object.assign({}, x, { severity: x.severity === 'warning' ? 'check' : x.severity })));
      } catch (e) {
        issues.push(issue('check', 'Infographic', 'The image could not be read automatically (' + e.message + '): ' + img.src, 'Check the infographic manually.'));
      }
    }
    return checks.result(issues, { images: transcripts });
  },

  async meta(pg) {
    const issues = [];
    const m = pg.meta || {};
    const kw = String(pg.h1 || '').trim();
    const kwl = kw.toLowerCase();
    const add = (severity, problem, fix, quote) => issues.push(issue(severity, 'Meta & SEO', problem, fix, quote));
    if (!m.title) add('error', 'Meta title is missing.', 'Add a 50-60 character meta title that starts with the market name.');
    else {
      if (m.title.length > 60) add('warning', 'Meta title is ' + m.title.length + ' characters (over 60) and may be cut off in Google.', 'Shorten it to 50-60 characters.', m.title);
      if (m.title.length < 30) add('check', 'Meta title is only ' + m.title.length + ' characters.', 'Use 50-60 characters with the market name and end year.', m.title);
      if (kwl && m.title.toLowerCase().indexOf(kwl) < 0) add('warning', 'Meta title does not contain the H1 "' + kw + '".', 'Start the title with "' + kw + '".', m.title);
    }
    if (!m.description) add('error', 'Meta description is missing.', 'Add a 140-160 character description with the market size and CAGR.');
    else {
      if (m.description.length > 160) add('warning', 'Meta description is ' + m.description.length + ' characters (over 160).', 'Trim it to 140-160 characters.', m.description);
      if (m.description.length < 70) add('check', 'Meta description is only ' + m.description.length + ' characters.', 'Use 140-160 characters with the market size and CAGR.', m.description);
      if (kwl && m.description.toLowerCase().indexOf(kwl) < 0) add('warning', 'Meta description does not mention the market name.', 'Include "' + kwl + '".', m.description);
      const desc = checks.norm(pg.descriptionText).toLowerCase();
      (m.description.match(/USD [\d.,]+ (?:trillion|billion|million)|[\d.]+ ?%/gi) || []).forEach((tok) => {
        if (desc.indexOf(checks.norm(tok).toLowerCase()) < 0) add('error', 'Meta description figure "' + tok + '" does not appear in the report description.', 'Update the meta description to match the Overview figures.', m.description);
      });
    }
    if (!kw) add('error', 'No H1 found on the page.', 'Add the market name as the H1.');
    if (pg.h1Count > 1) add('warning', 'The page has ' + pg.h1Count + ' H1 tags.', 'Keep a single H1.');
    const headings = pg.headings || [];
    const ov = headings.find((h) => /overview$/i.test(h.text));
    if (pg.descriptionFound && !ov) add('warning', 'No "<Market> Overview" heading found in the description.', 'Add an H2 "' + kw + ' Overview".');
    else if (ov) {
      if (ov.level !== 2) add('warning', 'The Overview heading is H' + ov.level + ', not H2.', 'Make "' + ov.text + '" an H2.', ov.text);
      if (kwl && ov.text.toLowerCase().indexOf(kwl) < 0) add('warning', 'Overview heading "' + ov.text + '" does not include the market name.', 'Rename it "' + kw + ' Overview".', ov.text);
    }
    if (pg.descriptionFound && !headings.some((h) => h.level === 2)) add('error', 'The description has no H2 headings.', 'Use H2 for main sections and H3 for the questions.');
    if (pg.descriptionFound && !headings.some((h) => h.level === 3)) add('warning', 'The description has no H3 headings.', 'Use H3 for the question headings under each section.');
    if (!m.canonical) add('warning', 'Canonical tag is missing.', 'Add a canonical pointing to the live /report/ URL.');
    else if (/\/preview\//.test(m.canonical)) add('error', 'Canonical points to a preview URL: ' + m.canonical, 'The canonical must be the live /report/ URL.');
    if (!pg.preview && /noindex/i.test(m.robots || '')) add('error', 'Live page has robots "' + m.robots + '".', 'Remove noindex so the page can rank.');
    if (pg.faqsLdCount && (pg.faqs || []).length && pg.faqsLdCount !== pg.faqs.length) add('check', 'FAQ schema has ' + pg.faqsLdCount + ' questions but ' + pg.faqs.length + ' are visible.', 'Keep the FAQ schema in sync with the visible FAQs.');
    return checks.result(issues, { meta: m });
  },

  // Internal and external links. An external link must go to an official source: the organization's own website,
  // or a government, regulator or institution website. Third-party sites are flagged.
  async links(pg) {
    const uniq = [];
    const seen = new Set();
    (pg.links || []).forEach((l) => { if (l && l.href && !seen.has(l.href)) { seen.add(l.href); uniq.push(l); } });
    const list = uniq.slice(0, 40);
    const res = await checkUrls(list.map((l) => l.href), 8);
    const issues = [];
    list.forEach((l, i) => {
      const r = res[i] || {};
      const h = hostOf(l.href);
      const competitor = isCompetitor(l.href);
      if (competitor) issues.push(issue('error', 'Links', 'Links to a competitor site (' + h + ').', 'Replace it with the official source (the organization\'s own page, or the regulator or government page).', l.text));
      if (/^http:\/\//i.test(l.href)) issues.push(issue('warning', 'Links', 'Insecure http:// link: ' + l.href, 'Use the https:// version.', l.text));
      if (l.internal && /\/preview\//.test(l.href)) issues.push(issue('error', 'Links', 'Link points to a preview URL: ' + l.href, 'Link to the live page instead.', l.text));
      if (String(l.text || '').trim().length < 3) issues.push(issue('warning', 'Links', 'Anchor text "' + l.text + '" is too short (link: ' + l.href + ').', 'Put the link on a descriptive phrase, such as the organization name.', l.text));
      if (!l.internal && !competitor && h) {
        const named = orgTokens(l.text).length > 0;
        const thirdParty = named ? !officialSource(l.text, l.href) : (!OFFICIAL_HOST_RE.test(h) && THIRD_PARTY_RE.test(h));
        if (thirdParty) {
          issues.push(issue('warning', 'External link', 'The link on "' + l.text + '" goes to ' + h + ', which is not the organization\'s own website or a government or regulator website.',
            'Link the official source instead: the organization\'s own press release, newsroom or report page.', l.text));
        }
      }
      if (!r.ok) {
        const blocked = [401, 403, 405, 429, 999].indexOf(r.status) >= 0;
        issues.push(issue(blocked ? 'check' : 'error', 'Links',
          blocked ? 'Link returned HTTP ' + r.status + ' (the site may block automated checks): ' + l.href : 'Broken link (' + (r.status || r.error || 'no response') + '): ' + l.href,
          blocked ? 'Open the link manually to confirm it works.' : 'Replace it with a working source URL.', l.text));
      } else if (r.redirected && hostOf(r.finalUrl) && hostOf(r.finalUrl) !== h) {
        issues.push(issue('check', 'Links', 'Link redirects to another site: ' + l.href + ' -> ' + r.finalUrl, 'Confirm the destination still supports the claim and link the final URL.', l.text));
      }
    });
    if (!list.length) issues.push(issue('check', 'Links', 'No links were found in the description.', 'Add official source links for statistics, regulations and company developments, plus internal links to related reports.'));
    return checks.result(issues, { checked: list.length, links: list.map((l, i) => ({ href: l.href, text: l.text, internal: l.internal, status: (res[i] || {}).status, ok: !!(res[i] || {}).ok })) });
  },

  async snapshot(pg) {
    const s = pg.snapshot || {};
    if (!s.text) return checks.result([issue('check', 'Report Snapshot', 'The Report Snapshot tab could not be read' + (s.error ? ' (' + s.error + ')' : '') + '.', 'Open the Snapshot tab and confirm it loads.')], { url: s.url || '' });
    const figures = checks.marketFigures(pg.descriptionText);
    const out = await ai.chatJSON({ system: P.qcSystem(), user: EDITOR + P.snapshotTask(pg, figures) });
    // A snapshot finding must quote the snapshot itself.
    return checks.result(grounded(real(checks.normIssues(out.issues, 'Report Snapshot')), s.text), { url: s.url });
  },

  async toc(pg) {
    const t = pg.toc || {};
    if (!t.text) return checks.result([issue('check', 'Table of Contents', 'The Table of Contents tab could not be read' + (t.error ? ' (' + t.error + ')' : '') + '.', 'Open the TOC tab and confirm it loads.')], { url: t.url || '' });
    const figures = checks.marketFigures(pg.descriptionText);
    const out = await ai.chatJSON({ system: P.qcSystem(), user: EDITOR + P.tocTask(pg, figures) });
    // A TOC finding must quote the TOC itself; findings that quote the description belong to the other checks.
    const list = grounded(real(checks.normIssues(out.issues, 'Table of Contents')), t.text).filter((x) => !TOC_SKIP_RE.test(x.problem + ' ' + x.quote));
    return checks.result(list, { url: t.url });
  }
};

const COLUMNS = {
  data: 'Data Consistency', facts: 'Facts', faq: 'FAQs', image: 'Image', language: 'Spelling & Grammar',
  meta: 'Meta & SEO', links: 'Links', snapshot: 'Snapshot', toc: 'TOC'
};

function summarize(r) {
  if (!r) return 'Not run';
  if (r.status === 'Skipped') return r.note || 'Skipped';
  if (r.error) return 'ERROR: ' + r.error;
  const list = r.issues || [];
  if (!list.length) return 'OK';
  return list.map((x, i) => (i + 1) + '. [' + x.severity + '] ' + (x.section ? x.section + ': ' : '') + x.problem + (x.fix ? ' -> ' + x.fix : '') + (x.quote ? ' | "' + x.quote + '"' : '')).join('\n');
}

function normUrl(u) {
  return String(u || '').toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, '').replace(/\/(preview\/)?(report|snapshot|toc)\//, '/').replace(/\/+$/, '');
}

// ---------- facts against official sources ----------
const LABELS = ['Verified', 'Likely accurate', 'Needs verification', 'Incorrect', 'Outdated'];
// How each finding is stored in the Fact Cache (which keeps the older verdict names).
const CACHE_VERDICT = { 'Verified': 'Supported', 'Likely accurate': 'Supported', 'Incorrect': 'Contradicted', 'Outdated': 'Contradicted', 'Needs verification': 'Unverifiable' };

function normLabel(v) {
  const s = String(v || '').toLowerCase();
  if (s.indexOf('outdated') >= 0) return 'Outdated';
  if (s.indexOf('incorrect') >= 0 || s.indexOf('contradict') >= 0 || s.indexOf('false') >= 0) return 'Incorrect';
  if (s.indexOf('likely') >= 0 || s.indexOf('partial') >= 0) return 'Likely accurate';
  if (s.indexOf('verified') >= 0 && s.indexOf('needs') < 0 || s.indexOf('support') >= 0) return 'Verified';
  return 'Needs verification';
}

function officialSystem() {
  return 'You are a senior fact-checker for a professional market research and business publication. Use web search. Today is ' + today() + '. Respond with JSON only, no prose.';
}

function officialTask(c) {
  return 'Fact-check the claim below.\n' +
    'Use ONLY official, primary sources: the named organization\'s own website (newsroom, press releases, investor relations, annual reports, regulatory filings), government and regulator websites, and official publications of institutions. ' +
    'Do NOT rely on news sites, press-release wires, blogs, Wikipedia, aggregators or market-research sellers (' + competitors().join(', ') + ', kingsresearch.com). If only such sources exist, the verdict is "Needs verification".\n' +
    'Check the names and their spelling, job titles, company and product names, parent and subsidiary relations, dates, numbers, units and currencies.\n' +
    'Verdicts:\n' +
    '- "Verified": an official source confirms the claim as written.\n' +
    '- "Likely accurate": an official source supports it but does not state every detail.\n' +
    '- "Incorrect": an official source states a different name, date, number or fact. Give the corrected statement.\n' +
    '- "Outdated": it was true, but an official source shows it has since changed. Give the current fact.\n' +
    '- "Needs verification": no official source was found.\n' +
    'Rules: judge only what the sentence says. If your correction states what the sentence already states, the verdict is "Verified". Never invent a source, a number, a name, a date or a correction. If you are not sure, use "Needs verification".\n' +
    'Return {"results":[{"id":' + JSON.stringify(c.id) + ',"verdict":"Verified|Likely accurate|Incorrect|Outdated|Needs verification","correction":"","source_url":"https://...","source_title":"","note":"one line: what the official source says"}]}\n\n' +
    'CLAIM: ' + cap(c.claim, 600) + '\nSENTENCE IN THE ARTICLE: "' + cap(c.sentence, 900) + '"';
}

async function verifyOfficial(c) {
  const res = await ai.webSearchJSON({ instructions: officialSystem(), input: officialTask(c) });
  const d = res.data || {};
  const raw = Array.isArray(d.results) ? d.results : (d.verdict ? [d] : []);
  const r = raw[0] || {};
  let label = normLabel(r.verdict);
  let url = String(r.source_url || '').trim();
  const title = String(r.source_title || '');
  let note = String(r.note || '').replace(/\s+/g, ' ').trim();
  let correction = String(r.correction || '').replace(/\s+/g, ' ').trim();
  if (url && (!/^https?:\/\//i.test(url) || isCompetitor(url) || /kingsresearch\.com/i.test(url))) url = '';
  if ((label === 'Incorrect' || label === 'Outdated') && FC.falseAlarm(c.claim, c.sentence, correction)) {
    label = 'Verified';
    correction = '';
    note = (note ? note + ' ' : '') + '(The suggested correction matched the text, so it was treated as verified.)';
  }
  if (!res.searched) {
    label = 'Needs verification';
    correction = '';
    url = '';
    note = 'Web search was not available' + (res.searchError ? ' (' + res.searchError + ')' : '') + ', so no official source could be read.';
  } else if (label !== 'Needs verification' && !(url && officialSource(String(c.anchor || '') + ' ' + String(c.sentence || ''), url))) {
    // The verdict stands only on an official source.
    note = (url ? 'Only a third-party source was found (' + hostOf(url) + '), which is not accepted. ' : 'No official source was given. ') + note;
    label = 'Needs verification';
    correction = '';
    url = '';
  }
  if (label === 'Needs verification') url = '';
  return {
    id: c.id, engine: 'official', label, verdict: CACHE_VERDICT[label], correction,
    sourceUrl: url, sourceTitle: url ? title : '', note: '[' + label + '] ' + note,
    confidence: null, cited: false, searched: !!res.searched, searchError: res.searchError || ''
  };
}

function plainKey(s, max) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, max || 200); }

// The current decision for every finding of one page (the latest row wins).
async function readDecisions(target) {
  const rows = await sheets.readTab('DECISIONS');
  const report = 'PAGE ' + target;
  const latest = new Map();
  rows.forEach((r) => {
    const key = String(r['Key'] || '').trim();
    if (!key || String(r['Report'] || '').trim() !== report) return;
    latest.set(key, { key, decision: String(r['Decision'] || ''), by: String(r['By'] || ''), at: String(r['At'] || '') });
  });
  return Array.from(latest.values());
}

module.exports = handler({
  async extract(b) {
    return page.extract(b.url);
  },

  async check(b) {
    const kind = String(b.kind || '');
    if (!Object.prototype.hasOwnProperty.call(KINDS, kind)) throw new HttpError(400, 'Unknown check "' + kind + '".');
    return KINDS[kind](requirePage(b.page));
  },

  // Verifies up to 3 facts against official sources (OpenAI web search), each on its own so sources are not mixed
  // up. Definite findings are remembered in the Fact Cache; "Needs verification" is not, so it is tried again.
  async verify(b, req) {
    requireChecker(req);
    const claims = (Array.isArray(b.claims) ? b.claims : []).filter((c) => c && c.claim).slice(0, 3);
    if (!claims.length) return { results: [] };
    const results = await Promise.all(claims.map((c) => verifyOfficial(c).catch((e) => ({
      id: c.id, engine: 'official', label: 'Needs verification', verdict: 'Unverifiable', correction: '', sourceUrl: '', sourceTitle: '',
      note: '[Needs verification] The check failed: ' + e.message, confidence: null, cited: false, searched: false, searchError: e.message
    }))));
    try { await FC.saveCache(claims, results.filter((r) => r.label !== 'Needs verification'), String(b.reportName || '')); } catch (e) { /* a sheet error must not fail the check */ }
    return { results, labels: LABELS };
  },

  // The saved check of this page (the newest row for this address), with who accepted which correction.
  async last(b, req) {
    requireChecker(req);
    const mode = b.mode === 'live' ? 'live' : 'publish';
    const target = normUrl(b.url);
    if (!target) throw new HttpError(400, 'Enter the page URL.');
    const both = await Promise.all([sheets.readTab(mode === 'live' ? 'LIVE' : 'PUBLISH'), readDecisions(target)]);
    let hit = null;
    both[0].forEach((r) => { if (normUrl(r['URL']) === target) hit = r; });
    if (!hit) return { found: false, decisions: both[1] };
    const sections = {};
    Object.keys(COLUMNS).forEach((k) => { sections[k] = String(hit[COLUMNS[k]] || ''); });
    return {
      found: true,
      at: String(hit['Checked At'] || ''),
      by: String(hit['Checked By'] || ''),
      status: String(hit['Status'] || ''),
      total: Number(hit['Total Issues']) || 0,
      url: String(hit['URL'] || ''),
      report: String(hit['Report Name'] || ''),
      sections,
      decisions: both[1]
    };
  },

  // Records that the signed-in person accepted a correction (or took the acceptance back).
  async decide(b, req) {
    const by = requireChecker(req);
    const target = normUrl(b.url);
    if (!target) throw new HttpError(400, 'The page URL is missing.');
    const decision = ['Accepted', 'Not accepted'].indexOf(b.decision) >= 0 ? b.decision : '';
    if (!decision) throw new HttpError(400, 'Unknown decision.');
    const key = plainKey(b.key);
    if (!key) throw new HttpError(400, 'This finding has no text to remember it by.');
    const at = nowIST();
    await sheets.appendRows('DECISIONS', [{
      'At': at,
      'By': by,
      'Report': 'PAGE ' + target,
      'Decision': decision,
      'Section': String(b.section || ''),
      'Severity': String(b.severity || ''),
      'Problem': cap(String(b.problem || '') + (b.fix ? ' -> ' + String(b.fix) : ''), 1000),
      'Quote': cap(b.quote, 600),
      'Key': key
    }]);
    return { key, decision, by, at };
  },

  async save(b, req) {
    const mode = b.mode === 'live' ? 'live' : 'publish';
    const results = b.results || {};
    let total = 0;
    let errors = 0;
    let warnings = 0;
    const row = {
      'Checked At': nowIST(),
      'URL': String(b.url || ''),
      'Report Name': String(b.reportName || ''),
      'Checked By': String((req && req.user) || b.user || '')
    };
    Object.keys(COLUMNS).forEach((k) => {
      const r = results[k];
      row[COLUMNS[k]] = summarize(r);
      (r && r.issues ? r.issues : []).forEach((x) => {
        total++;
        if (x.severity === 'error') errors++;
        else if (x.severity === 'warning') warnings++;
      });
    });
    const status = errors ? 'Fix required' : (warnings ? 'Review' : 'Pass');
    row['Status'] = status;
    row['Total Issues'] = total;
    await sheets.appendRows(mode === 'live' ? 'LIVE' : 'PUBLISH', [row]);

    if (mode === 'live') {
      const research = await sheets.readTab('RESEARCH');
      const target = normUrl(b.url);
      const reqTarget = normUrl(b.requestedUrl);
      const hit = research.find((r) => r['Live URL'] && (normUrl(r['Live URL']) === target || normUrl(r['Live URL']) === reqTarget));
      if (hit) {
        await sheets.updateCells('RESEARCH', [{ row: hit._row, data: { 'Last Live Check': row['Checked At'], 'Live Check Summary': status + ' - ' + total + ' issue(s): ' + errors + ' errors, ' + warnings + ' warnings' } }]);
      }
    }
    return { saved: true, status, total, errors, warnings, sheet: mode === 'live' ? 'Live Check' : 'Publish Check', at: row['Checked At'], by: row['Checked By'] };
  }
});
