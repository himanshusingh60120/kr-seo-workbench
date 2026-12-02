'use strict';

// DM tab: sitemap link database for interlinking (KR-Interlinker logic), headings chosen from the pasted content
// (AI), internal links, meta suggestions that may only use the content's own figures, and logging to the DM sheet.
//
// Internal links: the tool decides which links to add and returns the best 4 to 5 (fewer when the text does not
// offer that many good ones). The person no longer chooses a number. Two sources are combined:
//   1. Exact matches: a report whose market name is written in the text ("predictive maintenance" for the
//      Predictive Maintenance Market report). No AI is needed for these and they rank highest.
//   2. AI picks from the numbered candidate list (as in KR-Interlinker: the AI answers with a candidate number
//      and never sees or writes a URL).
// Every anchor, from either source, must pass the same plain rules before it is used: it is in the text word for
// word; it is not a company, organization, person, law, regulation, directive, standard, agreement or pact; it is
// not a region, a number or a year; and its words are the target page's own topic words.

const { handler, HttpError, nowIST } = require('../lib/http');
const sitemap = require('../lib/sitemap');
const ai = require('../lib/openai');
const P = require('../lib/prompts');
const sheets = require('../lib/sheets');

const MAX_LINKS = 5;

// Every number in a meta suggestion must appear in the content, so nothing invented reaches the CMS.
function numbersOf(s) { return String(s || '').replace(/(\d),(\d)/g, '$1$2').match(/\d+(?:\.\d+)?/g) || []; }
function backedByContent(text, source) {
  const have = new Set(numbersOf(source));
  return numbersOf(text).every((n) => have.has(n));
}

// ---------- internal links ----------
// Words that say nothing about a page's topic.
const GENERIC = new Set(['market', 'markets', 'industry', 'global', 'size', 'share', 'report', 'analysis', 'trends', 'growth', 'forecast',
  'and', 'the', 'for', 'with', 'from', 'into', 'based']);
// Topic words that are too broad to carry a link on their own ("systems", "services").
const WEAK = new Set(['system', 'solution', 'service', 'technology', 'equipment', 'product', 'device', 'management', 'software', 'platform',
  'smart', 'advanced', 'industrial', 'material', 'application', 'component', 'process', 'operation', 'energy', 'power', 'data', 'digital']);
// Rules, pacts and bodies are never anchors: "Clean Air Act", "ATEX Directive", "Paris Agreement", "Ministry of ...".
const RULE_RE = /\b(?:acts?|directives?|regulations?|agreements?|accords?|pacts?|treat(?:y|ies)|protocols?|laws?|polic(?:y|ies)|standards?|mandates?|initiatives?|programs?|programmes?|schemes?|missions?|ministr(?:y|ies)|agenc(?:y|ies)|administrations?|commissions?|departments?|authorit(?:y|ies)|councils?|associations?|organi[sz]ations?|committees?|bureaus?|governments?)\b/i;
// Company legal forms.
const COMPANY_RE = /\b(?:inc|incorporated|ltd|limited|llc|plc|corp|corporation|company|gmbh|kgaa|pvt)\b/i;
const REGION_RE = /\b(?:north america|south america|latin america|central america|europe|european|asia|asian|pacific|middle east|africa|african|u\.s\.|u\.k\.|u\.a\.e\.|united states|united kingdom|china|india|japan|germany|france|canada|mexico|brazil|russia|italy|spain|australia|south korea|saudi arabia|kuwait|argentina|turkey|asean)\b/i;

function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function stem(w) {
  const x = String(w || '').toLowerCase();
  if (x.length > 4 && /ies$/.test(x)) return x.slice(0, -3) + 'y';
  if (x.length > 3 && /s$/.test(x) && !/ss$/.test(x)) return x.slice(0, -1);
  return x;
}
function wordsOf(s) { return String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean); }
// Every word of a phrase in its base form, as one text ("Oil and Gas Pumps" -> "oil and gas pump").
function stems(s) { return wordsOf(s).map(stem).join(' '); }
// The topic words of a phrase (base forms), without the generic ones.
function topicWords(s) { return wordsOf(s).filter((w) => !GENERIC.has(w)).map(stem); }
function core(kw) { return wordsOf(kw).join(' ').replace(/\s+(market|markets|industry)$/, '').trim(); }

// "3. [REPORT] predictive maintenance market" -> { id: 3, type: 'report', kw: 'predictive maintenance market' }
function parseCandidates(text) {
  const out = [];
  String(text || '').split('\n').forEach((line) => {
    const m = line.match(/^\s*(\d+)\.\s*\[(REPORT|BLOG|PRESS)\]\s*(.+?)\s*$/i);
    if (m) out.push({ id: Number(m[1]), type: m[2].toLowerCase(), kw: m[3].toLowerCase() });
  });
  return out;
}

// The phrase as it is written in the content (whole words, any capitals, singular or plural last word), or ''.
function findInContent(content, phrase) {
  const words = String(phrase || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (!words.length) return '';
  const pat = words.map((w, i) => {
    if (i < words.length - 1) return escapeRe(w);
    const base = /s$/i.test(w) && w.length > 3 && !/ss$/i.test(w) ? w.slice(0, -1) : w;
    return escapeRe(base) + '(?:s|es)?';
  }).join('[\\s\\u00a0-]+');
  const m = new RegExp('(?:^|[^A-Za-z0-9])(' + pat + ')(?![A-Za-z0-9])', 'i').exec(content);
  return m ? m[1] : '';
}

// The plain rules every anchor must pass. Returns a score (higher is better) or 0 when the anchor is not usable.
// anchor = the text exactly as written in the content; cand = the page it would link to;
// own = this page's topic in base forms ("oil and gas pump").
function scoreAnchor(anchor, cand, own) {
  const a = String(anchor || '').replace(/\s+/g, ' ').trim();
  const n = a.split(' ').length;
  if (!a || n > 5 || a.length < 4) return 0;
  if (/\d/.test(a)) return 0;
  if (RULE_RE.test(a) || COMPANY_RE.test(a) || REGION_RE.test(a)) return 0;
  const kwWords = topicWords(cand.kw);
  const kwSet = new Set(kwWords);
  const aWords = topicWords(a);
  if (!aWords.length || !kwWords.length) return 0;
  // A capitalised word is a name (company, organization, law, place) unless it is one of the target's own topic
  // words, as in "IoT" for the IoT market or "Predictive maintenance" at the start of a sentence.
  const named = a.split(/[\s-]+/).some((w) => /[A-Z]/.test(w) && !kwSet.has(stem(w.replace(/[^A-Za-z0-9]/g, ''))));
  if (named) return 0;
  // This page's own topic, or a part of it, is never an anchor; nor is a page about the same market a target.
  // Whole words are compared, so "air" is not mistaken for a part of "ai".
  if (own) {
    const aS = ' ' + stems(a) + ' ';
    const ownS = ' ' + own + ' ';
    if (ownS.indexOf(aS) >= 0 || aS.indexOf(ownS) >= 0 || stems(core(cand.kw)) === own) return 0;
  }
  const hitA = aWords.filter((w) => kwSet.has(w));
  if (!hitA.length || hitA.every((w) => WEAK.has(w))) return 0;
  const aSet = new Set(aWords);
  const kwCover = kwWords.filter((w) => aSet.has(w)).length / kwWords.length;
  const aCover = hitA.length / aWords.length;
  // The anchor must name the target's topic: most of the target's topic words are in the anchor, or (for long
  // blog and press titles) every word of a two-or-more-word anchor is in the title.
  const names = kwCover >= 0.6 && aCover >= 0.5;
  const within = cand.type !== 'report' && aCover === 1 && aWords.length >= 2;
  if (!names && !within) return 0;
  return kwCover * 2 + aCover + (cand.type === 'report' ? 0.5 : 0) + (aWords.length >= 2 ? 0.3 : 0);
}

module.exports = handler({
  // The live sitemap links. As in KR-Interlinker, a report address with an extra "/report/" part is corrected to
  // the address the live site uses, and duplicates are dropped.
  async links() {
    const { links, errors } = await sitemap.allLinks();
    const counts = { report: 0, blog: 0, press: 0 };
    const seen = new Set();
    const out = [];
    links.forEach((l) => {
      if (!l.kw) return;
      const url = String(l.url || '').replace(/\/report\/([^\/?#]+-\d+)\/?$/i, '/$1');
      if (seen.has(url)) return;
      seen.add(url);
      counts[l.type] = (counts[l.type] || 0) + 1;
      out.push([url, l.kw, l.type]);
    });
    return { links: out, counts, errors };
  },

  // The H2 / H3 structure of the pasted content. blocks: [{ i, kind: SHORT|LONG|LIST|TABLE|HEADING<n>, len, text }].
  // Returns { items: [{ i, level: 'h2' | 'h3' | 'p', better }] } for the SHORT and HEADING blocks.
  async headings(b) {
    const keyword = String(b.keyword || '').trim();
    const blocks = (Array.isArray(b.blocks) ? b.blocks : []).slice(0, 400).map((x) => ({
      i: Number(x && x.i),
      kind: String((x && x.kind) || 'LONG').toUpperCase().slice(0, 10),
      len: Number(x && x.len) || 0,
      text: String((x && x.text) || '').replace(/\s+/g, ' ').slice(0, 160)
    })).filter((x) => Number.isInteger(x.i));
    if (!blocks.length) throw new HttpError(400, 'Paste the content first.');
    const want = new Set(blocks.filter((x) => x.kind === 'SHORT' || /^HEADING/.test(x.kind)).map((x) => x.i));
    if (!want.size) return { items: [] };
    const out = await ai.chatJSON({ system: P.headingsSystem(), user: P.headingsTask({ keyword, blocks }) });
    const items = (Array.isArray(out.items) ? out.items : [])
      .filter((x) => x && want.has(Number(x.i)) && ['h2', 'h3', 'p'].indexOf(String(x.level || '').toLowerCase()) >= 0)
      .map((x) => ({ i: Number(x.i), level: String(x.level).toLowerCase(), better: String(x.better || '').replace(/\s+/g, ' ').trim().slice(0, 90) }));
    return { items };
  },

  // The best internal links for the content: at most 5, chosen by the tool (the "count" sent by older pages is
  // ignored). Returns { suggestions: [{ id, anchor, reason }] }, best first.
  async interlink(b) {
    const keyword = String(b.keyword || '').trim();
    const content = String(b.content || '').trim();
    const links = String(b.links || '').trim();
    if (!keyword || !content || !links) throw new HttpError(400, 'Keyword, content and candidate links are required.');
    const cands = parseCandidates(links);
    const byId = new Map(cands.map((c) => [c.id, c]));
    const own = stems(core(keyword));
    const picks = [];
    const consider = (cand, phrase, reason, bonus) => {
      const anchor = findInContent(content, phrase);
      if (!anchor) return;
      const score = scoreAnchor(anchor, cand, own);
      if (score > 0) picks.push({ id: cand.id, anchor, reason, score: score + bonus });
    };

    // 1. Exact matches: the report's market name is written in the text. One-word names need at least 6 letters.
    cands.forEach((c) => {
      if (c.type !== 'report') return;
      const name = core(c.kw);
      const n = name.split(' ').length;
      if (!name || n > 5 || (n === 1 && name.length < 6)) return;
      consider(c, name, 'The text names this report\'s market.', 1);
    });

    // 2. AI picks from the numbered list, held to the same rules.
    let aiError = '';
    try {
      const out = await ai.chatJSON({
        system: P.interlinkSystem(),
        user: 'Page topic: "' + keyword + '".\n' +
          'From the numbered CANDIDATES, choose up to 10 internal links for the CONTENT, best first. Fewer is fine: only real matches.\n' +
          'Rules:\n' +
          '1. Refer to a candidate only by its number. Never write a URL.\n' +
          '2. "anchor" must be copied EXACTLY from the content, 1 to 5 words.\n' +
          '3. The anchor must NAME the target page\'s topic: a product, technology, material, service or industry written as an ordinary phrase, such as "predictive maintenance" for a predictive maintenance market report. A loosely related phrase is not a match.\n' +
          '4. Never use as an anchor: a company, organization, government body, person or brand name; a law, regulation, directive, act, standard, policy, program, agreement, treaty or pact; a region or country; a number or a year.\n' +
          '5. Never use the page\'s own topic ("' + keyword + '") or a part of it as an anchor, and never pick a candidate about the same market as this page.\n' +
          '6. One link per candidate and every anchor different.\n' +
          '7. Prefer REPORT candidates; use BLOG or PRESS only when the anchor names their subject.\n' +
          'Return {"suggestions":[{"id":<candidate number>,"anchor":"<exact text from content>","reason":"<short reason>"}]}\n\n' +
          'CANDIDATES:\n' + links + '\n\nCONTENT:\n"""\n' + content.slice(0, 9000) + '\n"""\n'
      });
      (Array.isArray(out.suggestions) ? out.suggestions : []).forEach((s, rank) => {
        const cand = s && byId.get(Number(s.id));
        if (!cand || !s.anchor) return;
        consider(cand, String(s.anchor), String(s.reason || ''), -rank * 0.01);
      });
    } catch (e) {
      aiError = e.message;
    }

    // Best first; one link per page, every anchor different, and no anchor inside another one.
    picks.sort((x, y) => y.score - x.score);
    const usedIds = new Set();
    const usedAnchors = [];
    const suggestions = [];
    picks.forEach((p) => {
      if (suggestions.length >= MAX_LINKS) return;
      const a = p.anchor.toLowerCase();
      if (usedIds.has(p.id) || usedAnchors.some((u) => u.indexOf(a) >= 0 || a.indexOf(u) >= 0)) return;
      usedIds.add(p.id);
      usedAnchors.push(a);
      suggestions.push({ id: p.id, anchor: p.anchor, reason: p.reason });
    });
    if (!suggestions.length && aiError) throw new HttpError(502, 'Internal links could not be chosen: ' + aiError);
    return { suggestions, considered: picks.length, max: MAX_LINKS, aiError };
  },

  // Meta title and description options from the overview and key highlights. Options with a number that is not
  // in the content are dropped.
  async meta(b) {
    const keyword = String(b.keyword || '').trim();
    if (!keyword) throw new HttpError(400, 'Enter the keyword first.');
    const overview = String(b.overview || '');
    const period = String(b.period || '');
    const out = await ai.chatJSON({
      system: 'You write SEO metadata for Kings Research report pages. Respond in JSON only.',
      user: P.metaTask({ keyword, overview, period, figures: String(b.figures || '') })
    });
    const source = keyword + ' ' + overview + ' ' + period;
    const clean = (list) => (Array.isArray(list) ? list : []).map((x) => String(x || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
    const titles = clean(out.titles);
    const descriptions = clean(out.descriptions);
    const okTitles = titles.filter((t) => backedByContent(t, source)).slice(0, 5);
    const okDescriptions = descriptions.filter((t) => backedByContent(t, source)).slice(0, 5);
    return {
      titles: okTitles,
      descriptions: okDescriptions,
      alt: String(out.alt || ''),
      dropped: (titles.length - okTitles.length) + (descriptions.length - okDescriptions.length)
    };
  },

  async save(b, req) {
    const user = String((req && req.user) || '').trim();
    if (!user) throw new HttpError(419, 'Please sign in to continue.');
    await sheets.appendRows('DM', [{
      'Optimized At': nowIST(),
      'User': user,
      'Keyword': String(b.keyword || ''),
      'Image URL': String(b.image || ''),
      'Image Alt': String(b.alt || ''),
      'Meta Title': String(b.metaTitle || ''),
      'Meta Description': String(b.metaDescription || ''),
      'Interlinks': String(b.interlinks || ''),
      'H2 Count': Number(b.h2) || 0,
      'H3 Count': Number(b.h3) || 0,
      'Word Count': Number(b.words) || 0
    }]);
    return { saved: true };
  }
});
