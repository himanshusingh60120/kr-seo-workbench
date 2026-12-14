'use strict';
/* Content check (no AI). Loaded by main.js. It powers the Content tab, and js/autocheck.js runs the same check on
   whatever is pasted in the RD and DM tabs, so the same errors are shown at every level.
   - Keywords: the report's primary and must-use keywords (found automatically, see js/autocheck.js) must be in
     the text. A missing approved keyword is an error; a missing suggested keyword is a warning.
   - Spelling, against a US English dictionary (Typo.js with the en_US Hunspell dictionary, loaded in the browser).
     A general dictionary does not know every industry term ("beneficiation", "testwork", "benchtop"), so a word
     it does not know is looked up before it is flagged: Wiktionary (is it an English word, or a listed
     misspelling?) and then Wikipedia (is the exact word used in many articles?). A word that passes is accepted
     as a real term, remembered in this browser, and not flagged. A British spelling ("colour") is always flagged,
     with the US spelling as the fix.
   - Company names: the names in the key players list and the names in the text that end in Inc., Ltd,
     Corporation ... are never spell-checked as ordinary words. Each one is looked up in three free sources:
     Wikipedia, Wikidata (Wikipedia's database, which lists more companies and their other names) and the GLEIF
     register (the worldwide register of legal company names). A company that none of them has is then looked
     for on the web: the server tries the website addresses the name would have ("AIRSENSE Analytics GmbH" ->
     airsense-analytics.com, airsense.com, .de ...) and counts a site only when the company's name is on it.
     A name is "Found" when at least one source has it with the same spelling; the result names every source.
     A name is flagged only when nothing has it and Wikipedia or Wikidata has a company name one or two letters
     away. A company found nowhere is shown as "Not found", which is not counted as an error. A company written
     differently in the text and in the key players list is flagged too.
   - Repeated sentences (the same sentence pasted or written twice) and repeated words ("the the").
   - Spacing: double spaces, a space before punctuation, a missing space after punctuation, spaces inside brackets.
   The lookups are made from the browser; if the browser cannot reach a source (a network or browser block), the
   server asks instead (api/content.js "wiki"), and the real reason is shown if both fail.
   Every problem is highlighted in the text. Each check is logged to the "Content" sheet tab with who ran it, when,
   and the findings; the log is listed at the bottom of the Content tab.
   To avoid false alarms, names are left alone: words in capitals (CAGR), words with a capital inside (iPhone),
   words with accented letters, capitalised words in the middle of a sentence, and capitalised words in headings
   and lists are not spell-checked.
   Other scripts use KR.contentCheck: check(text, { prog, keywords }), makeView(box, prefix), save(name, res, prog, view). */
(function () {
  const KR = window.KR;
  const { $, esc } = KR;

  // The spelling dictionary (free, open source). It is fetched once per page load, on the first check.
  const TYPO_BASES = ['https://cdn.jsdelivr.net/npm/typo-js@1.3.2/', 'https://unpkg.com/typo-js@1.3.2/'];
  const IGNORE_KEY = 'kr_ct_ignore';
  const TERMS_KEY = 'kr_ct_terms';
  const MAX_LISTED = 150;
  const MAX_COMPANIES = 40;
  // A word that the exact-word search finds in at least this many Wikipedia articles is a real term, not a typo.
  const MIN_ARTICLES = 30;
  const C = { dict: null, loading: null, log: [], viaServer: {} };

  // The free lookup sources, as asked from the browser. api/content.js "wiki" has the same list for the server.
  const SOURCES = {
    wikipedia: 'https://en.wikipedia.org/w/api.php?format=json&origin=*&',
    wiktionary: 'https://en.wiktionary.org/w/api.php?format=json&origin=*&',
    wikidata: 'https://www.wikidata.org/w/api.php?format=json&origin=*&',
    gleif: 'https://api.gleif.org/api/v1/fuzzycompletions?'
  };

  const STYLE = {
    spelling: 'background:#FFE3E3;box-shadow:inset 0 -2px 0 #E5484D;border-radius:2px',
    name: 'background:#E7DCFF;box-shadow:inset 0 -2px 0 #6E56CF;border-radius:2px',
    repeat: 'background:#FFF1C2;box-shadow:inset 0 -2px 0 #D9A400;border-radius:2px',
    spacing: 'background:#FFB8B8;box-shadow:inset 0 -2px 0 #B42318;border-radius:2px'
  };
  const RANK = { spacing: 0, spelling: 1, name: 2, repeat: 3 };
  const ORDER = ['keyword', 'spelling', 'name', 'repeat', 'spacing'];

  // Correct industry words that an everyday dictionary may not have.
  const ALLOW = new Set(('aftermarket agritech agrochemical agrochemicals analytics automaker automakers benchtop beneficiation biobanking biofuel biofuels biogas ' +
    'biologics biomanufacturing biomarker biomarkers biopharma biopharmaceutical biopharmaceuticals bioplastic bioplastics bioprocessing ' +
    'biosimilar biosimilars biotech blockchain brownfield chatbot chatbots cobot cobots comminution cosmeceutical cosmeceuticals cyberattack cyberattacks ' +
    'cybersecurity datacenter datacenters decarbonization deepwater digitalization downhole drillship drillships drivetrain ecommerce edtech ' +
    'elastomer elastomers electrification exoskeleton exoskeletons feedstock feedstocks fintech foodservice frac genomics geospatial gbps ghz greenfield gwh healthcare ' +
    'hydrocracking hyperscale hyperscaler hyperscalers immunotherapy immunotherapies infotainment insurtech interoperability kbps khz kph ' +
    'kwh leachate lidar lifecycle mbps mechatronics medtech mhz microgrid microgrids midstream monetization mph mwh nanotechnology nearshoring ' +
    'neobank neobanks nonwoven nonwovens nutraceutical nutraceuticals offshoring offtake offtakes oilfield oilfields omnichannel onboarding onshore ' +
    'petrochemical petrochemicals pharmacovigilance photovoltaic photovoltaics policymakers polyolefin polyolefins powertrain ppm proppant proppants proptech ' +
    'proteomics recyclability regasification regtech reshoring roadmap rpm scalability scalable smartphone smartphones startup startups ' +
    'subsea subsegment subsegments tailings telehealth teleconsultation telematics telemedicine testwork theranostics thermoplastic thermoplastics ' +
    'tonne tonnes traceability underserved upcycling upskilling wearables wellbore wellbores wellhead wellheads workflow workflows').split(' '));

  // First parts of hyphenated words that are not words on their own ("non-invasive", "co-founder").
  const PREFIX = new Set(('non pre post co re anti multi semi bio micro nano sub inter intra mid eco geo cyber tele agri agro hydro electro ' +
    'thermo photo neuro cardio immuno onco ultra hyper pseudo quasi macro mega meta mono poly tri omni pan para peri trans auto').split(' '));

  // Words that are part of a company's legal form, not of its name.
  const LEGAL = new Set(('inc incorporated ltd limited llc llp lp plc corp corporation company co ag ab se sa sas srl spa gmbh mbh kgaa kg nv bv asa oyj pvt pte pty ' +
    'aktiengesellschaft group holdings the and').split(' '));

  // British spellings that no simple rule turns into the US form. ("tonne" is a unit, not a British spelling.)
  const BRITISH = new Map(Object.entries({
    aluminium: 'aluminum', tyre: 'tire', tyres: 'tires', cheque: 'check', cheques: 'checks', plough: 'plow', sceptical: 'skeptical', storey: 'story', storeys: 'stories',
    kerb: 'curb', aeroplane: 'airplane', aeroplanes: 'airplanes', programme: 'program', programmes: 'programs', mould: 'mold', moulds: 'molds', moulding: 'molding',
    moulded: 'molded', ageing: 'aging', artefact: 'artifact', artefacts: 'artifacts', draught: 'draft', jewellery: 'jewelry', manoeuvre: 'maneuver', speciality: 'specialty',
    whilst: 'while', amongst: 'among', learnt: 'learned', licence: 'license', licences: 'licenses', defence: 'defense', offence: 'offense', pretence: 'pretense',
    practise: 'practice', enrol: 'enroll', fulfil: 'fulfill', fulfilment: 'fulfillment', skilful: 'skillful', instalment: 'installment', instalments: 'installments',
    judgement: 'judgment', acknowledgement: 'acknowledgment', cosy: 'cozy'
  }));

  // ---------- the dictionary ----------
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error('The spelling dictionary could not be loaded. Check the internet connection and try again.'));
      document.head.appendChild(s);
    });
  }

  async function fetchText(url) {
    let r;
    try { r = await fetch(url); } catch (e) { throw new Error('The spelling dictionary could not be loaded: ' + e.message); }
    if (!r.ok) throw new Error('The spelling dictionary could not be loaded (HTTP ' + r.status + ').');
    return r.text();
  }

  function loadDict() {
    if (C.dict) return Promise.resolve(C.dict);
    if (!C.loading) {
      C.loading = (async () => {
        // The same files from a second public source if the first one is blocked or down.
        let parts = null;
        let lastError = null;
        for (const base of TYPO_BASES) {
          try {
            if (typeof window.Typo !== 'function') await loadScript(base + 'typo.js');
            parts = await Promise.all([fetchText(base + 'dictionaries/en_US/en_US.aff'), fetchText(base + 'dictionaries/en_US/en_US.dic')]);
            break;
          } catch (e) { lastError = e; }
        }
        if (!parts) throw lastError || new Error('The spelling dictionary could not be loaded.');
        if (typeof window.Typo !== 'function') throw new Error('The spelling checker did not start. Refresh the page and try again.');
        C.dict = new window.Typo('en_US', parts[0], parts[1]);
        return C.dict;
      })().catch((e) => { C.loading = null; throw e; });
    }
    return C.loading;
  }

  // Word lists kept in this browser: words this person chose to ignore, and terms Wiktionary or Wikipedia confirmed.
  function stored(key) {
    try { return new Set(JSON.parse(KR.store.get(key, '[]') || '[]')); } catch (e) { return new Set(); }
  }
  function store(key, words) {
    const s = stored(key);
    (words || []).forEach((w) => s.add(String(w || '').toLowerCase()));
    KR.store.set(key, JSON.stringify(Array.from(s).slice(-4000)));
  }

  // ---------- the lookup sources ----------
  // One question to a source (see SOURCES). Asked from the browser first. If the browser cannot reach that source,
  // the server asks instead; once that has been needed for a source, the server is used for it until the page reloads.
  async function ask(site, query) {
    let first = '';
    if (!C.viaServer[site]) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      try {
        const r = await fetch(SOURCES[site] + query, { signal: ctrl.signal });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return await r.json();
      } catch (e) {
        first = e.name === 'AbortError' ? 'no answer in 8 seconds' : e.message;
      } finally {
        clearTimeout(timer);
      }
    }
    try {
      const r = await KR.api('content', 'wiki', { site, query });
      C.viaServer[site] = true;
      return r.data || {};
    } catch (e) {
      throw new Error((first ? 'from this browser: ' + first + '; ' : '') + 'from the server: ' + e.message);
    }
  }

  // ---------- reading the text ----------
  // Curly quotes and non-breaking spaces become plain ones, one character for one, so positions stay the same.
  function clean(line) {
    return line.replace(/\u00a0/g, ' ').replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"');
  }

  // Web addresses and emails are never checked.
  function urlSpans(line) {
    const out = [];
    const re = /\bhttps?:\/\/\S+|\bwww\.\S+|\S+@\S+\.\S+|\b[\w-]+(?:\.[\w-]+)*\.(?:com|org|net|io|gov|edu|co|in|uk)\b\S*/gi;
    let m;
    while ((m = re.exec(line))) out.push([m.index, m.index + m[0].length]);
    return out;
  }
  function inSpans(spans, s, e) { return spans.some((x) => s < x[1] && e > x[0]); }

  // True when the word at this position starts a sentence (or the line). A word that only follows an opening
  // bracket, as in "S.A. (Petrobras)", does not start a sentence.
  function atStart(line, idx) {
    const before = line.slice(0, idx);
    if (/^[\s\-\u2022\u00b7*\d.)"']*$/.test(before)) return true;
    return /[.!?:]["')\]]*\s+["']*$/.test(before);
  }

  // A line that ends with a company's legal form ("Ingersoll Rand Inc.", "Nikkiso Co., Ltd.") does not end a sentence.
  const SUFFIX_END = /\b(?:Inc|Ltd|Co|Corp|S\.A|S\.p\.A|L\.L\.C|N\.V|B\.V|Bros|Plc)\.$/;

  // A heading or a list line such as "Market Dynamics" or "Siemens Healthineers AG": short, no full stop, mostly capitalised.
  function titleLike(line) {
    const t = line.trim();
    if (!t || (/[.!?]$/.test(t) && !SUFFIX_END.test(t))) return false;
    const words = t.match(/[A-Za-z][A-Za-z'-]*/g) || [];
    if (!words.length || words.length > 12) return false;
    return words.filter((w) => /^[A-Z]/.test(w)).length / words.length >= 0.6;
  }

  // The words worth spell-checking in a line. Left out: 1 and 2 letter words, words next to a digit (5G, 20th),
  // words in capitals (CAGR, EVs), words with a capital inside (iPhone, mRNA) and words with accented or
  // non-English letters ("Petróleo"), which are foreign names.
  function tokensOf(line, spans) {
    const out = [];
    const re = /\p{L}+(?:['-]\p{L}+)*/gu;
    let m;
    while ((m = re.exec(line))) {
      const w = m[0];
      const s = m.index;
      const e = s + w.length;
      if (w.length <= 2 || inSpans(spans, s, e)) continue;
      if (/[^A-Za-z'-]/.test(w)) continue;
      if (/\d/.test(line.charAt(s - 1)) || /\d/.test(line.charAt(e))) continue;
      if (/^[A-Z]+s?$/.test(w) || /[A-Z]/.test(w.slice(1))) continue;
      out.push({ w, s, e, cap: /^[A-Z]/.test(w), start: atStart(line, s) });
    }
    return out;
  }

  function known(d, w, ign) {
    const lw = w.toLowerCase();
    if (ALLOW.has(lw) || ign.has(lw)) return true;
    if (BRITISH.has(lw)) return false;
    if (d.check(w) || (lw !== w && d.check(lw))) return true;
    if (/'s$/.test(lw) && w.length > 4) return known(d, w.slice(0, -2), ign);
    return false;
  }

  // The US spelling of a British word, or ''. A rule only counts when its result is a word in the US dictionary.
  function usForm(d, word) {
    const w = String(word || '').toLowerCase();
    if (BRITISH.has(w)) return BRITISH.get(w);
    const tries = [
      w.replace(/our(s|ed|ing|able|ite|ites|ful|less|ly|hood|er|ers|al|ist|ists)?$/, 'or$1'), w.replace(/isation(s?)$/, 'ization$1'),
      w.replace(/is(e|es|ed|ing|er|ers)$/, 'iz$1'), w.replace(/ys(e|es|ed|ing)$/, 'yz$1'), w.replace(/([tb])re(s?)$/, '$1er$2'),
      w.replace(/([tb])red$/, '$1ered'), w.replace(/ll(ed|ing|er|ers)$/, 'l$1'), w.replace(/ogue(s?)$/, 'og$1'),
      w.length >= 7 ? w.replace(/ae/, 'e') : w, w.length >= 7 ? w.replace(/oe/, 'e') : w, w.replace(/sulph/, 'sulf'), w.replace(/mme(s?)$/, 'm$1')
    ];
    for (const t of tries) {
      if (t !== w && t.length > 2 && d.check(t)) return t;
    }
    return '';
  }

  const ABBR_RE = /(?:\b(?:U\.S|U\.K|U\.A\.E|E\.U|Inc|Ltd|Corp|Co|Dr|Mr|Mrs|Ms|St|No|vs|approx|est|Jr|Sr|Pvt|Plc|Bros|e\.g|i\.e|Fig)|\b[A-Z])\.$/;

  // The sentences of a line, as start and end positions.
  function sentencesOf(line) {
    const out = [];
    let start = 0;
    const re = /[.!?]+["')\]]*\s+(?=["'(\[]?[A-Z0-9])/g;
    let m;
    const push = (s, e) => {
      while (s < e && /[\s\-\u2022\u00b7*]/.test(line.charAt(s))) s++;
      while (e > s && /\s/.test(line.charAt(e - 1))) e--;
      if (e > s) out.push({ s, e });
    };
    while ((m = re.exec(line))) {
      const end = m.index + m[0].replace(/\s+$/, '').length;
      if (ABBR_RE.test(line.slice(start, end).replace(/["')\]]+$/, ''))) continue;
      push(start, end);
      start = m.index + m[0].length;
    }
    push(start, line.length);
    return out;
  }

  function plain(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }

  function context(line, s, e) {
    const a = Math.max(0, s - 30);
    const b = Math.min(line.length, e + 30);
    return (a > 0 ? '...' : '') + line.slice(a, b).trim() + (b < line.length ? '...' : '');
  }

  // ---------- is an unknown word a real term? ----------
  // words: lower-case words the dictionary does not know. Returns Map word -> { status: 'ok', how } for real
  // terms and { status: 'misspelling' } for words Wiktionary lists as a misspelling. Other words are left out.
  async function lookupTerms(words) {
    const out = new Map();
    const cats = 'Category:English lemmas|Category:English non-lemma forms|Category:English misspellings';
    for (const batch of KR.chunk(words, 20)) {
      const titles = [];
      batch.forEach((w) => { titles.push(w); if (/s$/.test(w) && w.length > 4) titles.push(w.slice(0, -1)); });
      const j = await ask('wiktionary', 'action=query&prop=categories&cllimit=max&clcategories=' + encodeURIComponent(cats) + '&titles=' + encodeURIComponent(titles.join('|')));
      const pages = (j.query && j.query.pages) || {};
      const info = new Map();
      Object.keys(pages).forEach((id) => {
        const p = pages[id] || {};
        const c = (p.categories || []).map((x) => String(x.title || ''));
        info.set(String(p.title || '').toLowerCase(), {
          miss: c.indexOf('Category:English misspellings') >= 0,
          word: c.some((t) => /English (?:lemmas|non-lemma forms)$/.test(t))
        });
      });
      batch.forEach((w) => {
        const a = info.get(w) || {};
        const b = /s$/.test(w) ? (info.get(w.slice(0, -1)) || {}) : {};
        if (a.word || b.word) out.set(w, { status: 'ok', how: 'an English word in Wiktionary' });
        else if (a.miss) out.set(w, { status: 'misspelling' });
      });
    }
    // Not in Wiktionary: is the exact word used widely on Wikipedia?
    const rest = words.filter((w) => !out.has(w)).slice(0, 15);
    await KR.runLimited(rest.map((w) => async () => {
      try {
        const j = await ask('wikipedia', 'action=query&list=search&srlimit=1&srinfo=totalhits&srprop=&srsearch=' + encodeURIComponent('"' + w + '"'));
        const hits = Number(((j.query || {}).searchinfo || {}).totalhits) || 0;
        if (hits >= MIN_ARTICLES) out.set(w, { status: 'ok', how: 'used in ' + hits.toLocaleString('en-US') + ' Wikipedia articles' });
      } catch (e) { /* the word simply stays flagged */ }
    }), 3);
    return out;
  }

  // ---------- keywords ----------
  function reEscape(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  // Case-insensitive, flexible spaces and hyphens, "and" = "&", singular or plural last word (as in the RD tab).
  function kwRe(kw) {
    const words = String(kw || '').toLowerCase().replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
    if (!words.length) return null;
    const pat = words.map((w, i) => {
      if (w === 'and' || w === '&') return '(?:and|&)';
      if (i === words.length - 1) {
        const base = /s$/.test(w) && w.length > 3 ? w.slice(0, -1) : w;
        return reEscape(base) + '(?:s|es)?';
      }
      return reEscape(w);
    }).join('[\\s\\u00a0-]+');
    return new RegExp('(?<![A-Za-z0-9])' + pat + '(?![A-Za-z0-9])', 'gi');
  }

  // k = { name, primary, must: [], secondary: [], source: 'research' | 'mangools' | 'standard', detail: [{ kw, sv }] }.
  // Returns the count of every keyword and a finding for each missing primary or must-use keyword. Keywords from
  // the Research List are approved, so a missing one is an error; suggested ones are warnings.
  function keywordPart(text, k) {
    if (!k || !k.primary) return { issues: [], rows: [] };
    const approved = k.source === 'research';
    const vols = new Map((k.detail || []).map((x) => [String(x.kw || '').toLowerCase(), x.sv]));
    const seen = new Set();
    const rows = [];
    const add = (kw, type) => {
      const key = String(kw || '').toLowerCase().replace(/\s+/g, ' ').trim();
      if (!key || seen.has(key)) return;
      seen.add(key);
      const re = kwRe(key);
      rows.push({ kw: key, type, count: re ? (text.match(re) || []).length : 0, sv: vols.has(key) ? vols.get(key) : null });
    };
    add(k.primary, 'Primary');
    (k.must || []).forEach((x) => add(x, 'Must use'));
    (k.secondary || []).forEach((x) => add(x, 'Secondary'));
    const issues = rows.filter((r) => r.count === 0 && r.type !== 'Secondary').map((r) => ({
      type: 'keyword', section: 'Keywords', severity: approved || r.type === 'Primary' ? 'error' : 'warning', marks: [], quote: '',
      problem: r.type === 'Primary'
        ? 'The primary keyword "' + r.kw + '" is not used in the content.'
        : (approved ? 'Must-use keyword "' : 'Suggested must-use keyword "') + r.kw + '" is not used in the content.',
      fix: r.type === 'Primary' ? 'Use it in the Overview heading and the first paragraph.' : 'Add "' + r.kw + '" naturally to the content.'
    }));
    return { issues, rows };
  }

  // ---------- company names ----------
  // A company name reduced to its own words: no accents, no bracketed note, no legal form ("Inc.", "Ltd", "S.p.A.").
  function coreKey(name) {
    return String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\([^)]*\)/g, ' ').toLowerCase()
      .replace(/\bs\.p\.a\b|\bs\.a\b|\bl\.l\.c\b|\bn\.v\b|\bb\.v\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim()
      .split(' ').filter((w) => w && !LEGAL.has(w)).join(' ');
  }

  // What is typed into a search for a company: its name without the bracketed note and the legal form.
  function searchName(name) {
    const words = String(name || '').replace(/\([^)]*\)/g, ' ').replace(/,/g, ' ').trim().split(/\s+/)
      .filter((w) => w && w !== '&' && !LEGAL.has(w.toLowerCase().replace(/\./g, '')));
    return words.join(' ') || String(name || '').trim();
  }

  // Number of single-letter changes between two texts (stops caring above 3).
  function distance(a, b) {
    if (Math.abs(a.length - b.length) > 3) return 9;
    let prev = [];
    for (let j = 0; j <= b.length; j++) prev.push(j);
    for (let i = 1; i <= a.length; i++) {
      const cur = [i];
      for (let j = 1; j <= b.length; j++) {
        cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1)));
      }
      prev = cur;
    }
    return prev[b.length];
  }

  // Two names that are almost, but not exactly, the same: one or two letters apart.
  function close(a, b) {
    if (!a || !b || a === b) return false;
    const n = Math.min(a.length, b.length);
    if (n < 5) return false;
    return distance(a, b) <= (n < 8 ? 1 : 2);
  }

  const LIST_END = /^(research methodology|frequently asked|faqs?\b|how we|custom offerings|recent developments|key industry|about )/i;
  // A name in the running text that ends in a legal form. It must start at the start of a word, so that
  // "The eNose Company" is not read as "Nose Company".
  const NAME_RE = /(?<![A-Za-z0-9])(?:[A-Z][A-Za-z0-9&'-]*\s+){1,4}(?:Inc|Incorporated|Ltd|Limited|LLC|PLC|Corp|Corporation|Company|GmbH)\b\.?/g;

  // The company names in the text: every line of the key players list, the places where a key player is named
  // in the text, and other names in the text that end in a legal form.
  // Returns [{ name, key, list, occ: [{ line, s, e }], status, match, note, sources, similar, parent }].
  function findCompanies(lines) {
    const map = new Map();
    const add = (name, li, s, e, list) => {
      const key = coreKey(name);
      if (key.length < 2) return;
      let c = map.get(key);
      if (!c) { c = { name, key, list: false, occ: [], status: '', match: '', note: '', nearSrc: '', sources: [], similar: '', parent: '' }; map.set(key, c); }
      if (list && !c.list) { c.list = true; c.name = name; }
      c.occ.push({ line: li, s, e });
    };
    // The "key players" line that is followed by a list. (A later FAQ question such as "Who are the key players in
    // the ... market?" is followed by a sentence, not a list, so it is not taken for the list's heading.)
    let head = -1;
    const listy = (s) => { const n = String(s || '').replace(/^[\s\-•·*]+/, '').trim(); return !!n && n.length <= 100 && !/\?$/.test(n) && /^[A-Z0-9]/.test(n); };
    lines.forEach((l, i) => {
      if (head >= 0 || !/key (players|companies)/i.test(l) || l.trim().length > 160) return;
      let k = i + 1;
      while (k < lines.length && !lines[k].trim()) k++;
      if (listy(lines[k]) && listy(lines[k + 1])) head = i;
    });
    if (head < 0) lines.forEach((l, i) => { if (/key (players|companies)/i.test(l) && l.trim().length <= 160) head = i; });
    const listLines = new Set();
    if (head >= 0) {
      for (let li = head + 1; li < lines.length; li++) {
        const raw = lines[li];
        const lead = raw.length - raw.replace(/^[\s\-\u2022\u00b7*]+/, '').length;
        const name = raw.slice(lead).trim();
        if (!name) continue;
        if (name.length > 100 || /\?$/.test(name) || !/^[A-Z0-9]/.test(name) || LIST_END.test(name)) break;
        listLines.add(li);
        add(name, li, lead, lead + name.length, true);
      }
    }
    // Where the key players are named in the text.
    const listed = Array.from(map.values()).map((c) => ({ c, text: c.name.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim().replace(/[.,]+$/, '') }))
      .filter((x) => x.text.length >= 4).sort((a, b) => b.text.length - a.text.length);
    lines.forEach((line, li) => {
      if (listLines.has(li)) return;
      const taken = [];
      listed.forEach((x) => {
        let at = line.indexOf(x.text);
        while (at >= 0) {
          const end = at + x.text.length;
          const whole = !/[A-Za-z0-9]/.test(line.charAt(at - 1)) && !/[A-Za-z0-9]/.test(line.charAt(end));
          if (whole && !inSpans(taken, at, end)) { taken.push([at, end]); x.c.occ.push({ line: li, s: at, e: end }); }
          at = line.indexOf(x.text, end);
        }
      });
      NAME_RE.lastIndex = 0;
      let m;
      while ((m = NAME_RE.exec(line))) {
        if (inSpans(taken, m.index, m.index + m[0].length)) continue;
        add(m[0].replace(/\s+/g, ' ').trim(), li, m.index, m.index + m[0].length, false);
      }
    });
    return Array.from(map.values());
  }

  const COMPANY_WORD = /\b(?:inc|ltd|limited|llc|plc|corp|corporation|company|gmbh|ag|sa|nv|bv|group|holdings)\b/i;
  const COMPANY_DESC = /compan|business|corporation|manufactur|enterprise|conglomerate|firm\b|start-?up|brand|retailer|bank|airline|supplier|producer|developer/i;

  // Looks one name up in Wikipedia, Wikidata and the GLEIF register at the same time.
  // Returns { key, found: [{ src, name }], near: { src, name } | null, similar, errors: [] }.
  // - A one-word name that is also an ordinary word ("Nose", "Target") only counts when the source clearly means
  //   a company: its name carries a legal form, or Wikidata describes it as a company.
  // - "near" (a name one or two letters away) comes only from article titles and Wikidata names. Wikipedia's
  //   "did you mean" guess is not used: it suggests ordinary words ("sentiment" for "Sensigent").
  // - The GLEIF register holds millions of small companies with look-alike names, so a near match there is only
  //   kept as a note ("similar") and never flagged.
  async function lookupName(name) {
    const key = coreKey(name);
    const out = { key, found: [], near: null, similar: '', errors: [] };
    if (key.length < 2) return out;
    const weak = key.indexOf(' ') < 0 && !!C.dict && C.dict.check(key);
    const q = encodeURIComponent(searchName(name));
    const full = encodeURIComponent(String(name).replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim());
    const pick = (src, items, canFlag) => {
      const cands = items.filter((x) => x && x.t).map((x) => ({ t: String(x.t), d: String(x.d || ''), k: coreKey(x.t) })).filter((x) => x.k);
      const real = (x) => !weak || COMPANY_WORD.test(x.t) || COMPANY_DESC.test(x.d);
      const hit = cands.find((x) => x.k === key && real(x)) || cands.find((x) => x.k.indexOf(key + ' ') === 0 && real(x));
      if (hit) { out.found.push({ src, name: hit.t }); return; }
      if (weak) return;
      const n = cands.find((x) => close(x.k, key));
      if (!n) return;
      if (canFlag) { if (!out.near) out.near = { src, name: n.t }; } else if (!out.similar) out.similar = n.t;
    };
    await Promise.all([
      ask('wikipedia', 'action=query&list=search&srlimit=5&srprop=&srsearch=' + q).then((j) => {
        pick('Wikipedia', ((j.query || {}).search || []).map((x) => ({ t: x.title })), true);
      }).catch((e) => out.errors.push('Wikipedia: ' + e.message)),
      ask('wikidata', 'action=wbsearchentities&language=en&uselang=en&type=item&limit=5&search=' + q).then((j) => {
        const items = [];
        (j.search || []).forEach((x) => {
          items.push({ t: x.label, d: x.description }, { t: (x.match || {}).text, d: x.description });
          (x.aliases || []).forEach((a) => items.push({ t: a, d: x.description }));
        });
        pick('Wikidata', items, true);
      }).catch((e) => out.errors.push('Wikidata: ' + e.message)),
      ask('gleif', 'field=entity.legalName&q=' + full).then((j) => {
        pick('GLEIF register', (j.data || []).map((x) => ({ t: (x.attributes || {}).value })), false);
      }).catch((e) => out.errors.push('GLEIF register: ' + e.message))
    ]);
    return out;
  }

  // Checks one company.
  // 1. Wikipedia, Wikidata and the GLEIF register (lookupName).
  // 2. If none has it: the company's own website. The server tries the addresses the name would have and
  //    counts a site only when the company's name is on it (api/content.js "site").
  // 3. If still nothing and the name has a second name in brackets ("Odotech (Envirosuite Limited)"), that
  //    second name is looked up and reported as a note.
  // "Verified" = at least one source has the name with this spelling (c.sources lists them).
  // "Check spelling" = nothing has it, and Wikipedia or Wikidata has a name one or two letters away.
  // "Not found" = found nowhere. "Not checked" = none of the sources could be asked.
  async function verifyOne(c) {
    const main = await lookupName(c.name);
    const found = main.found;
    const errors = main.errors.slice();
    if (!found.length) {
      try {
        const r = await KR.api('content', 'site', { name: c.name });
        if (r.found) found.push({ src: 'Company website', name: r.host, url: r.url });
      } catch (e) {
        errors.push('Company website: ' + e.message);
      }
    }
    c.parent = '';
    const br = ((c.name.match(/\(([^)]{3,})\)/) || [])[1] || '').trim();
    if (!found.length && br) {
      const p = await lookupName(br);
      if (p.found.length) c.parent = 'The name in brackets, "' + br + '", was found (' + p.found[0].src + ': ' + p.found[0].name + ').';
    }
    c.sources = found;
    c.similar = main.similar;
    c.nearSrc = '';
    c.note = errors.length && errors.length < 4 ? 'Could not ask: ' + errors.map((e) => e.split(':')[0]).join(', ') + '.' : '';
    if (found.length) { c.status = 'Verified'; c.match = found[0].name; return; }
    if (main.near) { c.status = 'Check spelling'; c.match = main.near.name; c.nearSrc = main.near.src; return; }
    if (errors.length >= 4) { c.status = 'Not checked'; c.note = 'The lookups could not be made (' + errors[0] + ').'; return; }
    c.status = 'Not found';
  }

  // The companies that get looked up: the key players first, then the names found in the text.
  function toVerify(companies) {
    return companies.filter((c) => c.list).concat(companies.filter((c) => !c.list)).slice(0, MAX_COMPANIES);
  }

  // Findings from the lookup: only a different spelling in Wikipedia or Wikidata is a finding.
  function lookupIssues(companies) {
    return companies.filter((c) => c.status === 'Check spelling').map((c) => ({
      type: 'name', section: 'Company name', severity: 'check', marks: c.occ, quote: c.name,
      problem: '"' + c.name + '" was not found with this spelling (Wikipedia, Wikidata, the GLEIF register, the company\'s website), but ' + (c.nearSrc || 'Wikipedia') + ' has "' + c.match + '".',
      fix: 'Check the spelling against the company\'s own website.'
    }));
  }

  // ---------- the check ----------
  // kws = the report's keywords (see keywordPart), or null when the keywords are checked elsewhere (the RD tab).
  function analyse(text, d, kws) {
    // Words to leave alone: the ones this person ignored and the terms Wiktionary or Wikipedia confirmed.
    const ign = stored(IGNORE_KEY);
    stored(TERMS_KEY).forEach((w) => ign.add(w));
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n').map(clean);
    const spans = lines.map(urlSpans);
    const titles = lines.map(titleLike);
    let para = 0;
    const paraNo = lines.map((l) => (l.trim() ? ++para : para));

    // 0. Keywords and company names. Company words are names, so they are never spell-checked as ordinary words.
    const kw = keywordPart(lines.join('\n'), kws);
    const companies = findCompanies(lines);
    const nameWords = new Set();
    companies.forEach((c) => (c.name.match(/[A-Za-z]{3,}/g) || []).forEach((w) => nameWords.add(w.toLowerCase())));
    const names = [];
    const listed = companies.filter((c) => c.list);
    companies.filter((c) => !c.list).forEach((c) => {
      const hit = listed.find((l) => close(c.key, l.key));
      if (!hit) return;
      names.push({
        type: 'name', section: 'Company name', severity: 'warning', marks: c.occ, quote: c.name,
        problem: '"' + c.name + '" is spelled differently from "' + hit.name + '" in the key players list.',
        fix: 'Use one spelling for the company everywhere.'
      });
    });

    // 1. Spelling.
    const toks = lines.map((line, li) => tokensOf(line, spans[li]));
    // Capitalised words seen in the middle of a sentence are names; they are not flagged at a sentence start either.
    const midCaps = new Set();
    toks.forEach((list, li) => list.forEach((t) => { if (t.cap && !t.start && !titles[li]) midCaps.add(t.w.toLowerCase()); }));
    const bad = new Map();
    const flag = (word, li, s, e, sev) => {
      const key = word.toLowerCase();
      let b = bad.get(key);
      if (!b) { b = { type: 'spelling', section: 'Spelling', word, severity: sev, marks: [] }; bad.set(key, b); }
      if (sev === 'error') b.severity = 'error';
      b.marks.push({ line: li, s, e });
    };
    toks.forEach((list, li) => list.forEach((t) => {
      let sev = 'error';
      const lw = t.w.toLowerCase();
      if (nameWords.has(lw)) return;
      if (t.cap) {
        if (titles[li] || !t.start || midCaps.has(lw)) return;
        sev = 'check';
      }
      if (known(d, t.w, ign)) return;
      if (t.w.indexOf('-') < 0) { flag(t.w, li, t.s, t.e, sev); return; }
      let pos = t.s;
      t.w.split('-').forEach((part) => {
        const s = pos;
        pos += part.length + 1;
        if (part.length <= 2 || PREFIX.has(part.toLowerCase()) || nameWords.has(part.toLowerCase()) || known(d, part, ign)) return;
        flag(part, li, s, s + part.length, sev);
      });
    }));
    // US English beyond single words: dates written day-month-year and "per cent" (the same rules as the server's).
    const usage = [];
    lines.forEach((line, li) => {
      let m;
      const date = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(January|February|March|April|May|June|July|August|September|October|November|December),?\s+((?:19|20)\d{2})\b/g;
      while ((m = date.exec(line))) {
        if (inSpans(spans[li], m.index, m.index + m[0].length)) continue;
        usage.push({ type: 'spelling', section: 'US English', word: m[0], severity: 'warning', marks: [{ line: li, s: m.index, e: m.index + m[0].length }], quote: m[0], us: m[2] + ' ' + Number(m[1]) + ', ' + m[3], problem: 'US English writes dates as month, day, year.', fix: 'Write "' + m[2] + ' ' + Number(m[1]) + ', ' + m[3] + '".' });
      }
      const pc = /\bper cent\b/gi;
      while ((m = pc.exec(line))) usage.push({ type: 'spelling', section: 'US English', word: m[0], severity: 'warning', marks: [{ line: li, s: m.index, e: m.index + m[0].length }], quote: m[0], us: 'percent', problem: 'US English writes "percent" as one word.', fix: 'Write "percent" (or use the % sign).' });
    });
    const spelling = Array.from(bad.values()).map((b) => {
      const first = b.marks[0];
      const times = b.marks.length > 1 ? ' (used ' + b.marks.length + ' times)' : '';
      b.quote = context(lines[first.line], first.s, first.e);
      b.us = usForm(d, b.word);
      if (b.us) {
        // A British spelling is a definite error, wherever it stands in the sentence.
        b.severity = 'error';
        b.problem = '"' + b.word + '" is a British spelling' + times + '.';
        b.fix = 'Use the US spelling "' + b.us + '".';
      } else {
        b.problem = '"' + b.word + '" is not in the US English dictionary' + times + (b.severity === 'check' ? '. It starts a sentence, so it may be a name.' : '.');
        b.fix = '';
      }
      return b;
    }).sort((a, b) => (a.severity === b.severity ? b.marks.length - a.marks.length : (a.severity === 'error' ? -1 : 1)));

    // 2. Repeated sentences and repeated words.
    const repeated = [];
    const seen = new Map();
    lines.forEach((line, li) => sentencesOf(line).forEach((sp) => {
      const key = plain(line.slice(sp.s, sp.e));
      if (key.length < 35 || key.split(' ').length < 6) return;
      if (!seen.has(key)) seen.set(key, []);
      seen.get(key).push({ line: li, s: sp.s, e: sp.e });
    }));
    seen.forEach((list) => {
      if (list.length < 2) return;
      const first = list[0];
      const where = Array.from(new Set(list.map((x) => paraNo[x.line]))).join(', ');
      repeated.push({
        type: 'repeat', section: 'Repeated sentence', severity: 'warning', marks: list,
        quote: lines[first.line].slice(first.s, first.e).slice(0, 300),
        problem: 'This sentence appears ' + list.length + ' times (paragraph ' + where + ').',
        fix: 'Keep it once and remove the repeat.'
      });
    });
    lines.forEach((line, li) => {
      const re = /\b([A-Za-z]{2,})[ \t]+\1\b/gi;
      let m;
      while ((m = re.exec(line))) {
        if (/^(that|had)$/i.test(m[1]) || inSpans(spans[li], m.index, m.index + m[0].length)) continue;
        repeated.push({
          type: 'repeat', section: 'Repeated word', severity: 'error', marks: [{ line: li, s: m.index, e: m.index + m[0].length }],
          quote: context(line, m.index, m.index + m[0].length),
          problem: 'The word "' + m[1] + '" is written twice in a row.',
          fix: 'Remove the duplicate "' + m[1] + '".'
        });
      }
    });

    // 3. Spacing.
    const spacing = [];
    lines.forEach((line, li) => {
      const add = (s, e, problem, fix) => {
        if (inSpans(spans[li], s, e)) return;
        spacing.push({ type: 'spacing', section: 'Spacing', severity: 'warning', marks: [{ line: li, s, e }], quote: context(line, s, e), problem, fix });
      };
      let m;
      let re = /[ \t]{2,}/g;
      while ((m = re.exec(line))) {
        const s = m.index;
        const e = s + m[0].length;
        if (s === 0 || e >= line.length) continue;
        add(s, e, 'More than one space between words.', 'Use a single space.');
      }
      re = /[ \t]+[,.;:!?](?=\s|$)/g;
      while ((m = re.exec(line))) {
        if (m.index === 0 || !/[A-Za-z0-9)\]"'%]/.test(line.charAt(m.index - 1))) continue;
        add(m.index, m.index + m[0].length, 'Space before the punctuation mark.', 'Remove the space before "' + m[0].trim() + '".');
      }
      re = /[A-Za-z)][,;:!?][A-Za-z]/g;
      while ((m = re.exec(line))) add(m.index, m.index + 3, 'Missing space after the punctuation mark.', 'Add a space after "' + m[0].charAt(1) + '".');
      re = /[a-z]{2}\.[A-Z][a-z]/g;
      while ((m = re.exec(line))) add(m.index + 1, m.index + 4, 'Missing space after the full stop.', 'Add a space after the full stop.');
      re = /\([ \t]+(?=\S)/g;
      while ((m = re.exec(line))) add(m.index, m.index + m[0].length, 'Space after the opening bracket.', 'Remove the space after "(".');
      re = /[ \t]+\)/g;
      while ((m = re.exec(line))) {
        if (m.index === 0) continue;
        add(m.index, m.index + m[0].length, 'Space before the closing bracket.', 'Remove the space before ")".');
      }
    });

    return finalise({
      text, kws: kws || null, lines, companies, kwRows: kw.rows, terms: [],
      base: kw.issues.concat(spelling, usage, names, repeated, spacing),
      words: (String(text || '').match(/[A-Za-z0-9][A-Za-z0-9'&.-]*/g) || []).length
    });
  }

  // Puts the findings in their final order (the company lookup adds its own), numbers them and places the highlights.
  function finalise(res) {
    const all = res.base.concat(lookupIssues(res.companies));
    res.issues = [];
    ORDER.forEach((type) => all.forEach((it) => { if (it.type === type) res.issues.push(it); }));
    res.marks = res.lines.map(() => []);
    res.issues.forEach((it, ci) => {
      it.marks.forEach((mk) => res.marks[mk.line].push({ s: mk.s, e: mk.e, type: it.type, ci, title: it.section + ': ' + it.problem }));
    });
    const n = (type) => res.issues.filter((it) => it.type === type).length;
    res.counts = { keywords: n('keyword'), spelling: n('spelling'), names: n('name'), repeated: n('repeat'), spacing: n('spacing') };
    return res;
  }

  function setFix(it) {
    if (it.type !== 'spelling' || it.us) return;
    const sug = (it.suggestions || []).filter(Boolean);
    it.fix = sug.length ? 'Did you mean: ' + sug.join(', ') + '?' : 'Correct the spelling. If it is a correct term or a name, click "Ignore word".';
  }

  // The whole check for one text. opts.prog = a KR.progress list; opts.keywords = the report's keywords or null.
  async function check(text, opts) {
    const o = opts || {};
    const prog = o.prog || KR.progress(document.createElement('div'));
    let s = prog.step(C.dict ? 'US English dictionary ready' : 'Loading the US English dictionary (first check only)...');
    const d = await loadDict();
    s.done('US English dictionary ready');
    s = prog.step('Checking spelling, repeated sentences and spacing...');
    await KR.sleep(30);
    let res = analyse(text, d, o.keywords || null);

    // Words the dictionary does not know are looked up before they are flagged.
    const unknown = res.issues.filter((it) => it.type === 'spelling' && !it.us && it.severity === 'error').map((it) => it.word.toLowerCase()).slice(0, 40);
    let accepted = [];
    let listed = new Map();
    if (unknown.length) {
      const st = prog.step('Looking up ' + unknown.length + ' word' + (unknown.length === 1 ? '' : 's') + ' the dictionary does not know (Wiktionary, Wikipedia)...');
      try {
        listed = await lookupTerms(unknown);
        accepted = unknown.filter((w) => (listed.get(w) || {}).status === 'ok').map((w) => ({ word: w, how: listed.get(w).how }));
        if (accepted.length) {
          store(TERMS_KEY, accepted.map((x) => x.word));
          res = analyse(text, d, o.keywords || null);
        }
        st.done(accepted.length ? 'Accepted as real terms: ' + accepted.map((x) => x.word).join(', ') : 'None of those words was found as a real term, so they stay flagged');
      } catch (e) {
        st.fail('Unknown words could not be looked up (' + e.message + '), so they stay flagged. Use "Ignore word" for correct terms.');
      }
    }
    res.terms = accepted;
    res.issues.forEach((it) => {
      if (it.type === 'spelling' && (listed.get(it.word.toLowerCase()) || {}).status === 'misspelling') it.problem += ' Wiktionary lists it as a common misspelling.';
    });
    const c = res.counts;
    s.done('Checked ' + res.words.toLocaleString('en-US') + ' words: ' + (res.kws ? c.keywords + ' keyword, ' : '') + c.spelling + ' spelling, ' + c.repeated + ' repeated, ' + c.spacing + ' spacing');

    const todo = toVerify(res.companies);
    if (todo.length) {
      const label = 'Looking up company names (Wikipedia, Wikidata, GLEIF register, company website)... ';
      s = prog.step(label + '0/' + todo.length);
      let done = 0;
      const st = s;
      await KR.runLimited(todo.map((co) => async () => {
        await verifyOne(co);
        done++;
        st.set(label + done + '/' + todo.length);
      }), 3);
      finalise(res);
      const n = (status) => todo.filter((co) => co.status === status).length;
      const failed = n('Not checked');
      const web = todo.filter((co) => co.sources.some((x) => x.url)).length;
      if (failed === todo.length) s.fail('Company names were not looked up. ' + (todo[0].note || 'The sources could not be asked.'));
      else s.done('Company names: ' + n('Verified') + ' found (' + web + ' of them by the company\'s website), ' + n('Check spelling') + ' to check, ' + n('Not found') + ' not found' + (failed ? ', ' + failed + ' not looked up' : ''));
    }

    const need = res.issues.filter((it) => it.type === 'spelling' && !it.us && it.word.length <= 14).slice(0, 30);
    if (need.length) {
      s = prog.step('Looking up suggested spellings...');
      for (let i = 0; i < need.length; i++) {
        try { need[i].suggestions = d.suggest(need[i].word, 3) || []; } catch (e) { need[i].suggestions = []; }
        s.set('Looking up suggested spellings... ' + (i + 1) + '/' + need.length);
        await KR.sleep(0);
      }
      s.done('Suggested spellings added');
    }
    res.issues.forEach(setFix);
    return res;
  }

  // The same text checked again after "Ignore word". Company lookups and suggestions already made are kept.
  function recheck(old) {
    const oldSug = new Map(old.issues.filter((it) => it.type === 'spelling').map((it) => [it.word.toLowerCase(), it.suggestions]));
    const oldCo = new Map((old.companies || []).map((co) => [co.key, co]));
    const res = analyse(old.text, C.dict, old.kws);
    res.terms = old.terms || [];
    res.companies.forEach((co) => {
      const o = oldCo.get(co.key);
      if (o) { co.status = o.status; co.match = o.match; co.note = o.note; co.nearSrc = o.nearSrc; co.sources = o.sources || []; co.similar = o.similar || ''; co.parent = o.parent || ''; }
    });
    finalise(res);
    res.issues.forEach((it) => {
      if (it.type === 'spelling') it.suggestions = oldSug.get(it.word.toLowerCase()) || [];
      setFix(it);
    });
    return res;
  }

  // ---------- rendering ----------
  // One line with its problems highlighted. Where two problems overlap, the piece carries both.
  function lineHtml(line, marks) {
    if (!marks.length) return esc(line);
    const cuts = new Set([0, line.length]);
    marks.forEach((m) => { cuts.add(m.s); cuts.add(m.e); });
    const pts = Array.from(cuts).sort((a, b) => a - b);
    let out = '';
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const act = marks.filter((m) => m.s <= a && m.e >= b).sort((x, y) => RANK[x.type] - RANK[y.type]);
      const seg = esc(line.slice(a, b));
      if (!act.length) { out += seg; continue; }
      out += '<span data-ci="' + act.map((m) => m.ci).join(' ') + '" title="' + esc(act.map((m) => m.title).join(' | ')) + '" style="' + STYLE[act[0].type] + '">' + seg + '</span>';
    }
    return out;
  }

  function swatch(type, label) { return '<span style="' + STYLE[type] + ';padding:0 6px">' + label + '</span>'; }

  function issueHtml(it, ci) {
    const jump = it.marks && it.marks.length;
    return '<div class="issue" data-ci="' + ci + '"' + (jump ? ' style="cursor:pointer" title="Click to see it in the text"' : '') + '><span class="sev ' + esc(it.severity) + '">' + esc(it.severity) + '</span>' +
      '<span class="sec">' + esc(it.section) + '</span>' +
      (it.type === 'spelling' && !it.us ? '<button type="button" class="btn tiny ghost" style="float:right" data-ctign="' + esc(it.word) + '" title="Stop flagging this word in this browser">Ignore word</button>' : '') +
      '<div>' + esc(it.problem) + '</div>' +
      (it.quote ? '<div class="quote">' + esc(it.quote) + '</div>' : '') +
      (it.fix ? '<div class="fix">Fix: ' + esc(it.fix) + '</div>' : '') + '</div>';
  }

  function listHtml(res, type, emptyMsg) {
    const list = res.issues.map((it, ci) => ({ it, ci })).filter((x) => x.it.type === type);
    if (!list.length) return emptyMsg ? '<p class="ok-msg">' + esc(emptyMsg) + '</p>' : '';
    const shown = list.slice(0, MAX_LISTED);
    return shown.map((x) => issueHtml(x.it, x.ci)).join('') +
      (list.length > shown.length ? '<p class="hint">' + (list.length - shown.length) + ' more are highlighted in the text but not listed here.</p>' : '');
  }

  function sourceLine(k) {
    if (!k) return '';
    if (k.source === 'research') return 'Keywords of the approved report "' + k.name + '" in the Research List.';
    if (k.source === 'mangools') return '"' + k.primary + '" is a new keyword (not in the Research List). The secondary keywords below are suggested from Mangools search data: the ones people search most are marked "Must use".';
    return '"' + k.primary + '" is a new keyword (not in the Research List). Mangools could not be asked' + (k.note ? ' (' + k.note + ')' : '') + ', so the standard report searches are suggested.';
  }

  function keywordsHtml(res) {
    const rows = res.kwRows || [];
    const hasVol = rows.some((r) => r.sv !== null && r.sv !== undefined);
    return '<p class="hint">' + esc(sourceLine(res.kws)) + '</p>' +
      listHtml(res, 'keyword', 'The primary keyword and every must-use keyword are used.') +
      '<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Keyword</th><th>Type</th>' + (hasVol ? '<th>Searches a month</th>' : '') + '<th>Times used</th></tr></thead><tbody>' +
      rows.map((r) => '<tr><td><b>' + esc(r.kw) + '</b></td><td>' + esc(r.type) + '</td>' + (hasVol ? '<td>' + KR.fmtNum(r.sv) + '</td>' : '') +
        '<td>' + (r.count ? r.count : '<span class="tag bad">' + (r.type === 'Secondary' ? 'Not used' : 'Missing') + '</span>') + '</td></tr>').join('') +
      '</tbody></table></div>';
  }

  function termsHtml(res) {
    const list = res.terms || [];
    if (!list.length) return '';
    return '<p class="note">Looked up and accepted as real terms, so not flagged: ' + list.map((x) => '<b>' + esc(x.word) + '</b> (' + esc(x.how) + ')').join(', ') +
      '. They are remembered in this browser.</p>';
  }

  function sourceHtml(x) {
    if (x.url && /^https?:\/\//i.test(x.url)) return esc(x.src) + ' (<a href="' + esc(x.url) + '" target="_blank" rel="noopener">' + esc(x.name) + '</a>)';
    return esc(x.src) + ' (' + esc(x.name) + ')';
  }

  function companyStatus(c) {
    const extra = c.note ? ' <span class="small muted">' + esc(c.note) + '</span>' : '';
    if (c.status === 'Verified') {
      const n = c.sources.length;
      return '<span class="tag ok">Found</span> <span class="small">confirmed by ' + n + ' source' + (n === 1 ? '' : 's') + ': ' + c.sources.map(sourceHtml).join('; ') + '</span>' + extra;
    }
    if (c.status === 'Check spelling') return '<span class="tag bad">Check spelling</span> <span class="small">' + esc(c.nearSrc || 'Wikipedia') + ' has: ' + esc(c.match) + '</span>' + extra;
    if (c.status === 'Not found') return '<span class="tag">Not found</span> <span class="small muted">not in Wikipedia, Wikidata or the GLEIF register, and no website with this name was found; not an error, check by hand.' +
      (c.parent ? ' ' + esc(c.parent) : '') + (c.similar ? ' A similar registered name: ' + esc(c.similar) + '.' : '') + '</span>' + extra;
    if (c.status === 'Not checked') return '<span class="tag">Not checked</span> <span class="small muted">' + esc(c.note) + '</span>';
    return '<span class="small muted">Not looked up (only the first ' + MAX_COMPANIES + ' names are)</span>';
  }

  function companiesHtml(res) {
    const list = res.companies || [];
    if (!list.length) return '<p class="hint">No key players list and no company names ending in Inc., Ltd, Corporation or similar were found in the text.</p>';
    const rows = list.slice().sort((a, b) => (b.list ? 1 : 0) - (a.list ? 1 : 0));
    return '<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Company</th><th>Where</th><th>Lookup</th></tr></thead><tbody>' +
      rows.map((c) => '<tr><td><b>' + esc(c.name) + '</b></td><td class="small">' + (c.list ? 'Key players list' : 'In the text') + (c.occ.length > 1 ? ' · ' + c.occ.length + ' times' : '') + '</td>' +
        '<td>' + companyStatus(c) + '</td></tr>').join('') + '</tbody></table></div>' +
      '<p class="hint">Each name is looked up in three free sources: Wikipedia, Wikidata (Wikipedia\'s database, which also knows other names of a company) and the GLEIF register of legal company names. ' +
      'A company none of them has is then looked for on the web: the website address its name would have is opened, and it counts only when the company\'s name is on that site (click the address to see it). ' +
      '"Found" means at least one source has the company with this spelling. The legal form (Inc., Ltd, GmbH) is not compared. "Not found" is not counted as an error.</p>';
  }

  function card(title, body) { return '<div class="card"><h2>' + esc(title) + '</h2>' + body + '</div>'; }
  function cell(n, label, bad) { return '<div class="cell"><div class="num' + (bad ? ' bad' : n === 0 ? ' good' : '') + '">' + n + '</div><div class="lbl">' + esc(label) + '</div></div>'; }

  function totalOf(c) { return c.keywords + c.spelling + c.names + c.repeated + c.spacing; }

  // All the result cards for one check. prefix keeps the ids of the three tabs apart ("ct", "rdx", "dmx").
  function resultsHtml(res, prefix) {
    const c = res.counts;
    const total = totalOf(c);
    const text = res.lines.map((line, li) => (line.trim() ? '<p style="white-space:pre-wrap;margin:0 0 10px">' + lineHtml(line, res.marks[li]) + '</p>' : '')).join('');
    return card('Content check (no AI): ' + (total ? total + ' issue' + (total === 1 ? '' : 's') + ' found' : 'no issues found'),
        '<div class="summary">' + cell(res.words.toLocaleString('en-US'), 'Words') + (res.kws ? cell(c.keywords, 'Keywords missing', c.keywords > 0) : '') +
        cell(c.spelling, 'Spelling', c.spelling > 0) + cell(c.names, 'Company names', c.names > 0) +
        cell(c.repeated, 'Repeated sentences or words', c.repeated > 0) + cell(c.spacing, 'Spacing', c.spacing > 0) + '</div>' +
        '<p class="hint">Checked with a US English dictionary, plain rules, and free lookups (Wiktionary and Wikipedia for unknown words; Wikipedia, Wikidata, the GLEIF register and company websites for company names). No AI was used.</p>') +
      (res.kws ? card('Keywords', keywordsHtml(res)) : '') +
      card('Content with the errors highlighted',
        '<p class="hint">' + swatch('spelling', 'Spelling') + ' ' + swatch('name', 'Company name') + ' ' + swatch('repeat', 'Repeated') + ' ' + swatch('spacing', 'Spacing') +
        ' &nbsp;Hover over a highlight to read the problem, or click an issue below to jump to it.</p>' +
        '<div id="' + prefix + 'Highlight" class="kr-preview" style="max-height:640px">' + text + '</div>') +
      card('Spelling (US English)', termsHtml(res) + listHtml(res, 'spelling', 'No spelling errors found.') +
        '<p class="hint">A word the dictionary does not know is flagged only if it is also not an English word in Wiktionary and not widely used on Wikipedia. Names are not spell-checked as ordinary words: company names, words in capitals, capitalised words in the middle of a sentence, and headings or lists in title case. "Ignore word" is remembered in this browser only.</p>') +
      card('Company names', (c.names ? listHtml(res, 'name', '') : '<p class="ok-msg">No company name problems found.</p>') + companiesHtml(res)) +
      card('Repeated sentences and words', listHtml(res, 'repeat', 'No sentence or word is repeated.')) +
      card('Spacing', listHtml(res, 'spacing', 'No spacing problems found.'));
  }

  function jumpTo(prefix, ci) {
    const box = document.getElementById(prefix + 'Highlight');
    const el = box ? box.querySelector('[data-ci~="' + ci + '"]') : null;
    if (!el) return;
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 3;
    el.style.outline = '2px solid #232323';
    setTimeout(() => { el.style.outline = ''; }, 1500);
  }

  // A place on the page that shows one check and handles its clicks ("Ignore word", jump to the problem).
  function makeView(box, prefix) {
    const V = { last: null, savedSig: '' };
    V.show = (res) => {
      V.last = res || null;
      box.innerHTML = res ? resultsHtml(res, prefix) : '';
    };
    box.addEventListener('click', (e) => {
      const ig = e.target.closest('[data-ctign]');
      if (ig) {
        if (!V.last || !C.dict) return;
        const word = ig.getAttribute('data-ctign');
        store(IGNORE_KEY, [word]);
        V.show(recheck(V.last));
        KR.toast('"' + word + '" will no longer be flagged in this browser.', 'ok');
        return;
      }
      if (e.target.closest('a,button,#' + prefix + 'Highlight')) return;
      const iss = e.target.closest('.issue[data-ci]');
      if (iss) jumpTo(prefix, iss.getAttribute('data-ci'));
    });
    return V;
  }

  // ---------- the log ----------
  function logLines(res) {
    const list = res.issues;
    let out = list.slice(0, MAX_LISTED).map((x, i) => (i + 1) + '. [' + x.severity + '] ' + x.section + ': ' + x.problem + (x.fix ? ' -> ' + x.fix : '') + (x.quote ? ' | "' + x.quote + '"' : '')).join('\n') +
      (list.length > MAX_LISTED ? '\n(' + (list.length - MAX_LISTED) + ' more findings were not listed.)' : '');
    if (res.kws) out += '\nKeywords checked (' + (res.kws.source === 'research' ? 'Research List' : res.kws.source === 'mangools' ? 'new keyword, suggested from Mangools' : 'new keyword, standard report searches') + '): ' +
      (res.kwRows || []).map((r) => r.kw + ' [' + r.type + '] x' + r.count).join('; ') + '.';
    if ((res.terms || []).length) out += '\nUnknown words accepted as real terms: ' + res.terms.map((x) => x.word + ' (' + x.how + ')').join('; ') + '.';
    const by = (status) => (res.companies || []).filter((c) => c.status === status);
    const found = by('Verified').map((c) => c.name + ' (' + c.sources.map((x) => x.src + (x.url ? ' ' + x.name : '')).join(', ') + ')');
    const missing = by('Not found').map((c) => c.name);
    const skipped = by('Not checked').map((c) => c.name);
    if (found.length) out += '\nCompany names found: ' + found.join('; ') + '.';
    if (missing.length) out += '\nCompany names found nowhere (not counted as errors; check by hand): ' + missing.join('; ') + '.';
    if (skipped.length) out += '\nCompany names not looked up (the sources could not be asked): ' + skipped.join('; ') + '.';
    return out.trim();
  }

  function sigOf(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return s.length + ':' + (h >>> 0).toString(36);
  }

  // Logs one check. view remembers the last text it logged, so the same text is not logged twice in a row.
  async function save(name, res, prog, view) {
    const sig = sigOf(String(name || '') + '\u0001' + res.text);
    if (view && sig === view.savedSig) { prog.info('This exact text is already in the log, so a second entry was not added.'); return; }
    const sv = prog.step('Saving the check to the log...');
    try {
      const r = await KR.api('content', 'save', { name: String(name || ''), words: res.words, counts: res.counts, findings: logLines(res) });
      if (view) view.savedSig = sig;
      sv.done('Logged in the "Content" sheet: ' + r.by + ', ' + r.at);
      loadLog();
    } catch (e) {
      sv.fail('The check was not logged: ' + e.message);
    }
  }

  function noteLineHtml(line) {
    const m = line.match(/^\d+\.\s*\[(error|warning|check)\]\s*(.*)$/i);
    if (!m) return '<div class="issue"><div>' + esc(line) + '</div></div>';
    const sev = m[1].toLowerCase();
    let rest = m[2];
    let quote = '';
    const qi = rest.lastIndexOf(' | "');
    if (qi >= 0 && /"$/.test(rest)) { quote = rest.slice(qi + 4, -1); rest = rest.slice(0, qi); }
    let fix = '';
    const fi = rest.indexOf(' -> ');
    if (fi >= 0) { fix = rest.slice(fi + 4); rest = rest.slice(0, fi); }
    return '<div class="issue"><span class="sev ' + sev + '">' + sev + '</span><div>' + esc(rest) + '</div>' +
      (quote ? '<div class="quote">' + esc(quote) + '</div>' : '') + (fix ? '<div class="fix">Fix: ' + esc(fix) + '</div>' : '') + '</div>';
  }

  function renderLog() {
    const box = $('#ctLog');
    if (!box) return;
    if (!C.log.length) { box.innerHTML = '<p class="hint">No content checks have been logged yet.</p>'; return; }
    box.innerHTML = '<div class="tbl-wrap"><table class="tbl"><thead><tr><th>When</th><th>Content</th><th>Checked by</th><th>Findings</th><th></th></tr></thead><tbody>' +
      C.log.map((x, i) => '<tr><td class="small nowrap">' + esc(x.at) + '</td><td><b>' + esc(x.name || '(no name)') + '</b></td><td class="small">' + esc(x.by || 'unknown') + '</td>' +
        '<td class="small">' + esc(x.summary) + '</td><td><button class="btn tiny" type="button" data-ctview="' + i + '">View</button></td></tr>').join('') +
      '</tbody></table></div>';
  }

  async function loadLog() {
    const box = $('#ctLog');
    if (!box) return;
    if (!C.log.length) box.innerHTML = '<p class="hint">Loading...</p>';
    try {
      const r = await KR.api('content', 'list');
      C.log = r.results || [];
      renderLog();
    } catch (e) {
      box.innerHTML = '<p class="err">' + esc(e.message) + '</p>';
    }
  }

  async function viewLog(i, btn) {
    const x = C.log[i];
    if (!x) return;
    KR.busy(btn, true, 'Opening...');
    try {
      const d = await KR.api('content', 'get', { row: x.row, at: x.at });
      const lines = String(d.notes || '').split('\n').map((l) => l.trim()).filter(Boolean);
      const head = lines.shift() || '';
      $('#ctLogDetail').innerHTML = '<div class="group"><div class="group-head"><b>' + esc(d.name || '(no name)') + '</b> <span class="muted small">' + esc(d.at) + ' · checked by ' + esc(d.by || 'unknown') + '</span></div>' +
        '<p class="small">' + esc(head) + '</p>' + (lines.length ? lines.map(noteLineHtml).join('') : '') + '</div>';
      $('#ctLogDetail').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (e) {
      KR.toast(e.message, 'err');
    } finally {
      KR.busy(btn, false);
    }
  }

  // ---------- the Content tab ----------
  let ctView = null;

  async function run() {
    const btn = $('#ctRun');
    const prog = KR.progress('#ctProgress');
    const text = $('#ctText').value;
    if (text.trim().length < 20) { KR.toast('Paste the content first.', 'err'); return; }
    KR.busy(btn, true, 'Checking...');
    try {
      // The report and its keywords are found from the text itself (js/autocheck.js).
      let kws = null;
      if (KR.autoKeywords) {
        try { kws = await KR.autoKeywords(text, prog); } catch (e) { kws = null; }
      }
      if (kws) {
        if (!$('#ctName').value.trim()) $('#ctName').value = kws.name;
        prog.info('Report found from the content: ' + kws.name + ' · primary keyword "' + kws.primary + '" · ' + kws.must.length + ' must-use keyword' + (kws.must.length === 1 ? '' : 's') +
          (kws.source === 'research' ? ' from the Research List' : kws.source === 'mangools' ? ' suggested from Mangools (new keyword)' : ' (standard report searches)'));
      } else {
        prog.info('The report keyword could not be found from the content, so keywords were not checked. Start the text with the "<Market name> Overview" heading.');
      }
      const res = await check(text, { prog, keywords: kws });
      ctView.show(res);
      $('#ctResults').scrollIntoView({ behavior: 'smooth', block: 'start' });
      await save($('#ctName').value.trim(), res, prog, ctView);
    } catch (e) {
      prog.error(e.message);
      KR.toast(e.message, 'err');
    } finally {
      KR.busy(btn, false);
    }
  }

  function updateStats() {
    const n = ($('#ctText').value.match(/[A-Za-z0-9][A-Za-z0-9'&.-]*/g) || []).length;
    $('#ctStats').textContent = n ? n.toLocaleString('en-US') + ' words' : '';
  }

  KR.contentCheck = { check, makeView, save, loadLog };

  KR.initContent = () => {
    const tab = $('#tab-content');
    if (!tab || $('#ctText')) return;
    tab.innerHTML = '<div class="card"><h2>Content check</h2>' +
      '<p class="lead">Paste the content and click <b>Check content</b>. The report and its keywords are found from the text itself: an approved report gets its keywords from the Research List, and a new keyword gets secondary keywords suggested from Mangools. The text is then checked for the keywords, US English spelling, company names (looked up in Wikipedia, Wikidata, the GLEIF company register and on the company\'s own website), sentences that appear twice, and spacing problems. No AI is used. Every problem is highlighted, and each check is logged with your email, the time and the findings.</p>' +
      '<label>Report or content name <span class="hint">(filled in from the content if left empty; shown in the log)</span><input id="ctName" type="text" placeholder="Genetic Engineering Market"></label>' +
      '<div class="paste-head"><span>Content</span><span class="paste-stats" id="ctStats"></span><button id="ctClear" class="btn tiny ghost" type="button">Clear</button></div>' +
      '<textarea id="ctText" rows="16" spellcheck="false" placeholder="Paste the content here."></textarea>' +
      '<div class="row"><button id="ctRun" class="btn primary" type="button">Check content</button><span class="hint">Runs in your browser. The dictionary loads on the first check.</span></div>' +
      '<div id="ctProgress" class="progress"></div></div>' +
      '<div id="ctResults"></div>' +
      '<div class="card"><h2>Content check log</h2><p class="lead">Every content check, including the ones run from the RD and DM tabs: who ran it, when, and what was found.</p>' +
      '<div class="row"><button id="ctLogRefresh" class="btn" type="button">Refresh</button></div><div id="ctLog"></div><div id="ctLogDetail"></div></div>';
    ctView = makeView($('#ctResults'), 'ct');
    $('#ctRun').addEventListener('click', run);
    $('#ctClear').addEventListener('click', () => { $('#ctText').value = ''; $('#ctName').value = ''; updateStats(); });
    $('#ctText').addEventListener('input', updateStats);
    $('#ctLogRefresh').addEventListener('click', loadLog);
    $('#ctLog').addEventListener('click', (e) => {
      const b = e.target.closest('[data-ctview]');
      if (b) viewLog(Number(b.getAttribute('data-ctview')), b);
    });
    let loaded = false;
    KR.hooks.tab.content = () => { if (!loaded) { loaded = true; loadLog(); } };
  };
})();
