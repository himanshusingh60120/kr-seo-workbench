'use strict';
/* Automatic keywords and the content check at every level. Loaded by main.js after js/content.js.
   1. The report and its keywords are found from the pasted content itself, so nobody has to type them:
      - the report name is read from the text ("<Market name> Overview", or "the global <market name> size ...");
      - if that report is in the Research List, its primary, must-use and secondary keywords are used;
      - if it is a new keyword, secondary keywords are suggested from Mangools (one lookup: the standard report
        searches with their monthly volumes; the ones people search become "must use"). If Mangools cannot be
        asked, the standard report searches (size, share, growth, trends, forecast) are suggested.
      This fills the RD tab's keyword boxes and the DM tab's keyword box, and the Content tab uses it too.
   2. The Content tab's check (keywords, US English spelling, company names, repeated sentences, spacing; no AI)
      also runs when "Verify content" is clicked in the RD tab and "Optimize" in the DM tab. Its errors are
      shown on that tab and logged to the "Content" sheet with the tab's name.
   Nothing here changes js/rd.js or js/dm.js: this script fills their boxes and listens to their buttons. */
(function () {
  const KR = window.KR;
  const { $ } = KR;
  const B = KR.blocks;
  const CORE = ['size', 'share', 'growth', 'trends', 'forecast'];
  const QUIET = { step() { return { set() {}, done() {}, fail() {} }; }, info() {}, error() {} };
  const found = new Map();
  const pending = new Map();

  // The pasted content of an RD or DM box as plain lines (one per paragraph, list item, heading or table row).
  function textOf(el) {
    if (!el) return '';
    return B.extractBlocks(el).map((b) => (b.kind === 'table' ? (b.rows || []).map((r) => r.join(' | ')).join('\n') : String(b.text || ''))).join('\n');
  }

  // ---------- which report is this? ----------
  // Returns { name: 'Oil and Gas Pump Market', primary: 'oil and gas pump market' } or null.
  function detect(text) {
    const t = String(text || '').replace(/\u00a0/g, ' ');
    const lines = t.split('\n').map((l) => l.replace(/^[#\-\s]+/, '').replace(/\s+/g, ' ').trim()).filter(Boolean);
    let name = '';
    for (const l of lines.slice(0, 8)) {
      const m = l.match(/^(.{3,80}?\b(?:Market|Industry))\s+Overview\s*$/i);
      if (m) { name = m[1]; break; }
    }
    if (!name) {
      const m = t.match(/\bglobal\s+([A-Za-z0-9&,'\/ -]{3,80}?\s+market)\s+size\b/i);
      if (m) name = m[1];
    }
    if (!name && lines[0] && lines[0].length <= 80 && /\b(market|industry)$/i.test(lines[0])) name = lines[0];
    if (!name) {
      // The "<something> market" phrase used most often before size, share, growth or overview.
      const counts = new Map();
      const re = /\b((?:[A-Za-z0-9&-]+\s+){1,5}?market)\s+(?:size|share|growth|overview)\b/gi;
      let m;
      while ((m = re.exec(t))) {
        const k = m[1].toLowerCase().replace(/\s+/g, ' ').replace(/^(?:the|global|of|in)\s+/, '').replace(/^(?:the|global)\s+/, '');
        counts.set(k, (counts.get(k) || 0) + 1);
      }
      let best = 0;
      counts.forEach((n, k) => { if (n > best) { best = n; name = k; } });
      if (best < 2) name = '';
    }
    name = String(name || '').replace(/\s+/g, ' ').replace(/^(?:the|global)\s+/i, '').trim();
    if (!name || name.split(' ').length > 9) return null;
    let primary = name.toLowerCase();
    if (!/\b(market|markets|industry)\b/.test(primary)) primary += ' market';
    return { name: KR.titleCase(primary), primary };
  }

  function nameKey(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\b(market|markets|industry)\b/g, ' ').replace(/\s+/g, ' ').trim();
  }
  function list(s) { return String(s || '').split(/\s*,\s*/).map((x) => x.trim()).filter(Boolean); }
  function standard(primary) {
    const topic = primary.replace(/\s+(market|markets|industry)$/, '');
    return CORE.map((x) => topic + ' market ' + x);
  }

  async function resolve(d, prog) {
    let rows = [];
    try { rows = await KR.loadResearch(); } catch (e) { rows = []; }
    const nk = nameKey(d.primary);
    const hit = rows.find((r) => nameKey(r.reportName) === nk || nameKey(r.primary) === nk);
    if (hit) {
      const must = list(hit.mustUse);
      const mustSet = new Set(must.map((m) => m.toLowerCase()));
      return {
        name: hit.reportName || d.name, primary: hit.primary || d.primary, must,
        secondary: list(hit.secondary).filter((s) => !mustSet.has(s.toLowerCase())),
        source: 'research', index: rows.indexOf(hit), detail: [], note: ''
      };
    }
    // A new keyword: secondary keywords from Mangools (the same lookup the Keywords tab uses for must-use keywords).
    const st = prog.step('"' + d.primary + '" is not in the Research List. Mangools: suggesting secondary keywords...');
    try {
      const call = KR.mgPaced || ((ep, action, payload) => KR.api(ep, action, payload));
      const r = await call('keywords', 'mustHave', { location_id: 0, items: [{ key: d.primary, primary: d.primary, existing: [] }] }, prog);
      const kws = (((r.items || [])[0] || {}).keywords || []).filter((k) => k && k.kw);
      if (!kws.length) throw new Error('no keywords came back');
      st.done('Mangools suggested ' + kws.length + ' secondary keywords for "' + d.primary + '"');
      return {
        name: d.name, primary: d.primary,
        must: kws.filter((k) => k.mustUse).map((k) => k.kw),
        secondary: kws.filter((k) => !k.mustUse).map((k) => k.kw),
        source: 'mangools', detail: kws.map((k) => ({ kw: k.kw, sv: k.sv })), note: r.note || ''
      };
    } catch (e) {
      st.fail('Mangools could not suggest keywords (' + e.message + '), so the standard report searches are used.');
      return { name: d.name, primary: d.primary, must: standard(d.primary), secondary: [], source: 'standard', detail: [], note: e.message };
    }
  }

  // The report and keywords for a text. The answer is remembered for this page load, so Mangools is asked once per keyword.
  KR.detectReport = detect;
  KR.autoKeywords = async (text, prog) => {
    const d = detect(text);
    if (!d) return null;
    if (found.has(d.primary)) return found.get(d.primary);
    if (!pending.has(d.primary)) {
      pending.set(d.primary, resolve(d, prog || QUIET).then((k) => {
        pending.delete(d.primary);
        if (k && k.source !== 'standard') found.set(d.primary, k);
        return k;
      }, (e) => { pending.delete(d.primary); throw e; }));
    }
    return pending.get(d.primary);
  };

  function sourceText(k) {
    if (k.source === 'research') return 'Found from the content: the approved report "' + k.name + '" in the Research List. Its primary, must-use and secondary keywords were filled in.';
    if (k.source === 'mangools') return 'Found from the content: "' + k.primary + '". It is a new keyword (not in the Research List), so the secondary keywords were suggested from Mangools search data. Change them if needed.';
    return 'Found from the content: "' + k.primary + '". It is a new keyword and Mangools could not be asked, so the standard report searches were filled in. Change them if needed.';
  }

  function note(id, after, text) {
    let p = document.getElementById(id);
    if (!p) {
      if (!after) return;
      p = document.createElement('p');
      p.id = id;
      p.className = 'note';
      after.insertAdjacentElement('afterend', p);
    }
    p.textContent = text;
    p.classList.toggle('hidden', !text);
  }

  // ---------- RD tab ----------
  function rdCanFill() {
    const p = $('#rdPrimary');
    const v = p.value.trim();
    return !v || p.dataset.auto === v;
  }

  function rdFill(k) {
    $('#rdName').value = k.name;
    $('#rdPrimary').value = k.primary;
    $('#rdPrimary').dataset.auto = k.primary;
    $('#rdMust').value = (k.must || []).join('\n');
    $('#rdSecondary').value = (k.secondary || []).join('\n');
    const sel = $('#rdReport');
    if (sel) {
      const v = k.source === 'research' && typeof k.index === 'number' ? String(k.index) : '';
      if (!v || sel.querySelector('option[value="' + v + '"]')) sel.value = v;
    }
    note('rdAutoNote', $('#rdPrimary').closest('.grid3'), sourceText(k));
  }

  async function rdAuto(prog) {
    const text = textOf($('#rdContent'));
    if (text.length < 200 || !rdCanFill()) return null;
    const k = await KR.autoKeywords(text, prog);
    if (!k) {
      note('rdAutoNote', $('#rdPrimary').closest('.grid3'), 'The report keyword could not be found from the content. Start the text with the "<Market name> Overview" heading, or type the keywords.');
      return null;
    }
    if (rdCanFill()) rdFill(k);
    return k;
  }

  // ---------- DM tab ----------
  function dmFill() {
    const box = $('#dmKeyword');
    const v = box.value.trim();
    if (v && box.dataset.auto !== v) return;
    const d = detect(textOf($('#dmContent')));
    if (!d) return;
    box.value = d.name;
    box.dataset.auto = d.name;
  }

  // ---------- the content check on the RD and DM tabs ----------
  function addBox(prefix, place) {
    const wrap = document.createElement('div');
    wrap.id = prefix + 'Wrap';
    wrap.innerHTML = '<div class="card hidden" id="' + prefix + 'Card"><h2>Content check on this text (no AI)</h2>' +
      '<p class="lead">The same check as the Content tab: keywords, US English spelling, company names, repeated sentences and spacing. The errors are listed and highlighted below, and the check is logged.</p>' +
      '<div id="' + prefix + 'Prog" class="progress"></div></div><div id="' + prefix + 'Out"></div>';
    place(wrap);
    return { prefix, running: false, card: wrap.querySelector('#' + prefix + 'Card'), view: KR.contentCheck.makeView(wrap.querySelector('#' + prefix + 'Out'), prefix) };
  }

  // x = the box; el = the pasted content; label = "RD" or "DM"; withKeywords = also check the report's keywords.
  async function runExtra(x, el, nameOf, label, withKeywords) {
    if (x.running) return;
    const text = textOf(el);
    if (text.length < 300) return;
    x.running = true;
    x.card.classList.remove('hidden');
    const prog = KR.progress('#' + x.prefix + 'Prog');
    try {
      let k = null;
      if (withKeywords) {
        try { k = await KR.autoKeywords(text, prog); } catch (e) { k = null; }
        if (k) prog.info('Keywords checked: primary "' + k.primary + '" and ' + k.must.length + ' must-use keyword' + (k.must.length === 1 ? '' : 's') +
          (k.source === 'research' ? ' from the Research List.' : k.source === 'mangools' ? ' suggested from Mangools (new keyword).' : ' (standard report searches; new keyword).'));
        else prog.info('The report keyword could not be found from the content, so keywords were not checked here.');
      }
      const res = await KR.contentCheck.check(text, { prog, keywords: k });
      x.view.show(res);
      const name = String(nameOf() || (k && k.name) || 'Untitled').trim();
      await KR.contentCheck.save(name + ' (' + label + ' tab)', res, prog, x.view);
    } catch (e) {
      prog.error(e.message);
    } finally {
      x.running = false;
    }
  }

  KR.initAutoCheck = () => {
    if (!KR.contentCheck || !B) return;
    const checker = !(KR.me && KR.me.checker === false);

    // RD tab (check team only, like the RD check itself).
    const rdRun = $('#rdRun');
    const rdContent = $('#rdContent');
    if (rdRun && rdContent && checker) {
      const rdBox = addBox('rdx', (wrap) => { const r = $('#rdResults'); r.parentNode.insertBefore(wrap, r); });
      // Keywords are found as soon as the RD is pasted.
      rdContent.addEventListener('paste', () => setTimeout(() => { rdAuto(null).catch(() => {}); }, 500));
      // If "Verify content" is clicked with the keyword boxes empty, the keywords are found first and the click
      // is then passed on to the RD check.
      let pass = false;
      document.addEventListener('click', async (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('#rdRun') : null;
        if (!btn || pass || btn.disabled) return;
        if ($('#rdPrimary').value.trim()) return;
        if (textOf(rdContent).length < 300) return;
        e.stopPropagation();
        e.preventDefault();
        KR.busy(btn, true, 'Finding keywords...');
        try { await rdAuto(KR.progress('#rdProgress')); } catch (err) { /* the check still runs without keywords */ }
        KR.busy(btn, false);
        pass = true;
        btn.click();
        pass = false;
      }, true);
      // The content check runs beside the RD check. The RD tab already checks the keywords, so they are left out here.
      rdRun.addEventListener('click', () => { runExtra(rdBox, rdContent, () => $('#rdName').value || $('#rdPrimary').value, 'RD', false); });
    }

    // DM tab (open to everyone signed in).
    const dmRun = $('#dmOptimize');
    const dmContent = $('#dmContent');
    if (dmRun && dmContent) {
      const dmBox = addBox('dmx', (wrap) => { $('#tab-dm').appendChild(wrap); });
      dmContent.addEventListener('paste', () => setTimeout(dmFill, 500));
      // Runs before the DM tab reads the keyword box, so an empty box is filled from the content.
      document.addEventListener('click', (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('#dmOptimize') : null;
        if (btn && !btn.disabled) dmFill();
      }, true);
      dmRun.addEventListener('click', () => { runExtra(dmBox, dmContent, () => $('#dmKeyword').value, 'DM', true); });
    }
  };
})();
