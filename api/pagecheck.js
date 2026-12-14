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

const { handler, HttpError, nowIST, today, hostOf, isCompetitor, isChecker, competitors, cap, pool } = require('../lib/http');
const page = require('../lib/page');
const checks = require('../lib/checks');
const ai = require('../lib/openai');
const P = require('../lib/prompts');
const sheets = require('../lib/sheets');
const FC = require('../lib/factcheck');
const jev = require('../lib/jev');
const web = require('../lib/search');
const SRC = require('../lib/sources');
const BUDGET = require('../lib/budget');
const STD = require('../lib/standards');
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
// A region or country named in a finding.
const REGION_WORD_RE = /\b(?:north america|europe|asia[- ]pacific|middle east|africa|latin america|south (?:&|and) central america|south america|china|india|japan|germany|u\.s\.|united states)\b/i;
// Labels of the website's own tabs are not part of the report text.
const NAV_LABEL_RE = /^(?:table of contents?|report snapshot|description)$/;

// ---------- official sources ----------
// The rules live in lib/sources.js, shared with the RD fact-check and the link suggestions.
const { OFFICIAL_HOST_RE, THIRD_PARTY_RE, orgTokens, officialSource } = SRC;

// The FAQ rules that need no AI: the page has FAQs, and every key company is named exactly in the key players answer.
function faqExact(pg) {
  const issues = [];
  const companies = companyNames(pg);
  const faqs = pg.faqs || [];
  if (!faqs.length) {
    issues.push(issue('warning', 'FAQs', 'No FAQs were found on the page.', 'Add the standard FAQs (growth, drivers, key players, challenges, fastest-growing region, opportunities).'));
    return { issues, companies };
  }
  const kp = faqs.find((f) => /key (players|companies)|major (players|companies)|leading (players|companies)/i.test(f.q));
  if (companies.length && kp) {
    // Compared without case, spacing, "&"/"and" or a trailing full stop ("Texas Instruments Incorporated.").
    const nameKey = (x) => String(x || '').toLowerCase().replace(/&/g, ' and ').replace(/[.,]+(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
    const answer = ' ' + nameKey(kp.a) + ' ';
    companies.forEach((c) => {
      if (answer.indexOf(' ' + nameKey(c) + ' ') < 0) issues.push(issue('error', 'FAQ: key players', '"' + c + '" is in the key companies list but missing, or named differently, in the FAQ key players answer.', 'Use the exact name "' + c + '" in the FAQ answer.', c));
    });
  }
  return { issues, companies };
}

// The sentence of the description that holds this link text (its facts are what the linked page must state).
function sentenceWith(text, linkText) {
  const lt = String(linkText || '').trim().toLowerCase();
  if (!lt) return '';
  const line = String(text || '').split('\n').find((l) => l.toLowerCase().indexOf(lt) >= 0) || '';
  return sentencesOf(line.replace(/^[-#\s]+/, '')).find((s) => s.toLowerCase().indexOf(lt) >= 0) || line;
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
    const found = STD.crossCategory(grounded(real(checks.normIssues(checks.aiList(out), 'Description')), pg.descriptionText + '\n' + checks.faqText(pg.faqs)), pg.descriptionText);
    return checks.result(det.issues.concat(lintData, checks.collapse(found)), { figures: det.figures });
  },

  async faq(pg) {
    const ex = faqExact(pg);
    const issues = ex.issues;
    const companies = ex.companies;
    const faqs = pg.faqs || [];
    if (!faqs.length) return checks.result(issues, { companies });
    const out = await ai.chatJSON({ system: P.qcSystem(), user: EDITOR + P.faqTask(pg, companies) });
    const desc = lowerNorm(pg.descriptionText);
    // An FAQ answer that repeats the description word for word cannot contradict it.
    const ai2 = STD.crossCategory(grounded(real(checks.normIssues(checks.aiList(out), 'FAQs')), checks.faqText(faqs) + '\n' + pg.descriptionText), pg.descriptionText).filter((x) => {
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
    const found = checks.collapse(STD.crossCategory(grounded(real(checks.normIssues(checks.aiList(out), 'Description')), text).filter((x) => !NAV_LABEL_RE.test(plain(x.quote))), pg.descriptionText));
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
        real(checks.normIssues(checks.aiList(out), 'Infographic'))
          .filter((x) => !IMAGE_SKIP_RE.test(x.problem + ' ' + x.quote + ' ' + x.fix))
          // A regional figure in the image compared with the market's figure is not a contradiction (house rules).
          .filter((x) => !(REGION_WORD_RE.test(x.quote) && !REGION_WORD_RE.test(String(x.problem).split(String(x.quote)).join(' '))))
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
    // The H1's short form in brackets ("Integrated Platform as a Service (IPaaS) Market") is not required in the meta.
    const kwl = kw.toLowerCase().replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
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
    // The report description's structure against market research standards (exact rules, no AI; lib/standards.js).
    // Saved with Meta & SEO, so the sheet keeps its columns.
    return checks.result(issues.concat(STD.structureCheck(pg)), { meta: m });
  },

  // Internal and external links. An external link must go to an official source: the organization's own website,
  // or a government, regulator or institution website. Third-party sites are flagged.
  // Every official external link is also opened (no AI): its page must state the sentence's own names, numbers and
  // dates, and a link to a home page instead of the page that states the fact is flagged.
  async links(pg) {
    const uniq = [];
    const seen = new Set();
    (pg.links || []).forEach((l) => { if (l && l.href && !seen.has(l.href)) { seen.add(l.href); uniq.push(l); } });
    const list = uniq.slice(0, 40);
    // Status first; then the pages of the links that answered are read (one site is not asked twice at once).
    const res = await checkUrls(list.map((l) => l.href), 8);
    const toProve = list.map((l, i) => ({ l, i })).filter((x) => (res[x.i] || {}).ok && !x.l.internal && !isCompetitor(x.l.href) && SRC.officialFor(x.l.text, sentenceWith(pg.descriptionText, x.l.text), x.l.href)).slice(0, 12);
    const proved = await pool(toProve, 6, (x) => SRC.pageProof(x.l.href, { sentence: sentenceWith(pg.descriptionText, x.l.text), anchor: x.l.text }));
    const proofs = new Map(toProve.map((x, k) => [x.i, proved[k]]));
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
        let path = '/';
        try { path = new URL(l.href).pathname; } catch (e) { /* keep "/" */ }
        if (/^\/?(?:index\.\w+|en\/?|home\/?)?$/i.test(path)) {
          issues.push(issue('warning', 'External link', 'The link on "' + l.text + '" goes to the home page of ' + h + ', not to the page that states this fact.', 'Link the exact page: the press release, report or regulation page.', l.text));
        } else {
          const p = proofs.get(i);
          if (p && p.status === 'missing') {
            issues.push(issue('check', 'External link', 'The page this link goes to (' + h + ') does not mention ' + p.missing.join(', ') + ' from the sentence.', 'Confirm the link points to the page that states this fact, not a general page.', l.text));
          }
        }
      }
      if (!r.ok) {
        const blocked = [401, 403, 405, 429, 999].indexOf(r.status) >= 0;
        if (!r.status && !/ENOTFOUND|EAI_AGAIN/.test(String(r.error || ''))) {
          // No answer (timeout, connection refused, a site that blocks servers): not proof that the link is broken.
          issues.push(issue('check', 'Links', 'The link did not answer the automated check (' + (r.error === 'timeout' ? 'no answer within 20 seconds' : r.error || 'no response') + '): ' + l.href, 'Open the link to confirm it works.', l.text));
          return;
        }
        if (!r.status) {
          issues.push(issue('error', 'Links', 'The link goes to a website address that does not exist: ' + l.href, 'Replace it with the official source\'s working address.', l.text));
          return;
        }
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
    // A preview page may not have its Snapshot yet: nothing to check, and nothing to report.
    if (!s.text && pg.preview) return checks.result([], { url: s.url || '', note: 'No Snapshot yet' });
    if (!s.text) return checks.result([issue('check', 'Report Snapshot', 'The Report Snapshot tab could not be read' + (s.error ? ' (' + s.error + ')' : '') + '.', 'Open the Snapshot tab and confirm it loads.')], { url: s.url || '' });
    // Read from the website's data service (lib/page.js): every figure and segment is compared exactly, without AI.
    if ((s.data && s.data.length) || (s.scope && s.scope.length)) return checks.result(STD.snapshotCheck(pg), { url: s.url, exact: true });
    const figures = checks.marketFigures(pg.descriptionText);
    const out = await ai.chatJSON({ system: P.qcSystem(), user: EDITOR + P.snapshotTask(pg, figures) });
    // A snapshot finding must quote the snapshot itself.
    return checks.result(grounded(real(checks.normIssues(checks.aiList(out), 'Report Snapshot')), s.text), { url: s.url });
  },

  async toc(pg) {
    const t = pg.toc || {};
    if (!t.text && pg.preview) return checks.result([], { url: t.url || '', note: 'No TOC yet' });
    if (!t.text) return checks.result([issue('check', 'Table of Contents', 'The Table of Contents tab could not be read' + (t.error ? ' (' + t.error + ')' : '') + '.', 'Open the TOC tab and confirm it loads.')], { url: t.url || '' });
    // Numbering, the segment chapters, the regions and their countries, and chapters about another market are
    // checked exactly (lib/standards.js); the AI reads the rest (spelling, table and figure titles).
    const exact = STD.tocCheck(pg);
    const figures = checks.marketFigures(pg.descriptionText);
    let list = [];
    try {
      const out = await ai.chatJSON({ system: P.qcSystem(), user: EDITOR + P.tocTask(pg, figures) });
      // A TOC finding must quote the TOC itself; findings that quote the description belong to the other checks.
      const endYear = figures.period ? figures.period[1] : 0;
      list = checks.collapse(grounded(real(checks.normIssues(checks.aiList(out), 'Table of Contents')), t.text)
        .filter((x) => !TOC_SKIP_RE.test(x.problem + ' ' + x.quote))
        // Region forms are an exact rule (lib/standards.js); it lists them once.
        .filter((x) => !/middle east (?:and|&) africa|south (?:and|&) central america|region name/i.test(x.problem))
        // "2023-2033" in a table title is the historical years plus the forecast, which is correct.
        .filter((x) => {
          const m = String(x.quote + ' ' + x.problem).match(/\b((?:19|20)\d{2})\s*[-\u2013]\s*((?:19|20)\d{2})\b/);
          return !(endYear && m && Number(m[2]) === endYear && /forecast|period|years?/i.test(x.problem));
        }));
    } catch (e) {
      list = [issue('check', 'Table of Contents', 'The AI part of the TOC check did not run (' + e.message + '); the exact checks above did.', 'Run the check again later for spelling and table titles.')];
    }
    return checks.result(exact.concat(list), { url: t.url });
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

// ---------- cheaper confirmation before the OpenAI web search ----------
// An OpenAI web search costs about 1.4 cents a fact (the "API credits" tab shows about 8,000 input tokens of search
// results per fact), and it was about 90% of the cost of a Live check. Two cheaper ways are tried first:
//   1. The sentence's own link, when it goes to an official source: the page is read and Jev judges it (no search).
//   2. One web search on the free Tavily credits (lib/search.js); only results on official sources count, and Jev
//      judges their titles and summaries.
// Only a clear confirmation is taken from these. A conflict, no official result, a missing Jev or Tavily key, or used
// up Tavily credits all go on to the OpenAI web search, which reads the full page and can write the correction.
// OFFICIAL_LITE_FIRST=false in Vercel sends every fact straight to the OpenAI web search (the old behaviour).
const OFFICIAL_RELATION = {
  confirms: 'This result reports the same event or fact as the claim, with the same names, dates and numbers',
  conflicts: 'This result is about the same event or fact but gives a different date, number or name than the claim',
  unrelated: 'This result is about something else, or does not mention this fact'
};

function liteFirst() {
  return String(process.env.OFFICIAL_LITE_FIRST || 'true').toLowerCase() !== 'false' && jev.configured();
}

function confirmedBy(c, url, title, note, confidence) {
  return {
    id: c.id, engine: 'official', label: 'Verified', verdict: 'Supported', correction: '',
    sourceUrl: url, sourceTitle: title || '', note: '[Verified] ' + note,
    confidence: typeof confidence === 'number' ? confidence : null, cited: true, searched: true, searchError: ''
  };
}

// Returns a "Verified" result, or null when the OpenAI web search must decide.
async function cheapConfirm(c) {
  if (!liteFirst()) return null;
  const T = FC.minConfidence();

  // 1. The page the sentence links to.
  const link = String(c.linkUrl || '').trim();
  if (/^https?:\/\//i.test(link) && !isCompetitor(link) && SRC.officialFor(c.anchor, c.sentence, link)) {
    try {
      const r = await FC.verifyByLink(c, '');
      if (r.verdict === 'Supported' && r.sourceUrl) return confirmedBy(c, r.sourceUrl, r.sourceTitle, 'Confirmed by the official page this sentence links to.', r.confidence);
    } catch (e) { /* go on to the search */ }
  }

  // 2. One free search; only official sources about this claim count.
  let results;
  try {
    results = await web.search(String(c.claim || c.sentence || '').replace(/\s+/g, ' ').trim().slice(0, 220), 8);
  } catch (e) {
    return null; // no search key, free credits used up, or the service is down
  }
  const found = (results || []).filter((x) => x && x.url && !isCompetitor(x.url) && !/kingsresearch\.com/i.test(x.url) &&
    SRC.officialFor(c.anchor, c.sentence, x.url) && FC.relevantSource(c, x.url, x.title + ' ' + x.snippet)).slice(0, 4);
  if (!found.length) return null;
  const state = 'CLAIM: ' + cap(c.claim, 600) + '\nSENTENCE IN THE REPORT: ' + cap(c.sentence, 900) + '\nTODAY: ' + today() + '\n\nSEARCH RESULTS:\n' +
    found.map((x, i) => 'R' + (i + 1) + ' | ' + cap(x.title, 160) + ' | ' + hostOf(x.url) + (x.date ? ' | ' + x.date : '') + '\n' + cap(x.snippet, 700)).join('\n\n');
  const questions = {};
  found.forEach((x, i) => {
    questions['r' + (i + 1)] = { type: 'choice', instructions: 'How does search result R' + (i + 1) + ' relate to the claim?', options: OFFICIAL_RELATION };
  });
  let ans;
  try { ans = await jev.decide(state, questions); } catch (e) { return null; }
  let best = null;
  let conflict = false;
  found.forEach((x, i) => {
    const a = ans['r' + (i + 1)];
    if (!a) return;
    if (jev.optionProb(a, 'conflicts') >= 0.5) conflict = true;
    const p = jev.optionProb(a, 'confirms');
    if (!best || p > best.p) best = { p, r: x };
  });
  // A possible conflict is left to the OpenAI web search, which can read the page and write the correction.
  if (conflict || !best || best.p < T) return null;
  return confirmedBy(c, best.r.url, best.r.title, 'Confirmed by an official source found by web search (' + hostOf(best.r.url) + ').', Math.round(best.p * 100) / 100);
}

// deadline: the time (ms) by which this request must be done (Vercel stops a function after 60 s).
async function verifyOfficial(c, deadline) {
  const cheap = await cheapConfirm(c);
  if (cheap) return cheap;
  const left = (deadline || Date.now() + 50000) - Date.now();
  if (left < 12000) {
    return {
      id: c.id, engine: 'official', label: 'Needs verification', verdict: 'Unverifiable', correction: '', sourceUrl: '', sourceTitle: '',
      note: '[Needs verification] Not checked: this request ran out of time. Click "Check again" to check it.', confidence: null, cited: false, searched: false, searchError: 'time'
    };
  }
  // The monthly AI budget (lib/budget.js): no paid web search once it is used up. Not saved, so it is searched later.
  const gate = await BUDGET.webSearchAllowed();
  if (!gate.allowed) {
    return {
      id: c.id, engine: 'official', label: 'Needs verification', verdict: 'Unverifiable', correction: '', sourceUrl: '', sourceTitle: '',
      note: '[Needs verification] ' + gate.note, confidence: null, cited: false, searched: false, searchError: 'budget'
    };
  }
  const res = await ai.webSearchJSON({ instructions: officialSystem(), input: officialTask(c), timeoutMs: Math.min(45000, left - 4000) });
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
  } else if (label !== 'Needs verification' && !(url && SRC.officialFor(c.anchor, c.sentence, url))) {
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

// ---------- free page audit (no AI) ----------
// Reads a page and runs only the exact rules: meta and structure, the Report Snapshot and TOC, the data rules (CAGR
// and share maths, figures against the Overview), US English and house style, repeated sentences, the FAQ key
// players, and links (status, official sources, home-page links, linked pages that do not state the sentence).
// No AI and no paid search: it costs nothing, so every live page can be audited, and the paid full check is kept
// for the pages that need it. Score: 100, minus 8 per kind of error, 3 per kind of warning, 1 per kind of item to check.
const AUDIT_KINDS = ['meta', 'snapshot', 'toc', 'data', 'language', 'faq', 'links'];

async function auditPage(pg) {
  const lint = checks.lint(pg.descriptionText + '\n\nFAQS:\n' + checks.faqText(pg.faqs));
  const s = pg.snapshot || {};
  const t = pg.toc || {};
  const unread = (what, x) => (pg.preview ? [] : [issue('check', what, 'The ' + what + ' could not be read' + (x.error ? ' (' + x.error + ')' : '') + '.', 'Open the ' + what + ' tab and confirm it loads.')]);
  const both = await Promise.all([KINDS.meta(pg), KINDS.links(pg)]);
  const parts = {
    meta: both[0].issues,
    snapshot: (s.data && s.data.length) || (s.scope && s.scope.length) ? STD.snapshotCheck(pg) : unread('Report Snapshot', s),
    toc: t.text ? STD.tocCheck(pg) : unread('Table of Contents', t),
    data: checks.figuresCheck(pg.descriptionText).issues.concat(lint.filter((i) => i.category === 'data')),
    language: lint.filter((i) => i.category !== 'data').concat(repeatedSentences(pg.descriptionText)),
    faq: faqExact(pg).issues,
    links: both[1].issues
  };
  const issues = [];
  AUDIT_KINDS.forEach((k) => checks.strip(checks.dedupe(parts[k] || [])).forEach((x) => issues.push(Object.assign({ kind: k }, x))));
  const c = { error: 0, warning: 0, check: 0 };
  issues.forEach((x) => { if (c[x.severity] !== undefined) c[x.severity]++; });
  // The score counts each kind of problem once (nine dates written day-month-year are one slip, not nine).
  const kinds = { error: new Set(), warning: new Set(), check: new Set() };
  issues.forEach((x) => { if (kinds[x.severity]) kinds[x.severity].add(x.section + '|' + x.problem); });
  return {
    issues, counts: c,
    score: Math.max(0, 100 - 8 * kinds.error.size - 3 * kinds.warning.size - kinds.check.size),
    status: c.error ? 'Fix required' : (c.warning ? 'Review' : 'Pass')
  };
}

module.exports = handler({
  // Free page audit of one page (no AI), saved to the "Page Audit" tab. Check team only.
  async audit(b, req) {
    const by = requireChecker(req);
    const pg = await page.extract(b.url);
    const a = await auditPage(pg);
    const row = {
      'Audited At': nowIST(), 'URL': pg.finalUrl || String(b.url || ''), 'Report Name': pg.h1 || '', 'Audited By': by,
      'Score': a.score, 'Status': a.status, 'Errors': a.counts.error, 'Warnings': a.counts.warning, 'Checks': a.counts.check,
      'Findings': summarize({ issues: a.issues })
    };
    let saveError = '';
    try { await sheets.appendRows('AUDIT', [row]); } catch (e) { saveError = e.message; }
    return Object.assign({ url: row['URL'], report: row['Report Name'], at: row['Audited At'], by, saveError }, a);
  },

  // The newest audit of every page, lowest score first.
  async audits() {
    const rows = await sheets.readTab('AUDIT');
    const latest = new Map();
    rows.forEach((r) => { const k = normUrl(r['URL']); if (k) latest.set(k, r); });
    const list = Array.from(latest.values()).map((r) => ({
      at: String(r['Audited At'] || ''), url: String(r['URL'] || ''), report: String(r['Report Name'] || ''), by: String(r['Audited By'] || ''),
      score: Number(r['Score']) || 0, status: String(r['Status'] || ''), errors: Number(r['Errors']) || 0, warnings: Number(r['Warnings']) || 0,
      checks: Number(r['Checks']) || 0, findings: String(r['Findings'] || '')
    })).sort((x, y) => x.score - y.score || (y.errors - x.errors));
    return { audits: list, total: list.length };
  },

  // The pages to audit next: never audited first, then the oldest audits.
  // scope "research" = live reports in the Research List; "sitemap" = every report in the Sitemap tab (sync it first).
  async auditTargets(b, req) {
    requireChecker(req);
    const count = Math.max(1, Math.min(Number(b.count) || 25, 200));
    const sitemapScope = b.scope === 'sitemap';
    const both = await Promise.all([sheets.readTab(sitemapScope ? 'SITEMAP' : 'RESEARCH'), sheets.readTab('AUDIT')]);
    const last = new Map();
    both[1].forEach((r) => { const k = normUrl(r['URL']); if (k) last.set(k, String(r['Audited At'] || '')); });
    let pages = sitemapScope
      ? both[0].filter((r) => r['URL'] && !/^no/i.test(String(r['In Sitemap'] || ''))).map((r) => ({ url: String(r['URL']), name: String(r['Name'] || '') }))
      : both[0].filter((r) => r['Live Status'] === 'Live' && r['Live URL']).map((r) => ({ url: String(r['Live URL']), name: String(r['Report Name'] || '') }));
    const seen = new Set();
    pages = pages.filter((p) => { const k = normUrl(p.url); if (!k || seen.has(k)) return false; seen.add(k); return true; });
    pages.forEach((p) => { p.lastAudit = last.get(normUrl(p.url)) || ''; });
    pages.sort((x, y) => (x.lastAudit < y.lastAudit ? -1 : (x.lastAudit > y.lastAudit ? 1 : 0)));
    return { pages: pages.slice(0, count), total: pages.length, audited: pages.filter((p) => p.lastAudit).length };
  },

  async extract(b) {
    return page.extract(b.url);
  },

  async check(b) {
    const kind = String(b.kind || '');
    if (!Object.prototype.hasOwnProperty.call(KINDS, kind)) throw new HttpError(400, 'Unknown check "' + kind + '".');
    const pg = requirePage(b.page);
    if (['data', 'faq', 'language', 'image'].indexOf(kind) >= 0 && (!pg.descriptionFound || String(pg.descriptionText || '').length < 800)) {
      throw new HttpError(422, 'The report description was not found on this page, so this AI check was not run (no credits used). Open the page and confirm it is a report page with an "<Market> Overview" section.');
    }
    return KINDS[kind](pg);
  },

  // Verifies up to 3 facts against official sources (cheaper confirmation first, then OpenAI web search), each on
  // its own so sources are not mixed up. Every finding of a search that really ran is remembered in the Fact Cache.
  // "Needs verification" is reused for FACT_RETRY_DAYS only (lib/factcheck.js), and sooner when the sentence gets a
  // link (public/js/pagereview.js), so "Check again" does not pay for the same failed search again.
  async verify(b, req) {
    requireChecker(req);
    const claims = (Array.isArray(b.claims) ? b.claims : []).filter((c) => c && c.claim).slice(0, 3);
    if (!claims.length) return { results: [] };
    const t0 = Date.now();
    const results = await Promise.all(claims.map((c) => verifyOfficial(c, t0 + 50000).catch((e) => ({
      id: c.id, engine: 'official', label: 'Needs verification', verdict: 'Unverifiable', correction: '', sourceUrl: '', sourceTitle: '',
      note: '[Needs verification] The check failed: ' + e.message, confidence: null, cited: false, searched: false, searchError: e.message
    }))));
    // A sentence without a link gets the official page as its suggested source link. That page is opened first
    // (no AI): it must state the sentence's own names, numbers and dates. Skipped when time is short (60 s limit).
    if (Date.now() - t0 < 40000) {
      await Promise.all(results.map(async (r) => {
        const c = claims.find((x) => String(x.id) === String(r.id));
        if (!c || !r.sourceUrl || c.linkUrl || ['Verified', 'Likely accurate'].indexOf(r.label) < 0 || /official page this sentence links to/.test(r.note)) return;
        r.proof = await SRC.pageProof(r.sourceUrl, c);
        r.note = r.note + ' ' + SRC.proofNote(r.proof);
      }));
    }
    try { await FC.saveCache(claims, results, String(b.reportName || '')); } catch (e) { /* a sheet error must not fail the check */ }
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
    const failed = Object.keys(COLUMNS).filter((k) => results[k] && results[k].error);
    let status = errors ? 'Fix required' : (warnings ? 'Review' : 'Pass');
    if (failed.length) status = (errors ? 'Fix required' : 'Incomplete') + ' (' + failed.length + ' check' + (failed.length > 1 ? 's' : '') + ' did not run: ' + failed.map((k) => COLUMNS[k]).join(', ') + ')';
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
