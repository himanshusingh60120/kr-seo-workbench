'use strict';
/* Content tab. Loaded by main.js. A box where anyone signed in pastes content, and a check that uses no AI:
   - Spelling, against a US English dictionary (Typo.js with the en_US Hunspell dictionary, loaded in the browser).
   - Repeated sentences (the same sentence pasted or written twice) and repeated words ("the the").
   - Spacing: double spaces, a space before punctuation, a missing space after punctuation, spaces inside brackets.
   Every problem is highlighted in the text. Each check is logged to the "Content" sheet tab with who ran it, when,
   and the findings; the log is listed at the bottom of the tab.
   To avoid false alarms, names are left alone: words in capitals (CAGR), words with a capital inside (iPhone),
   capitalised words in the middle of a sentence, and capitalised words in headings and lists are not spell-checked. */
(function () {
  const KR = window.KR;
  const { $, esc } = KR;

  // The spelling dictionary (free, open source). It is fetched once per page load, on the first check.
  const TYPO_BASE = 'https://cdn.jsdelivr.net/npm/typo-js@1.3.2/';
  const IGNORE_KEY = 'kr_ct_ignore';
  const MAX_LISTED = 150;
  const C = { dict: null, loading: null, last: null, text: '', savedSig: '', log: [] };

  const STYLE = {
    spelling: 'background:#FFE3E3;box-shadow:inset 0 -2px 0 #E5484D;border-radius:2px',
    repeat: 'background:#FFF1C2;box-shadow:inset 0 -2px 0 #D9A400;border-radius:2px',
    spacing: 'background:#FFB8B8;box-shadow:inset 0 -2px 0 #B42318;border-radius:2px'
  };
  const RANK = { spacing: 0, spelling: 1, repeat: 2 };

  // Correct industry words that an everyday dictionary may not have.
  const ALLOW = new Set(('aftermarket agritech agrochemical agrochemicals analytics automaker automakers biobanking biofuel biofuels biogas ' +
    'biologics biomanufacturing biomarker biomarkers biopharma biopharmaceutical biopharmaceuticals bioplastic bioplastics bioprocessing ' +
    'biosimilar biosimilars biotech blockchain chatbot chatbots cobot cobots cosmeceutical cosmeceuticals cyberattack cyberattacks ' +
    'cybersecurity datacenter datacenters decarbonization digitalization drivetrain ecommerce edtech elastomer elastomers electrification ' +
    'exoskeleton exoskeletons fintech foodservice genomics geospatial gbps ghz gwh healthcare hyperscale hyperscaler hyperscalers ' +
    'immunotherapy immunotherapies infotainment insurtech interoperability kbps khz kph kwh lidar lifecycle mbps mechatronics medtech mhz ' +
    'microgrid microgrids monetization mph mwh nanotechnology nearshoring neobank neobanks nonwoven nonwovens nutraceutical nutraceuticals ' +
    'offshoring oilfield omnichannel onboarding petrochemical petrochemicals pharmacovigilance photovoltaic photovoltaics policymakers ' +
    'polyolefin polyolefins powertrain ppm proptech proteomics recyclability regtech reshoring roadmap rpm scalability scalable smartphone ' +
    'smartphones startup startups subsegment subsegments telehealth teleconsultation telematics telemedicine theranostics thermoplastic ' +
    'thermoplastics traceability underserved upcycling upskilling wearables workflow workflows').split(' '));

  // First parts of hyphenated words that are not words on their own ("non-invasive", "co-founder").
  const PREFIX = new Set(('non pre post co re anti multi semi bio micro nano sub inter intra mid eco geo cyber tele agri agro hydro electro ' +
    'thermo photo neuro cardio immuno onco ultra hyper pseudo quasi macro mega meta mono poly tri omni pan para peri trans auto').split(' '));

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
        if (typeof window.Typo !== 'function') await loadScript(TYPO_BASE + 'typo.js');
        const parts = await Promise.all([
          fetchText(TYPO_BASE + 'dictionaries/en_US/en_US.aff'),
          fetchText(TYPO_BASE + 'dictionaries/en_US/en_US.dic')
        ]);
        if (typeof window.Typo !== 'function') throw new Error('The spelling checker did not start. Refresh the page and try again.');
        C.dict = new window.Typo('en_US', parts[0], parts[1]);
        return C.dict;
      })().catch((e) => { C.loading = null; throw e; });
    }
    return C.loading;
  }

  // Words this person chose to ignore (kept in this browser).
  function ignored() {
    try { return new Set(JSON.parse(KR.store.get(IGNORE_KEY, '[]') || '[]')); } catch (e) { return new Set(); }
  }
  function addIgnored(word) {
    const s = ignored();
    s.add(String(word || '').toLowerCase());
    KR.store.set(IGNORE_KEY, JSON.stringify(Array.from(s).slice(-3000)));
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

  // True when the word at this position starts a sentence (or the line).
  function atStart(line, idx) {
    const before = line.slice(0, idx);
    if (/^[\s\-\u2022\u00b7*\d.)(\[\]"']*$/.test(before)) return true;
    return /[.!?:]["')\]]*\s+["'(\[]*$/.test(before);
  }

  // A heading or a list line such as "Market Dynamics" or "Siemens Healthineers AG": short, no full stop, mostly capitalised.
  function titleLike(line) {
    const t = line.trim();
    if (!t || /[.!?]$/.test(t)) return false;
    const words = t.match(/[A-Za-z][A-Za-z'-]*/g) || [];
    if (!words.length || words.length > 12) return false;
    return words.filter((w) => /^[A-Z]/.test(w)).length / words.length >= 0.6;
  }

  // The words worth spell-checking in a line. Left out: 1 and 2 letter words, words next to a digit (5G, 20th),
  // words in capitals (CAGR, EVs) and words with a capital inside (iPhone, mRNA).
  function tokensOf(line, spans) {
    const out = [];
    const re = /[A-Za-z]+(?:['-][A-Za-z]+)*/g;
    let m;
    while ((m = re.exec(line))) {
      const w = m[0];
      const s = m.index;
      const e = s + w.length;
      if (w.length <= 2 || inSpans(spans, s, e)) continue;
      if (/\d/.test(line.charAt(s - 1)) || /\d/.test(line.charAt(e))) continue;
      if (/^[A-Z]+s?$/.test(w) || /[A-Z]/.test(w.slice(1))) continue;
      out.push({ w, s, e, cap: /^[A-Z]/.test(w), start: atStart(line, s) });
    }
    return out;
  }

  function known(d, w, ign) {
    const lw = w.toLowerCase();
    if (ALLOW.has(lw) || ign.has(lw)) return true;
    if (d.check(w) || (lw !== w && d.check(lw))) return true;
    if (/'s$/.test(lw) && w.length > 4) return known(d, w.slice(0, -2), ign);
    return false;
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

  // ---------- the check ----------
  function analyse(text, d) {
    const ign = ignored();
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n').map(clean);
    const spans = lines.map(urlSpans);
    const titles = lines.map(titleLike);
    let para = 0;
    const paraNo = lines.map((l) => (l.trim() ? ++para : para));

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
      if (t.cap) {
        if (titles[li] || !t.start || midCaps.has(t.w.toLowerCase())) return;
        sev = 'check';
      }
      if (known(d, t.w, ign)) return;
      if (t.w.indexOf('-') < 0) { flag(t.w, li, t.s, t.e, sev); return; }
      let pos = t.s;
      t.w.split('-').forEach((part) => {
        const s = pos;
        pos += part.length + 1;
        if (part.length <= 2 || PREFIX.has(part.toLowerCase()) || known(d, part, ign)) return;
        flag(part, li, s, s + part.length, sev);
      });
    }));
    const spelling = Array.from(bad.values()).map((b) => {
      const first = b.marks[0];
      b.quote = context(lines[first.line], first.s, first.e);
      b.problem = '"' + b.word + '" is not in the US English dictionary' + (b.marks.length > 1 ? ' (used ' + b.marks.length + ' times)' : '') +
        (b.severity === 'check' ? '. It starts a sentence, so it may be a name.' : '.');
      b.fix = '';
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

    const issues = spelling.concat(repeated, spacing);
    const marks = lines.map(() => []);
    issues.forEach((it, ci) => {
      it.marks.forEach((mk) => marks[mk.line].push({ s: mk.s, e: mk.e, type: it.type, ci, title: it.section + ': ' + it.problem }));
    });
    return {
      lines, marks, issues,
      words: (String(text || '').match(/[A-Za-z0-9][A-Za-z0-9'&.-]*/g) || []).length,
      counts: { spelling: spelling.length, repeated: repeated.length, spacing: spacing.length }
    };
  }

  function setFix(it) {
    if (it.type !== 'spelling') return;
    const sug = (it.suggestions || []).filter(Boolean);
    it.fix = sug.length ? 'Did you mean: ' + sug.join(', ') + '?' : 'Correct the spelling. If it is a correct term or a name, click "Ignore word".';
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
    return '<div class="issue" data-ci="' + ci + '" style="cursor:pointer" title="Click to see it in the text"><span class="sev ' + esc(it.severity) + '">' + esc(it.severity) + '</span>' +
      '<span class="sec">' + esc(it.section) + '</span>' +
      (it.type === 'spelling' ? '<button type="button" class="btn tiny ghost" style="float:right" data-ctign="' + esc(it.word) + '" title="Stop flagging this word in this browser">Ignore word</button>' : '') +
      '<div>' + esc(it.problem) + '</div>' +
      (it.quote ? '<div class="quote">' + esc(it.quote) + '</div>' : '') +
      (it.fix ? '<div class="fix">Fix: ' + esc(it.fix) + '</div>' : '') + '</div>';
  }

  function listHtml(res, type, emptyMsg) {
    const list = res.issues.map((it, ci) => ({ it, ci })).filter((x) => x.it.type === type);
    if (!list.length) return '<p class="ok-msg">' + esc(emptyMsg) + '</p>';
    const shown = list.slice(0, MAX_LISTED);
    return shown.map((x) => issueHtml(x.it, x.ci)).join('') +
      (list.length > shown.length ? '<p class="hint">' + (list.length - shown.length) + ' more are highlighted in the text but not listed here.</p>' : '');
  }

  function card(title, body) { return '<div class="card"><h2>' + esc(title) + '</h2>' + body + '</div>'; }
  function cell(n, label, bad) { return '<div class="cell"><div class="num' + (bad ? ' bad' : n === 0 ? ' good' : '') + '">' + n + '</div><div class="lbl">' + esc(label) + '</div></div>'; }

  function render() {
    const res = C.last;
    const box = $('#ctResults');
    if (!res) { box.innerHTML = ''; return; }
    const c = res.counts;
    const total = c.spelling + c.repeated + c.spacing;
    const text = res.lines.map((line, li) => (line.trim() ? '<p style="white-space:pre-wrap;margin:0 0 10px">' + lineHtml(line, res.marks[li]) + '</p>' : '')).join('');
    box.innerHTML =
      card('Result: ' + (total ? total + ' issue' + (total === 1 ? '' : 's') + ' found' : 'no issues found'),
        '<div class="summary">' + cell(res.words.toLocaleString('en-US'), 'Words') + cell(c.spelling, 'Spelling', c.spelling > 0) +
        cell(c.repeated, 'Repeated sentences or words', c.repeated > 0) + cell(c.spacing, 'Spacing', c.spacing > 0) + '</div>' +
        '<p class="hint">Checked with a US English dictionary and plain rules. No AI was used.</p>') +
      card('Content with the errors highlighted',
        '<p class="hint">' + swatch('spelling', 'Spelling') + ' ' + swatch('repeat', 'Repeated') + ' ' + swatch('spacing', 'Spacing') +
        ' &nbsp;Hover over a highlight to read the problem, or click an issue below to jump to it.</p>' +
        '<div id="ctHighlight" class="kr-preview" style="max-height:640px">' + text + '</div>') +
      card('Spelling (US English)', listHtml(res, 'spelling', 'No spelling errors found.') +
        '<p class="hint">Names are not spell-checked: words in capitals, capitalised words in the middle of a sentence, and headings or lists in title case. "Ignore word" is remembered in this browser only.</p>') +
      card('Repeated sentences and words', listHtml(res, 'repeat', 'No sentence or word is repeated.')) +
      card('Spacing', listHtml(res, 'spacing', 'No spacing problems found.'));
  }

  function jumpTo(ci) {
    const box = $('#ctHighlight');
    const el = box ? box.querySelector('[data-ci~="' + ci + '"]') : null;
    if (!el) return;
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 3;
    el.style.outline = '2px solid #232323';
    setTimeout(() => { el.style.outline = ''; }, 1500);
  }

  // ---------- the log ----------
  function logLines(list) {
    return list.slice(0, MAX_LISTED).map((x, i) => (i + 1) + '. [' + x.severity + '] ' + x.section + ': ' + x.problem + (x.fix ? ' -> ' + x.fix : '') + (x.quote ? ' | "' + x.quote + '"' : '')).join('\n') +
      (list.length > MAX_LISTED ? '\n(' + (list.length - MAX_LISTED) + ' more findings were not listed.)' : '');
  }

  function sigOf(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return s.length + ':' + (h >>> 0).toString(36);
  }

  async function save(res, prog) {
    const name = $('#ctName').value.trim();
    const sig = sigOf(name + '\u0001' + C.text);
    if (sig === C.savedSig) { prog.info('This exact text is already in the log, so a second entry was not added.'); return; }
    const sv = prog.step('Saving the check to the log...');
    try {
      const r = await KR.api('content', 'save', { name, words: res.words, counts: res.counts, findings: logLines(res.issues) });
      C.savedSig = sig;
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

  // ---------- run ----------
  async function run() {
    const btn = $('#ctRun');
    const prog = KR.progress('#ctProgress');
    const text = $('#ctText').value;
    if (text.trim().length < 20) { KR.toast('Paste the content first.', 'err'); return; }
    KR.busy(btn, true, 'Checking...');
    try {
      let s = prog.step(C.dict ? 'US English dictionary ready' : 'Loading the US English dictionary (first check only)...');
      const d = await loadDict();
      s.done('US English dictionary ready');
      s = prog.step('Checking spelling, repeated sentences and spacing...');
      await KR.sleep(30);
      const res = analyse(text, d);
      const c = res.counts;
      s.done('Checked ' + res.words.toLocaleString('en-US') + ' words: ' + c.spelling + ' spelling, ' + c.repeated + ' repeated, ' + c.spacing + ' spacing');
      const need = res.issues.filter((it) => it.type === 'spelling' && it.word.length <= 14).slice(0, 30);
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
      C.last = res;
      C.text = text;
      render();
      $('#ctResults').scrollIntoView({ behavior: 'smooth', block: 'start' });
      await save(res, prog);
    } catch (e) {
      prog.error(e.message);
      KR.toast(e.message, 'err');
    } finally {
      KR.busy(btn, false);
    }
  }

  // "Ignore word": the word is remembered in this browser and the results are redrawn (the log is not changed).
  function ignoreWord(word) {
    if (!C.last || !C.dict) return;
    addIgnored(word);
    const old = new Map(C.last.issues.filter((it) => it.type === 'spelling').map((it) => [it.word.toLowerCase(), it.suggestions]));
    const res = analyse(C.text, C.dict);
    res.issues.forEach((it) => {
      if (it.type === 'spelling') it.suggestions = old.get(it.word.toLowerCase()) || [];
      setFix(it);
    });
    C.last = res;
    render();
    KR.toast('"' + word + '" will no longer be flagged in this browser.', 'ok');
  }

  function updateStats() {
    const n = ($('#ctText').value.match(/[A-Za-z0-9][A-Za-z0-9'&.-]*/g) || []).length;
    $('#ctStats').textContent = n ? n.toLocaleString('en-US') + ' words' : '';
  }

  KR.initContent = () => {
    const tab = $('#tab-content');
    if (!tab || $('#ctText')) return;
    tab.innerHTML = '<div class="card"><h2>Content check</h2>' +
      '<p class="lead">Paste the content and click <b>Check content</b>. The text is checked for US English spelling, sentences that appear twice, and spacing problems. No AI is used. Every problem is highlighted in the text, and each check is logged with your email, the time and the findings.</p>' +
      '<label>Report or content name <span class="hint">(shown in the log)</span><input id="ctName" type="text" placeholder="Genetic Engineering Market"></label>' +
      '<div class="paste-head"><span>Content</span><span class="paste-stats" id="ctStats"></span><button id="ctClear" class="btn tiny ghost" type="button">Clear</button></div>' +
      '<textarea id="ctText" rows="16" spellcheck="false" placeholder="Paste the content here."></textarea>' +
      '<div class="row"><button id="ctRun" class="btn primary" type="button">Check content</button><span class="hint">Runs in your browser. The dictionary loads on the first check.</span></div>' +
      '<div id="ctProgress" class="progress"></div></div>' +
      '<div id="ctResults"></div>' +
      '<div class="card"><h2>Content check log</h2><p class="lead">Every content check: who ran it, when, and what was found.</p>' +
      '<div class="row"><button id="ctLogRefresh" class="btn" type="button">Refresh</button></div><div id="ctLog"></div><div id="ctLogDetail"></div></div>';
    $('#ctRun').addEventListener('click', run);
    $('#ctClear').addEventListener('click', () => { $('#ctText').value = ''; updateStats(); });
    $('#ctText').addEventListener('input', updateStats);
    $('#ctLogRefresh').addEventListener('click', loadLog);
    $('#ctResults').addEventListener('click', (e) => {
      const ig = e.target.closest('[data-ctign]');
      if (ig) { ignoreWord(ig.getAttribute('data-ctign')); return; }
      if (e.target.closest('a,button,#ctHighlight')) return;
      const iss = e.target.closest('.issue[data-ci]');
      if (iss) jumpTo(iss.getAttribute('data-ci'));
    });
    $('#ctLog').addEventListener('click', (e) => {
      const b = e.target.closest('[data-ctview]');
      if (b) viewLog(Number(b.getAttribute('data-ctview')), b);
    });
    let loaded = false;
    KR.hooks.tab.content = () => { if (!loaded) { loaded = true; loadLog(); } };
  };
})();
