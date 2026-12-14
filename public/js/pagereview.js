'use strict';
/* Publish Check and Live Check: the editor's review. Loaded by main.js after js/checks-ui.js, whose page-check
   runner (KR.runPageCheck) it replaces. js/live.js calls it exactly as before.
   What happens when a page address is checked:
   1. The saved check of that page is looked up. If there is one, it is shown from the log (no AI is run again):
      every error, its correction, and who accepted it or had not accepted it. "Check again" re-reads the page and
      runs everything afresh.
   2. Otherwise the page is read and checked: data consistency and contradictions, facts against official sources,
      FAQs, the image and its text, US English spelling and grammar, exactly repeated sentences, meta, the report
      keywords, internal and external links, and (live pages) the Report Snapshot and Table of Contents.
   3. The page text is shown with every error highlighted and its correction right beside it. "Accept" records who
      accepted the correction and offers it to copy into the CMS (the tool cannot edit the website itself).
   Decisions are kept per page address, so they carry from the Publish Check to the Live Check of the same report. */
(function () {
  const KR = window.KR;
  const { $, esc } = KR;

  const KINDS = [
    ['data', 'Data consistency and contradictions'], ['facts', 'Facts (official sources only)'], ['faq', 'FAQs'], ['image', 'Image and the text in the image'],
    ['language', 'Spelling, grammar (US English) and repeated sentences'], ['meta', 'Meta, SEO, keywords and page structure'], ['links', 'Links (internal and external)'],
    ['snapshot', 'Report Snapshot'], ['toc', 'Table of Contents']
  ];
  const RUN = ['data', 'faq', 'image', 'language', 'repeat', 'meta', 'links', 'snapshot', 'toc'];
  // The Report Snapshot and Table of Contents are read from the website's data service (lib/page.js), which has
  // them for preview pages too, so both are checked in the Publish Check as well (no tab is live-only now).
  const LIVE_ONLY = [];
  const IN_TEXT = ['data', 'facts', 'faq', 'language'];
  const SEV = { error: 0, warning: 1, check: 2 };
  // At most this many new facts are checked per run (about 1.4 US cents each when a paid web search is needed).
  const MAX_NEW_FACTS = 12;

  // A request that failed for a passing reason (OpenAI or Google busy, a server timeout, a network blip) is tried once
  // more after a short wait. A refusal (no access, a page that is not a report) is not retried.
  function transient(e) {
    const s = Number(e && e.status) || 0;
    return s === 429 || s === 500 || s === 502 || s === 503 || s === 504 || (!s && /network|failed to fetch|timeout|took too long/i.test(String(e && e.message)));
  }
  async function callWithRetry(fn) {
    try {
      return await fn();
    } catch (e) {
      if (!transient(e)) throw e;
      await KR.sleep(Math.min(20, Math.max(3, Number(e.retryAfter) || 4)) * 1000);
      return fn();
    }
  }
  const LABEL_RE = /^\[(Verified|Likely accurate|Needs verification|Incorrect|Outdated)\]\s*/;
  const ERR_STYLE = 'background:#FFE3E3;box-shadow:inset 0 -2px 0 #E5484D;border-radius:2px';
  const DONE_STYLE = 'background:#E6F6EC;box-shadow:inset 0 -2px 0 #2E9E5B;border-radius:2px';
  const FIX_STYLE = 'display:inline-block;margin:1px 4px;padding:1px 8px;background:#EAF8FF;border:1px solid #C3D4DE;border-radius:10px;font-size:12px;line-height:1.6;font-weight:400';
  const FIXED_STYLE = 'display:inline-block;margin:1px 4px;padding:1px 8px;background:#E6F6EC;border:1px solid #9AD3AF;border-radius:10px;font-size:12px;line-height:1.6;font-weight:400';
  const states = new Map();

  function reEsc(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  function plainKey(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 200); }
  // A finding is remembered by its quoted text, or by its section and problem when it quotes nothing.
  function keyOf(x) { return plainKey(x.quote || ((x.section ? x.section + ': ' : '') + x.problem)); }
  function short(s, n) { const t = String(s || ''); return t.length > n ? t.slice(0, n) + '...' : t; }

  // ---------- reading a saved check back ----------
  // The sheet stores each finding as one line: N. [severity] Section: problem -> fix | "quote"
  function parseSaved(text, kind) {
    const t = String(text || '').trim();
    if (!t || /^(OK|Not run|No claims)$/.test(t) || /^ERROR: /.test(t) || /^(Checked in Live Tracker|Skipped)/i.test(t)) return [];
    const raws = [];
    t.split('\n').forEach((l) => {
      const line = l.trim();
      if (!line) return;
      if (/^\d+\.\s*\[(error|warning|check)\]/i.test(line)) raws.push(line);
      else if (raws.length) raws[raws.length - 1] += ' ' + line;
    });
    return raws.map((line) => {
      const m = line.match(/^\d+\.\s*\[(error|warning|check)\]\s*(.*)$/i);
      let rest = m[2];
      let quote = '';
      const qi = rest.lastIndexOf(' | "');
      if (qi >= 0 && /"$/.test(rest)) { quote = rest.slice(qi + 4, -1); rest = rest.slice(0, qi); }
      let fix = '';
      const fi = rest.indexOf(' -> ');
      if (fi >= 0) { fix = rest.slice(fi + 4); rest = rest.slice(0, fi); }
      const sm = rest.match(/^([^:]{2,40}): (.*)$/);
      const x = { kind, severity: m[1].toLowerCase(), section: sm ? sm[1] : '', problem: sm ? sm[2] : rest, fix, quote };
      x.key = plainKey(quote || rest);
      return x;
    });
  }

  // ---------- the page text ----------
  function pageLines(page) {
    const out = [];
    String(page.descriptionText || '').split('\n').forEach((raw) => {
      const l = raw.trim();
      if (!l) return;
      if (l.indexOf('[IMAGE') === 0) { out.push({ type: 'img', text: '' }); return; }
      const h = l.match(/^(#{1,6}) (.*)$/);
      if (h) { out.push({ type: 'h', text: h[2] }); return; }
      if (/^- /.test(l)) { out.push({ type: 'li', text: l.slice(2) }); return; }
      out.push({ type: 'p', text: l });
    });
    const faqs = page.faqs || [];
    if (faqs.length) {
      out.push({ type: 'h', text: 'Frequently Asked Questions' });
      faqs.forEach((f) => { out.push({ type: 'h', text: f.q }); out.push({ type: 'p', text: f.a }); });
    }
    return out;
  }

  function quoteRe(q) {
    const words = String(q || '').replace(/\u2026|\.{3,}/g, ' ').replace(/[\s\u00a0]+/g, ' ').trim().replace(/^["'\u201c\u2018]+|["'\u201d\u2019]+$/g, '').split(' ').filter(Boolean);
    if (!words.length || words.join('').length < 3) return null;
    const pat = (/^[A-Za-z0-9]/.test(words[0]) ? '(?<![A-Za-z0-9])' : '') + words.map(reEsc).join('[\\s\\u00a0]+') +
      (/[A-Za-z0-9]$/.test(words[words.length - 1]) ? '(?![A-Za-z0-9])' : '');
    try { return new RegExp(pat, words.join(' ').length < 6 ? '' : 'i'); } catch (e) { return null; }
  }

  // Finds where each finding's quoted text is in the page text. A long quote that is not found whole is located
  // by its opening words.
  function locate(st) {
    st.marks = st.lines.map(() => []);
    st.issues.forEach((x, i) => {
      x.at = null;
      const tries = [x.quote];
      const q = String(x.quote || '').replace(/\s+/g, ' ').trim();
      if (q.length > 60) tries.push(q.slice(0, 50).replace(/\s+\S*$/, ''));
      for (const t of tries) {
        const re = quoteRe(t);
        if (!re) continue;
        for (let li = 0; li < st.lines.length && !x.at; li++) {
          const m = re.exec(st.lines[li].text);
          if (m && m[0]) x.at = { line: li, s: m.index, e: m.index + m[0].length };
        }
        if (x.at) break;
      }
      if (x.at) st.marks[x.at.line].push({ s: x.at.s, e: x.at.e, i });
    });
  }

  // ---------- who accepted what ----------
  function accepted(st, x) {
    const d = st.decisions.get(x.key);
    return d && d.decision === 'Accepted' ? d : null;
  }

  function statusText(st, x) {
    const d = st.decisions.get(x.key);
    if (d && d.decision === 'Accepted') return { ok: true, text: 'Accepted by ' + d.by + ' on ' + String(d.at || '').slice(0, 16) + '.' };
    if (d && d.decision === 'Not accepted') return { ok: false, text: d.by + ' had not accepted this correction (' + String(d.at || '').slice(0, 16) + ').' };
    if (st.prevKeys.has(x.key) && st.prevBy) return { ok: false, text: st.prevBy + ' had not accepted this correction (check of ' + String(st.prevAt || '').slice(0, 16) + ').' };
    return null;
  }

  function buttons(st, x, i, small) {
    if (accepted(st, x)) {
      return (x.fix ? '<button type="button" class="btn tiny" data-prcopy="' + i + '" title="Copy the correction to paste into the CMS">Copy' + (small ? '' : ' correction') + '</button> ' : '') +
        '<button type="button" class="btn tiny ghost" data-prundo="' + i + '">Undo</button>';
    }
    return '<button type="button" class="btn tiny primary" data-pracc="' + i + '" title="Records that you accept this correction and lets you copy it">Accept</button>';
  }

  // The correction shown right beside the highlighted error.
  function chip(st, x, i) {
    const ok = accepted(st, x);
    return '<span style="' + (ok ? FIXED_STYLE : FIX_STYLE) + '" title="' + esc(x.problem) + '">' +
      (ok ? '<b>Accepted</b> ' : '<span class="sev ' + esc(x.severity) + '">' + esc(x.severity) + '</span> ') +
      '&rarr; ' + esc(short(x.fix || x.problem, 240)) + ' ' + buttons(st, x, i, true) + '</span>';
  }

  function lineHtml(st, li) {
    const L = st.lines[li];
    if (L.type === 'img') return '<p class="hint" style="margin:0 0 10px">[image]</p>';
    const groups = new Map();
    st.marks[li].forEach((m) => {
      const k = m.s + ':' + m.e;
      if (!groups.has(k)) groups.set(k, { s: m.s, e: m.e, list: [] });
      groups.get(k).list.push(m.i);
    });
    const ms = Array.from(groups.values()).sort((a, b) => a.s - b.s || b.e - a.e);
    let out = '';
    let pos = 0;
    const late = [];
    ms.forEach((m) => {
      // An error inside another one is not highlighted twice; its correction is still shown after the line.
      if (m.s < pos) { m.list.forEach((i) => late.push(i)); return; }
      const allDone = m.list.every((i) => accepted(st, st.issues[i]));
      out += esc(L.text.slice(pos, m.s)) + '<span data-pri="' + m.list.join(' ') + '" style="' + (allDone ? DONE_STYLE : ERR_STYLE) + '">' + esc(L.text.slice(m.s, m.e)) + '</span>' +
        m.list.map((i) => chip(st, st.issues[i], i)).join('');
      pos = m.e;
    });
    out += esc(L.text.slice(pos)) + late.map((i) => chip(st, st.issues[i], i)).join('');
    const style = 'white-space:pre-wrap;margin:0 0 10px' + (L.type === 'h' ? ';font-weight:600' : '');
    return '<p style="' + style + '">' + (L.type === 'li' ? '&bull; ' : '') + out + '</p>';
  }

  function issueHtml(st, x, i) {
    const s = statusText(st, x);
    const gone = st.saved && x.quote && !x.at && IN_TEXT.indexOf(x.kind) >= 0;
    return '<div class="issue" data-prjump="' + i + '"' + (x.at ? ' style="cursor:pointer" title="Click to see it in the page text"' : '') + '>' +
      '<span class="sev ' + esc(x.severity) + '">' + esc(x.severity) + '</span>' + (x.section ? '<span class="sec">' + esc(x.section) + '</span>' : '') +
      '<span style="float:right">' + buttons(st, x, i, false) + '</span>' +
      '<div>' + esc(x.problem) + '</div>' +
      (x.quote ? '<div class="quote">' + esc(x.quote) + '</div>' : '') +
      (x.fix ? '<div class="fix">Correction: ' + esc(x.fix) + '</div>' : '') +
      (s ? '<div class="small" style="margin-top:6px;padding:4px 8px;background:' + (s.ok ? '#E6F6EC' : '#FFF4E0') + ';color:#36476F">' + esc(s.text) + '</div>' : '') +
      (gone ? '<div class="small muted" style="margin-top:4px">This text is no longer in the page text, so it may already have been corrected. Click "Check again" to confirm.</div>' : '') +
      '</div>';
  }

  function render(st) {
    const box = $(st.root);
    if (!box) return;
    const old = document.getElementById(st.id + 'Text');
    const scroll = old ? old.scrollTop : 0;
    locate(st);
    const live = st.mode === 'live';
    const open = st.issues.filter((x) => !accepted(st, x));
    const c = { error: 0, warning: 0, check: 0 };
    open.forEach((x) => { if (c[x.severity] !== undefined) c[x.severity]++; });
    const done = st.issues.length - open.length;
    const failed = Object.keys(st.errors || {});
    const status = c.error ? ['fix', 'Fix required'] : failed.length ? ['review', 'Incomplete'] : c.warning ? ['review', 'Review'] : ['pass', 'Pass'];
    const page = st.page;
    let html = '<div class="card"><h2>' + esc(page.h1 || 'Page check') + ' <span class="status-pill ' + status[0] + '">' + status[1] + '</span></h2>' +
      '<p class="small muted"><a href="' + esc(page.finalUrl) + '" target="_blank" rel="noopener">' + esc(page.finalUrl) + '</a> &middot; ' + (live ? 'Live check' : 'Publish check') +
      ' &middot; checked by ' + esc(st.checkedBy || 'unknown') + ' on ' + esc(String(st.checkedAt || '').slice(0, 16)) + '</p>' +
      (st.saved
        ? '<p class="note">This page was already checked, so the saved check is shown and nothing was run again. Corrections that were not accepted are marked with the name of the person who checked. After the page is updated, click <b>Check again</b> to read it afresh.</p>'
        : '') +
      (failed.length ? '<p class="err">' + failed.length + ' check' + (failed.length > 1 ? 's' : '') + ' did not run (' + failed.map((k) => (KINDS.find((p) => p[0] === k) || [k, k])[1]).join(', ') + '), so this is not a complete check and the status is not "Pass". Click <b>Check again</b>; checks that already ran are cheap to repeat.</p>' : '') +
      '<div class="row"><button type="button" class="btn' + (st.saved ? ' primary' : '') + '" data-pragain="1">Check again</button>' +
      '<span class="hint">Accepting a correction records your name and lets you copy the corrected text. The tool cannot change the website itself.</span></div>' +
      '<div class="summary">' +
      '<div class="cell"><div class="num ' + (c.error ? 'bad' : 'good') + '">' + c.error + '</div><div class="lbl">Errors open</div></div>' +
      '<div class="cell"><div class="num">' + c.warning + '</div><div class="lbl">Warnings open</div></div>' +
      '<div class="cell"><div class="num">' + c.check + '</div><div class="lbl">To be checked</div></div>' +
      '<div class="cell"><div class="num good">' + done + '</div><div class="lbl">Corrections accepted</div></div>' +
      '</div></div>';

    html += '<div class="card"><h2>Page text with errors and corrections</h2>' +
      '<p class="hint"><span style="' + ERR_STYLE + ';padding:0 6px">Error</span> with its correction beside it &middot; <span style="' + DONE_STYLE + ';padding:0 6px">Accepted</span>. ' +
      'Findings that are not about the body text (meta, image, links that are not in the text, Snapshot, TOC) are in the lists below.</p>' +
      '<div id="' + st.id + 'Text" class="kr-preview" style="max-height:720px">' + st.lines.map((l, li) => lineHtml(st, li)).join('') + '</div></div>';

    html += '<div class="card"><h2>All findings</h2>';
    KINDS.forEach((pair) => {
      const kind = pair[0];
      if (!live && LIVE_ONLY.indexOf(kind) >= 0) return;
      const list = st.issues.map((x, i) => ({ x, i })).filter((o) => o.x.kind === kind).sort((a, b) => (SEV[a.x.severity] === undefined ? 9 : SEV[a.x.severity]) - (SEV[b.x.severity] === undefined ? 9 : SEV[b.x.severity]));
      const openN = list.filter((o) => !accepted(st, o.x)).length;
      const err = st.errors[kind];
      const badge = err ? '<span class="tag bad">could not run</span>' : list.length
        ? '<span class="tag' + (list.some((o) => o.x.severity === 'error' && !accepted(st, o.x)) ? ' bad' : '') + '">' + openN + ' open' + (list.length - openN ? ' &middot; ' + (list.length - openN) + ' accepted' : '') + '</span>'
        : '<span class="tag ok">OK</span>';
      html += '<details class="cat"' + (openN || err ? ' open' : '') + '><summary><span class="grow">' + esc(pair[1]) + '</span>' + badge + '</summary><div class="cat-body">' +
        (err ? '<p class="err">' + esc(err) + '</p>' : '') +
        (list.length ? list.map((o) => issueHtml(st, o.x, o.i)).join('') : (err ? '' : '<p class="ok-msg">Nothing needs to be changed.</p>')) +
        (kind === 'facts' && st.verified.length ? '<h3>Facts confirmed by an official source</h3>' + st.verified.map((v) => '<p class="small">' + esc(v.claim) + ' &middot; <a href="' + esc(v.url) + '" target="_blank" rel="noopener">' + esc(v.title || v.url) + '</a> <span class="tag ok">' + esc(v.label) + '</span></p>').join('') : '') +
        (kind === 'image' && st.images.length ? st.images.map((im) => '<h3>Text read from the image</h3><div class="quote">' + esc(im.text) + '</div>').join('') : '') +
        '</div></details>';
    });
    html += '</div>';
    box.innerHTML = html;
    const now = document.getElementById(st.id + 'Text');
    if (now) now.scrollTop = scroll;
  }

  // ---------- facts against official sources ----------
  // linkUrl = the outside link in the sentence: the server reads it first when it is an official source, which is
  // far cheaper than an OpenAI web search.
  function slim(c) { return { id: c.id, key: c.key, sentence: c.sentence, claim: c.claim, anchor: c.anchor, date: c.date, linkUrl: c.linkUrl || '' }; }

  function labelOf(r) {
    if (r.label) return r.label;
    const m = String(r.note || '').match(LABEL_RE);
    if (m) return m[1];
    return r.verdict === 'Supported' ? 'Verified' : r.verdict === 'Contradicted' ? 'Incorrect' : 'Needs verification';
  }

  async function factRun(page, web, step) {
    const hrefs = (page.links || []).filter((l) => l && l.text && l.href).map((l) => ({ text: l.text, href: l.href }));
    const c = await KR.api('rd', 'claims', { content: page.descriptionText, links: hrefs, max: 12 });
    const claims = c.claims || [];
    const got = {};
    // Only verdicts that were made against official sources are reused. A "Needs verification" is checked again
    // when the sentence now carries a link (the writer may have added the official source).
    claims.forEach((cl) => {
      const k = cl.cached;
      if (!k) return;
      // A fact the free check (RD stage) confirmed from an official source is reused too (the server marks the
      // source official, lib/sources.js), so it is not paid for again at Publish and Live.
      if (k.engine !== 'official' && k.official === true && k.verdict === 'Supported' && k.sourceUrl) {
        got[cl.id] = Object.assign({ fromCache: true }, k, { label: 'Likely accurate', note: '[Likely accurate] Confirmed earlier by the free check from an official source. ' + String(k.note || '') });
        return;
      }
      if (k.engine !== 'official') return;
      if (cl.linkUrl && labelOf(k) === 'Needs verification') return;
      got[cl.id] = Object.assign({ fromCache: true }, k);
    });
    // At most MAX_NEW_FACTS facts are checked per run, so one click never costs more than about USD 0.17 in searches.
    const pending = claims.filter((cl) => !got[cl.id]);
    const todo = pending.slice(0, MAX_NEW_FACTS);
    if (web) pending.slice(MAX_NEW_FACTS).forEach((cl) => { got[cl.id] = { label: 'Not checked', note: 'Not checked in this run: at most ' + MAX_NEW_FACTS + ' new facts are checked per run to keep the cost down. Click "Check again" to check the rest (facts already checked are reused).' }; });
    const reused = claims.length - pending.length;
    if (web && todo.length) {
      let n = 0;
      // One fact per request, so each fact has the whole 60-second limit of the server to itself.
      await KR.runLimited(todo.map((cl) => async () => {
        try {
          const r = await callWithRetry(() => KR.api('pagecheck', 'verify', { claims: [slim(cl)], reportName: page.h1 }));
          (r.results || []).forEach((x) => { got[x.id] = x; });
        } catch (e) {
          got[cl.id] = { label: 'Not checked', note: 'The check could not run (' + e.message + '). Click "Check again" to check it.' };
        }
        n++;
        if (step) step.set('Verifying facts against official sources... ' + n + '/' + todo.length + (reused ? ' (' + reused + ' reused)' : ''));
      }), 3);
    }
    const issues = [];
    const verified = [];
    claims.forEach((cl) => {
      const r = got[cl.id];
      if (!r) return;
      const label = labelOf(r);
      const note = String(r.note || '').replace(LABEL_RE, '').trim();
      const src = r.sourceUrl ? ' Source: ' + r.sourceUrl : '';
      if (label === 'Incorrect') {
        issues.push({ severity: 'error', section: 'Fact: incorrect', quote: cl.sentence, problem: 'An official source states this differently. ' + (note || cl.claim), fix: (r.correction || 'Correct the statement to match the official source.') + src });
      } else if (label === 'Outdated') {
        issues.push({ severity: 'warning', section: 'Fact: outdated', quote: cl.sentence, problem: 'This was true but has since changed. ' + (note || cl.claim), fix: (r.correction || 'Update the statement to the current fact.') + src });
      } else if (label === 'Not checked' || (label === 'Needs verification' && /The check failed|ran out of time|budget/i.test(note))) {
        issues.push({ severity: 'check', section: 'Fact: not checked', quote: cl.sentence, problem: 'This fact was not checked: ' + (note || 'the check could not run') , fix: /budget/i.test(note) ? 'Raise OPENAI_MONTHLY_BUDGET in Vercel, or check it by hand on the organization\'s own website.' : 'Click "Check again" to check it, or confirm it on the organization\'s own website.' });
      } else if (label === 'Needs verification') {
        issues.push({ severity: 'check', section: 'Fact: needs verification', quote: cl.sentence, problem: 'No official source confirms: ' + cl.claim + (note ? ' (' + note + ')' : ''), fix: 'Confirm it on the organization\'s own website and link that page, or remove the claim.' });
      } else {
        if (r.sourceUrl) verified.push({ claim: cl.claim, url: r.sourceUrl, title: r.sourceTitle || '', label });
        // The suggested link is the official page found. The server opened it (no AI): a page that does not state
        // the sentence's names, numbers or dates is not suggested, because it would not support the sentence.
        const proof = r.proof ? r.proof.status : (/does not mention/.test(note) ? 'missing' : /states/.test(note) ? 'states' : '');
        if (!cl.hasLink && r.sourceUrl && proof === 'missing') {
          issues.push({ severity: 'check', section: 'Source link', quote: cl.sentence, problem: 'This fact has no source link. An official source confirms it, but the page found (' + r.sourceUrl + ') does not state it: ' + note, fix: 'Find the official page that states this fact (press release, report or regulation) and link "' + (cl.anchor || 'the organization name') + '" to it.' });
        } else if (!cl.hasLink && r.sourceUrl) {
          issues.push({ severity: 'check', section: 'Source link', quote: cl.sentence, problem: 'This fact is confirmed by an official source, but the sentence has no source link.' + (proof === 'states' ? ' The page was opened and states this fact.' : proof === 'unread' || /could not be opened/.test(note) ? ' The page could not be opened automatically, so open it to confirm before linking.' : ''), fix: 'Link "' + (cl.anchor || 'the organization name') + '" to ' + r.sourceUrl });
        }
      }
    });
    return { status: issues.length ? 'Issues' : 'OK', issues, verified, reused, claims: claims.length };
  }

  // ---------- US English dictionary and company names (no AI) ----------
  // The Content tab's check (js/content.js: the en_US dictionary, British spellings, Wiktionary and Wikipedia for
  // unknown words, and Wikipedia, Wikidata, the GLEIF register and company websites for company names) on the page's
  // description and FAQs. It runs in the browser and is free. Only spelling and company-name findings are taken:
  // repeated sentences and spacing are already checked on the server.
  async function dictionaryRun(page) {
    if (!KR.contentCheck || typeof KR.contentCheck.check !== 'function') return { status: 'OK', issues: [] };
    const desc = String(page.descriptionText || '').split('\n').filter((l) => l.trim().indexOf('[IMAGE') !== 0)
      .map((l) => l.replace(/^#{1,6} /, '').replace(/^- /, '')).join('\n');
    const text = [desc].concat((page.faqs || []).map((f) => f.q + '\n' + f.a)).join('\n');
    const res = await KR.contentCheck.check(text, { keywords: null });
    const issues = [];
    (res.issues || []).forEach((it) => {
      if (it.type === 'spelling') issues.push({ severity: it.severity, section: it.us ? 'Spelling (US English)' : 'Spelling', quote: it.word, problem: it.problem, fix: it.fix || '' });
      else if (it.type === 'name') issues.push({ severity: it.severity, section: 'Company name', quote: it.quote, problem: it.problem, fix: it.fix || '' });
    });
    return { status: issues.length ? 'Issues' : 'OK', issues };
  }

  // ---------- the report's keywords on the page ----------
  function urlKey(u) {
    return String(u || '').toLowerCase().replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, '').replace(/\/(preview\/)?(report|snapshot|toc)\//, '/').replace(/\/+$/, '');
  }
  function nameKey(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\b(market|markets|industry)\b/g, ' ').replace(/\s+/g, ' ').trim();
  }
  function kwRe(kw) {
    const words = String(kw || '').toLowerCase().replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
    if (!words.length) return null;
    const pat = words.map((w, i) => {
      if (w === 'and' || w === '&') return '(?:and|&)';
      if (i === words.length - 1) {
        const base = /s$/.test(w) && w.length > 3 ? w.slice(0, -1) : w;
        return reEsc(base) + '(?:s|es)?';
      }
      return reEsc(w);
    }).join('[\\s\\u00a0-]+');
    return new RegExp('(?<![A-Za-z0-9])' + pat + '(?![A-Za-z0-9])', 'i');
  }

  async function keywordIssues(page, url, prog) {
    const st = prog.step('Checking the report keywords from the Research List...');
    let rows = [];
    try { rows = await KR.loadResearch(); } catch (e) { st.fail('Report keywords not checked: the Research List could not be read (' + e.message + ').'); return []; }
    const keys = [urlKey(page.finalUrl), urlKey(url)].filter(Boolean);
    const nk = nameKey(page.h1);
    const hit = rows.find((r) => [r.liveUrl, r.existingUrl].some((u) => u && keys.indexOf(urlKey(u)) >= 0)) ||
      (nk ? rows.find((r) => nameKey(r.reportName) === nk || nameKey(r.primary) === nk) : null);
    if (!hit) { st.done('Report keywords: this page is not in the Research List, so there are no keywords to check.'); return []; }
    const text = [page.h1, page.meta && page.meta.title, page.descriptionText].concat((page.faqs || []).map((f) => f.q + ' ' + f.a)).join('\n');
    const must = String(hit.mustUse || '').split(/\s*,\s*/).map((s) => s.trim()).filter(Boolean);
    const missing = (kw) => { const re = kwRe(kw); return !!re && !re.test(text); };
    const issues = [];
    if (hit.primary && missing(hit.primary)) issues.push({ severity: 'error', section: 'Keywords', quote: '', problem: 'The primary keyword "' + hit.primary + '" is not on the page.', fix: 'Use it in the H1, the Overview heading and the first paragraph.' });
    must.forEach((kw) => {
      if (missing(kw)) issues.push({ severity: 'error', section: 'Keywords', quote: '', problem: 'Must-use keyword "' + kw + '" is not on the page.', fix: 'Add "' + kw + '" naturally to the description.' });
    });
    st.done('Report keywords ("' + hit.reportName + '"): ' + (issues.length ? issues.length + ' missing' : 'primary and ' + must.length + ' must-use keyword(s) all on the page'));
    return issues;
  }

  // ---------- the runner ----------
  let seq = 0;

  KR.runPageCheck = async (opts) => {
    if (KR.me && KR.me.checker === false) throw new Error('Checks are run by the check team only. Open "Check results" to read their findings.');
    const prog = KR.progress(opts.progEl);
    const out = $(opts.resultsEl);
    out.innerHTML = '';
    out.setAttribute('data-prroot', opts.resultsEl);
    const live = opts.mode === 'live';

    let prev = { found: false, decisions: [] };
    let s = prog.step('Looking for an earlier check of this page...');
    try {
      prev = await KR.api('pagecheck', 'last', { url: opts.url, mode: opts.mode });
      s.done(prev.found ? 'Earlier ' + (live ? 'live' : 'publish') + ' check found: ' + prev.at + ' by ' + prev.by : 'No earlier ' + (live ? 'live' : 'publish') + ' check of this page');
    } catch (e) {
      prev = { found: false, decisions: [] };
      s.fail('Earlier checks could not be read (' + e.message + '), so the page is checked afresh.');
    }

    s = prog.step(live ? 'Fetching the page, Report Snapshot and Table of Contents...' : 'Fetching the preview page...');
    let page;
    try {
      page = await KR.api('pagecheck', 'extract', { url: opts.url });
    } catch (e) {
      s.fail('Could not read the page: ' + e.message);
      throw e;
    }
    s.done('Fetched "' + (page.h1 || page.meta.title || page.finalUrl) + '": ' + page.faqs.length + ' FAQs, ' + page.images.length + ' images, ' + page.links.length + ' links' +
      (page.snapshot.text ? '' : ' · Snapshot not read') + (page.toc.text ? '' : ' · TOC not read'));
    if (!page.descriptionFound || String(page.descriptionText || '').length < 800) {
      const msg = 'The report description was not found on this page, so nothing was checked and no credits were used. Check that the address is a report page (it has an "<Market> Overview" section); a preview page that needs a login needs KR_COOKIE in Vercel.';
      prog.error(msg);
      throw new Error(msg);
    }

    const st = {
      id: 'pr' + (++seq), root: opts.resultsEl, opts: Object.assign({}, opts), mode: opts.mode, url: page.finalUrl || opts.url, page,
      lines: pageLines(page), marks: [], issues: [], errors: {}, verified: [], images: [],
      decisions: new Map((prev.decisions || []).map((d) => [d.key, d])),
      prevKeys: new Set(), prevBy: '', prevAt: '', saved: false, checkedBy: '', checkedAt: ''
    };
    states.set(opts.resultsEl, st);

    let prevIssues = [];
    if (prev.found) {
      KINDS.forEach((pair) => { prevIssues = prevIssues.concat(parseSaved((prev.sections || {})[pair[0]], pair[0])); });
      prevIssues.forEach((x) => st.prevKeys.add(x.key));
      st.prevBy = prev.by;
      st.prevAt = prev.at;
    }

    // Already checked: show the log. Nothing is run again until "Check again" is clicked.
    if (prev.found && !opts.force) {
      st.issues = prevIssues;
      // A saved part that did not run ("ERROR: ..." in the sheet) keeps the saved check "Incomplete".
      KINDS.forEach((pair) => { const t = String((prev.sections || {})[pair[0]] || ''); if (/^ERROR: /.test(t)) st.errors[pair[0]] = t.slice(7); });
      st.saved = true;
      st.checkedBy = prev.by;
      st.checkedAt = prev.at;
      render(st);
      prog.info('This page was checked on ' + prev.at + ' by ' + prev.by + '. The saved check is shown. Click "Check again" to re-run the checks after the page is updated.');
      return { page, results: {} };
    }

    const results = {};
    const kinds = RUN.filter((k) => live || LIVE_ONLY.indexOf(k) < 0).concat(['facts', 'dictionary']);
    const labelOfKind = (k) => (k === 'repeat' ? 'Repeated sentences' : k === 'dictionary' ? 'US English dictionary and company names (no AI)' : (KINDS.find((p) => p[0] === k) || [k, k])[1]);
    await KR.runLimited(kinds.map((kind) => async () => {
      const stp = prog.step('Checking ' + labelOfKind(kind) + '...');
      try {
        if (kind === 'facts') results.facts = await factRun(page, opts.web !== false, stp);
        else if (kind === 'dictionary') results.dictionary = await dictionaryRun(page);
        else results[kind] = await callWithRetry(() => KR.api('pagecheck', 'check', { kind, page }));
        stp.done(labelOfKind(kind) + ': ' + (results[kind].issues || []).length + ' to change' + (kind === 'facts' && results.facts.reused ? ' · ' + results.facts.reused + ' fact(s) reused' : ''));
      } catch (e) {
        results[kind] = { status: 'Error', issues: [], error: e.message };
        stp.fail(labelOfKind(kind) + ': ' + e.message);
      }
    }), 4);

    // The dictionary check is saved and shown with spelling and grammar. A word the server's rules already
    // flagged (a British spelling) is listed once.
    const dict = results.dictionary || { issues: [] };
    delete results.dictionary;
    if (dict.error) dict.issues = [{ severity: 'check', section: 'US English dictionary', quote: '', problem: 'The US English dictionary and company-name check did not run (' + dict.error + '). The AI spelling and grammar check above did run.', fix: 'Click "Check again" to run it, or paste the text in the Content tab.' }];
    if (!results.language) results.language = { status: 'OK', issues: [] };
    const quoted = new Set((results.language.issues || []).map((x) => String(x.quote || '').toLowerCase()));
    results.language.issues = (results.language.issues || []).concat((dict.issues || []).filter((x) => !quoted.has(String(x.quote || '').toLowerCase())));
    // Repeated sentences are saved and shown with spelling and grammar.
    const rep = results.repeat || { issues: [] };
    if (!results.language) results.language = { status: 'OK', issues: [] };
    results.language.issues = (results.language.issues || []).concat(rep.issues || []);
    if (results.language.issues.length && results.language.status !== 'Error') results.language.status = 'Issues';
    delete results.repeat;

    const kw = await keywordIssues(page, opts.url, prog);
    if (!results.meta) results.meta = { status: 'OK', issues: [] };
    results.meta.issues = (results.meta.issues || []).concat(kw);
    if (!live) LIVE_ONLY.forEach((k) => { results[k] = { status: 'Skipped', issues: [], note: 'Checked in Live Tracker once the report is live' }; });

    KINDS.forEach((pair) => {
      const r = results[pair[0]];
      if (!r) return;
      if (r.error) st.errors[pair[0]] = r.error;
      (r.issues || []).forEach((x) => {
        const y = { kind: pair[0], severity: x.severity, section: x.section || '', quote: x.quote || '', problem: x.problem || '', fix: x.fix || '' };
        y.key = keyOf(y);
        st.issues.push(y);
      });
    });
    st.verified = (results.facts && results.facts.verified) || [];
    st.images = (results.image && results.image.images) || [];
    st.checkedBy = (KR.me && KR.me.email) || KR.userName();
    st.checkedAt = new Date().toISOString().slice(0, 16).replace('T', ' ');
    render(st);

    const sv = prog.step('Saving to the Google Sheet...');
    try {
      const r = await callWithRetry(() => KR.api('pagecheck', 'save', { mode: opts.mode, url: page.finalUrl || opts.url, requestedUrl: opts.url, reportName: page.h1, user: KR.userName(), results }));
      if (r.at) st.checkedAt = r.at;
      if (r.by) st.checkedBy = r.by;
      sv.done('Saved to the "' + r.sheet + '" sheet · ' + r.status + ' · the next check of this page shows this log');
      render(st);
    } catch (e) {
      sv.fail('Not saved to the sheet: ' + e.message);
    }
    return { page, results };
  };

  // ---------- clicks ----------
  function stateOf(el) {
    const root = el.closest('[data-prroot]');
    return root ? states.get(root.getAttribute('data-prroot')) : null;
  }

  async function decide(st, i, decision, btn) {
    const x = st.issues[i];
    if (!x) return;
    KR.busy(btn, true, 'Saving...');
    try {
      const r = await KR.api('pagecheck', 'decide', { url: st.url, key: x.key, decision, section: x.section, severity: x.severity, problem: x.problem, fix: x.fix, quote: x.quote });
      st.decisions.set(r.key || x.key, r);
      render(st);
      if (decision === 'Accepted') {
        if (x.fix) KR.copy(x.fix);
        KR.toast(x.fix ? 'Accepted and copied: paste the correction into the CMS.' : 'Accepted.', 'ok');
      } else {
        KR.toast('The acceptance was taken back.', 'ok');
      }
    } catch (e) {
      KR.busy(btn, false);
      KR.toast(e.message, 'err');
    }
  }

  document.addEventListener('click', (e) => {
    const t = e.target;
    if (!t || !t.closest) return;
    const b = t.closest('[data-pracc],[data-prundo],[data-prcopy],[data-pragain]');
    if (b) {
      const st = stateOf(b);
      if (!st) return;
      e.preventDefault();
      e.stopPropagation();
      if (b.hasAttribute('data-pracc')) decide(st, Number(b.getAttribute('data-pracc')), 'Accepted', b);
      else if (b.hasAttribute('data-prundo')) decide(st, Number(b.getAttribute('data-prundo')), 'Not accepted', b);
      else if (b.hasAttribute('data-prcopy')) { const x = st.issues[Number(b.getAttribute('data-prcopy'))]; if (x) KR.copy(x.fix, b); }
      else if (b.hasAttribute('data-pragain')) {
        KR.busy(b, true, 'Checking...');
        KR.runPageCheck(Object.assign({}, st.opts, { force: true })).catch((err) => { KR.toast(err.message, 'err'); KR.busy(b, false); });
      }
      return;
    }
    const j = t.closest('[data-prjump]');
    if (j && !t.closest('a,button')) {
      const st = stateOf(j);
      const box = st ? document.getElementById(st.id + 'Text') : null;
      const el = box ? box.querySelector('[data-pri~="' + j.getAttribute('data-prjump') + '"]') : null;
      if (!el) return;
      box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 3;
      el.style.outline = '2px solid #232323';
      setTimeout(() => { el.style.outline = ''; }, 1500);
    }
  });
})();
