'use strict';
/* Starts the app once every script is loaded: loads the sign-in, issue-decision, in-house keyword, check results,
   API credits, keyword ideas, content check, automatic-keyword and page-review scripts, asks the person to sign
   in, finds out what they may do (run checks, see the credit counter), and only then opens the tool. The name box
   at the top right shows the signed-in email. */
(function () {
  const KR = window.KR;

  // Change this whenever the checks change. RD results saved in the browser by an older version of the checks
  // are thrown away, so an updated tool never replays old findings.
  const CHECKS_VERSION = '2026-11-23-a';

  function dropOldSavedResults() {
    if (KR.store.get('kr_checks_version', '') === CHECKS_VERSION) return;
    KR.store.set('kr_rd_last', '');
    KR.store.set('kr_checks_version', CHECKS_VERSION);
  }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error('Could not load ' + src + '. Refresh the page.'));
      document.head.appendChild(s);
    });
  }

  // DM tab: the tool now chooses the internal links itself (the best 4 to 5), so the "Internal links to add" box
  // is replaced by a note. The box stays in the page, hidden, because js/dm.js still reads it; the server ignores
  // its value.
  function hideLinkCount() {
    const sel = KR.$('#dmCount');
    const label = sel ? sel.closest('label') : null;
    if (!label || document.getElementById('dmCountNote')) return;
    label.style.display = 'none';
    const note = document.createElement('p');
    note.id = 'dmCountNote';
    note.className = 'hint';
    note.textContent = 'Internal links: the tool picks the best 4 to 5 for this content (fewer if the text does not offer that many good matches). Company names, laws, regulations and agreements are never used as anchor text.';
    label.insertAdjacentElement('afterend', note);
  }

  // The keyword boxes are now filled from the pasted content, so their labels say so.
  function markAutoBoxes() {
    [['#rdPrimary', 'found from the pasted RD'], ['#dmKeyword', 'found from the pasted content if left empty']].forEach((pair) => {
      const box = KR.$(pair[0]);
      const label = box ? box.closest('label') : null;
      if (!label || label.querySelector('.kr-auto')) return;
      const s = document.createElement('span');
      s.className = 'hint kr-auto';
      s.textContent = ' (' + pair[1] + ')';
      label.insertBefore(s, box);
    });
  }

  async function start() {
    try {
      dropOldSavedResults();
      await loadScript('js/auth.js');
      await loadScript('js/review.js');
      await loadScript('js/inhouse.js');
      await loadScript('js/results.js');
      await loadScript('js/credits.js');
      await loadScript('js/explorer.js');
      await loadScript('js/content.js');
      await loadScript('js/autocheck.js');
      // Replaces the Publish Check / Live Check runner of js/checks-ui.js with the editor's review.
      await loadScript('js/pagereview.js');
      const email = await KR.requireLogin();
      const name = KR.$('#userName');
      name.value = email;
      name.readOnly = true;
      name.title = 'Signed in as ' + email;
      KR.store.set('kr_user', email);
      // What this person may do. If the server cannot be asked, the buttons stay visible; the server still
      // refuses check actions from anyone outside the check team.
      try {
        KR.me = await KR.api('history', 'me');
      } catch (e) {
        KR.me = { email, checker: true, creditViewer: false, checkers: [] };
      }
      KR.initIcons();
      KR.initTabs();
      KR.initSettings();
      KR.initKeywords();
      KR.initRd();
      KR.initDm();
      hideLinkCount();
      KR.initLive();
      KR.initAccountBar();
      KR.initReview();
      KR.initInhouse();
      KR.initResults();
      KR.initCredits();
      KR.initExplorer();
      KR.initContent();
      KR.initAutoCheck();
      markAutoBoxes();
      KR.applyRoles();
    } catch (e) {
      document.body.insertAdjacentHTML('afterbegin', '<p style="margin:0;padding:12px 16px;background:#FDE8E8;color:#B42318;font-family:Roboto,Arial,sans-serif">' + KR.esc(e.message) + '</p>');
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
