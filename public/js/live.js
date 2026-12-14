'use strict';
/* Publish Check (preview URL) and Live Tracker (sitemap sync, live status, live checks). Everything runs on click. */
(function () {
  const KR = window.KR;
  const { $, esc } = KR;
  const S = KR.state;

  async function runPublish() {
    const btn = $('#pcRun');
    const url = $('#pcUrl').value.trim();
    if (!/^https?:\/\//i.test(url)) { KR.toast('Paste the full preview URL (https://www.kingsresearch.com/preview/report/...).', 'err'); return; }
    if (!/\/preview\//.test(url)) KR.toast('This does not look like a preview URL. The check will still run.');
    KR.busy(btn, true, 'Checking…');
    try {
      await KR.runPageCheck({ url, mode: 'publish', progEl: '#pcProgress', resultsEl: '#pcResults', web: $('#pcWeb').checked });
    } catch (e) {
      KR.toast(e.message, 'err');
    } finally {
      KR.busy(btn, false);
    }
  }

  async function loadLive() {
    const box = $('#lvTable');
    box.innerHTML = '<p class="hint">Loading the Research List…</p>';
    try {
      box.innerHTML = KR.researchTable(await KR.loadResearch(), true);
    } catch (e) {
      box.innerHTML = '<p class="err">' + esc(e.message) + '</p>';
    }
  }

  async function syncSitemap() {
    const btn = $('#lvSync');
    const note = $('#lvSyncResult');
    KR.busy(btn, true, 'Syncing…');
    try {
      const r = await KR.api('sitemap', 'sync');
      let msg = 'Synced ' + r.total.toLocaleString('en-US') + ' report URLs on ' + r.syncedAt + '. ';
      msg += r.baseline ? 'This was the first sync, so it is the baseline; new reports are detected from the next sync. ' : r.added + ' new report(s) since the last sync. ';
      msg += r.newlyLive.length ? 'Newly live from the Research List: ' + r.newlyLive.map((x) => x.report + ' (' + x.liveDate + ')').join(', ') + '.' : 'No newly live reports from the Research List.';
      note.textContent = msg;
      note.classList.remove('hidden');
      KR.toast('Sitemap synced.', 'ok');
      await loadLive();
    } catch (e) {
      KR.toast(e.message, 'err');
    } finally {
      KR.busy(btn, false);
    }
  }

  async function checkRow(i, btn) {
    const r = (S.research || [])[i];
    if (!r || !r.liveUrl) return;
    KR.busy(btn, true, 'Checking…');
    try {
      await KR.runPageCheck({ url: r.liveUrl, mode: 'live', progEl: '#lvProgress', resultsEl: '#lvResults', web: $('#lvWeb').checked });
      $('#lvResults').scrollIntoView({ behavior: 'smooth' });
    } catch (e) {
      KR.toast(e.message, 'err');
    } finally {
      KR.busy(btn, false);
      loadLive();
    }
  }

  async function checkAll() {
    const btn = $('#lvCheckAll');
    try {
      const rows = (await KR.loadResearch()).filter((r) => r.liveStatus === 'Live' && r.liveUrl && !r.lastCheck);
      if (!rows.length) { KR.toast('Every live report already has a live check. Use the buttons in the table to re-run one.'); return; }
      // Every report here is a full paid check, so the cost is shown before anything runs. The figures come from
      // the "API credits" tab (December 2026: about USD 0.02 a report without facts, up to about USD 0.20 with them).
      const facts = $('#lvWeb').checked;
      const each = facts ? 0.2 : 0.02;
      const ask = 'Run a full live check on ' + rows.length + ' report' + (rows.length === 1 ? '' : 's') + '?\n\n' +
        'Estimated AI cost: up to about USD ' + (rows.length * each).toFixed(2) + ' (about USD ' + each.toFixed(2) + ' a report' +
        (facts ? ' with "Verify facts on the web" ticked; facts already checked are reused at no cost' : '') + ').' +
        (facts ? '\nUntick "Verify facts on the web" to run only the cheaper checks.' : '');
      if (!window.confirm(ask)) return;
      KR.busy(btn, true, 'Checking ' + rows.length + '…');
      for (let k = 0; k < rows.length; k++) {
        btn.textContent = 'Checking ' + (k + 1) + ' of ' + rows.length + '…';
        try {
          await KR.runPageCheck({ url: rows[k].liveUrl, mode: 'live', progEl: '#lvProgress', resultsEl: '#lvResults', web: $('#lvWeb').checked });
        } catch (e) {
          KR.toast(rows[k].reportName + ': ' + e.message, 'err');
        }
      }
      KR.toast('Live checks finished and saved to the "Live Check" sheet.', 'ok');
    } catch (e) {
      KR.toast(e.message, 'err');
    } finally {
      KR.busy(btn, false);
      loadLive();
    }
  }

  async function runManual() {
    const btn = $('#lvRun');
    const url = $('#lvUrl').value.trim();
    if (!/^https?:\/\//i.test(url)) { KR.toast('Paste the full live URL.', 'err'); return; }
    KR.busy(btn, true, 'Checking…');
    try {
      await KR.runPageCheck({ url, mode: 'live', progEl: '#lvProgress', resultsEl: '#lvResults', web: $('#lvWeb').checked });
    } catch (e) {
      KR.toast(e.message, 'err');
    } finally {
      KR.busy(btn, false);
    }
  }

  // ---------- free page audit (no AI) ----------
  // api/pagecheck.js: "auditTargets" picks the pages (never audited first, then the oldest audits), "audit" checks one
  // page with the exact rules and saves it to the "Page Audit" tab, "audits" lists the newest audit of every page.
  // Nothing here uses AI. "Full check" runs the paid live check on one page, after asking.
  const A = { stop: false, rows: [] };

  function scoreTag(n) {
    return '<span class="tag ' + (n >= 85 ? 'ok' : n < 60 ? 'bad' : '') + '" title="100, minus 8 for each kind of error, 3 for each kind of warning and 1 for each kind of item to check">' + n + '</span>';
  }

  // Findings as lines "N. [severity] Section: problem -> fix | "quote"", the format every check is saved in.
  function findingLines(issues) {
    return (issues || []).map((x, i) => (i + 1) + '. [' + x.severity + '] ' + (x.section ? x.section + ': ' : '') + x.problem + (x.fix ? ' -> ' + x.fix : '') + (x.quote ? ' | "' + x.quote + '"' : '')).join('\n') || 'OK';
  }

  function auditTable(rows) {
    if (!rows.length) return '<p class="hint">No pages audited yet.</p>';
    return '<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Score</th><th>Report</th><th>Errors</th><th>Warnings</th><th>To check</th><th>Main problems</th><th>Audited</th><th></th></tr></thead><tbody>' +
      rows.map((r, i) => {
        const top = String(r.findings || '').split('\n').filter((l) => /^\d+\.\s*\[(error|warning)\]/.test(l)).slice(0, 3);
        return '<tr><td>' + scoreTag(r.score) + '</td>' +
          '<td><b>' + esc(r.report || r.url) + '</b><div class="small"><a href="' + esc(r.url) + '" target="_blank" rel="noopener">' + esc(r.url) + '</a></div></td>' +
          '<td>' + r.errors + '</td><td>' + r.warnings + '</td><td>' + r.checks + '</td>' +
          // Only "[severity] Section: problem" here; the correction and the quote are in "All findings".
          '<td class="small">' + (top.length ? top.map((l) => '<div>' + esc(l.replace(/^\d+\.\s*/, '').replace(/ -> [\s\S]*$/, '').replace(/ \| "[\s\S]*$/, '').slice(0, 200)) + '</div>').join('') : '<span class="muted">No errors or warnings</span>') +
          (r.findings && r.findings !== 'OK' ? '<details><summary class="small">All findings</summary><div class="small" style="white-space:pre-wrap">' + esc(r.findings) + '</div></details>' : '') + '</td>' +
          '<td class="small">' + esc(String(r.at || '').slice(0, 16)) + '<div class="muted">' + esc(r.by || '') + '</div></td>' +
          '<td><button class="btn tiny" type="button" data-aufull="' + i + '" title="Runs the full live check with AI (costs credits)">Full check</button></td></tr>';
      }).join('') + '</tbody></table></div>';
  }

  async function loadAudits() {
    const box = $('#auTable');
    box.innerHTML = '<p class="hint">Loading saved audits…</p>';
    try {
      const r = await KR.api('pagecheck', 'audits');
      A.rows = r.audits || [];
      box.innerHTML = '<p class="hint">' + A.rows.length + ' page(s) audited (the newest audit of each). Lowest score first.</p>' + auditTable(A.rows);
    } catch (e) {
      box.innerHTML = '<p class="err">' + esc(e.message) + '</p>';
    }
  }

  async function runAudit() {
    const btn = $('#auRun');
    const stop = $('#auStop');
    const prog = KR.progress('#auProgress');
    const scope = $('#auScope').value;
    A.stop = false;
    KR.busy(btn, true, 'Auditing…');
    stop.classList.remove('hidden');
    try {
      let s = prog.step('Choosing the pages to audit…');
      const t = await KR.api('pagecheck', 'auditTargets', { scope, count: Number($('#auCount').value) || 25 });
      const pages = t.pages || [];
      s.done(pages.length + ' page(s) to audit, of ' + t.total + ' (' + t.audited + ' audited before). Pages never audited come first.');
      if (!pages.length) {
        prog.info(scope === 'sitemap' ? 'No pages found. Sync the reports sitemap first.' : 'No live reports in the Research List yet.');
        return;
      }
      const done = [];
      s = prog.step('Auditing… 0/' + pages.length);
      for (let k = 0; k < pages.length && !A.stop; k++) {
        try {
          const r = await KR.api('pagecheck', 'audit', { url: pages[k].url });
          done.push({ url: r.url, report: r.report || pages[k].name, at: r.at, by: r.by, score: r.score, errors: r.counts.error, warnings: r.counts.warning, checks: r.counts.check, findings: findingLines(r.issues) });
          if (r.saveError) prog.info('Not saved to the sheet: ' + r.saveError);
        } catch (e) {
          prog.info((pages[k].name || pages[k].url) + ': ' + e.message);
        }
        s.set('Auditing… ' + (k + 1) + '/' + pages.length + (A.stop ? ' (stopping)' : ''));
        done.sort((x, y) => x.score - y.score || y.errors - x.errors);
        A.rows = done;
        $('#auTable').innerHTML = auditTable(done);
      }
      s.done('Audited ' + done.length + ' page(s)' + (A.stop ? ' (stopped)' : '') + ' at no AI cost. Saved to the "Page Audit" sheet.');
    } catch (e) {
      prog.error(e.message);
    } finally {
      KR.busy(btn, false);
      stop.classList.add('hidden');
    }
  }

  async function fullCheck(i, btn) {
    const r = A.rows[i];
    if (!r) return;
    if (!window.confirm('Run the full live check with AI on "' + (r.report || r.url) + '"?\n\nIt costs credits: up to about USD 0.20 with "Verify facts on the web" ticked, about USD 0.02 without.')) return;
    KR.busy(btn, true, 'Checking…');
    try {
      await KR.runPageCheck({ url: r.url, mode: 'live', progEl: '#lvProgress', resultsEl: '#lvResults', web: $('#lvWeb').checked });
      $('#lvResults').scrollIntoView({ behavior: 'smooth' });
    } catch (e) {
      KR.toast(e.message, 'err');
    } finally {
      KR.busy(btn, false);
    }
  }

  KR.initLive = () => {
    $('#auRun').addEventListener('click', runAudit);
    $('#auStop').addEventListener('click', () => { A.stop = true; });
    $('#auLoad').addEventListener('click', loadAudits);
    $('#auTable').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-aufull]');
      if (b) fullCheck(Number(b.dataset.aufull), b);
    });
    $('#pcRun').addEventListener('click', runPublish);
    $('#lvSync').addEventListener('click', syncSitemap);
    $('#lvRefresh').addEventListener('click', loadLive);
    $('#lvCheckAll').addEventListener('click', checkAll);
    $('#lvRun').addEventListener('click', runManual);
    $('#lvTable').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-lvcheck]');
      if (b) checkRow(Number(b.dataset.lvcheck), b);
    });
    KR.hooks.tab.live = loadLive;
  };
})();
