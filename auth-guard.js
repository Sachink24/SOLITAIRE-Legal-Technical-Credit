/* =====================================================================
   SOLITAIRE — Shared Auth Guard for Legal / Technical / Credit pages
   -----------------------------------------------------------------------
   Signs in against the SAME Supabase Auth users, roles and sessions as the
   main Associate App — no separate password, no separate users table.
   Unauthenticated visitors are sent to login.html; an existing session
   (same origin: sachink24.github.io) is reused.

   Usage: load AFTER supabase-config.js, and tag the <script> with the
   page's role so the guard knows which associate type owns this page:

     <script src="supabase-config.js"></script>
     <script src="auth-guard.js" data-page-role="legal"></script>

   Behavior:
   - No session -> redirect to login.html.
   - Session, but no matching active row in public.users -> sign out,
     redirect with a message.
   - Signed in as the matching associate role -> locked to the real
     evaluation role ("valuer" option), can't switch away.
   - Signed in as owner/admin -> full access, can switch freely.
   - Signed in as anyone else -> locked to "Agent (view only)".

   v2 FIX: the guard can no longer hang on "Checking access…".
   - every network step has a timeout
   - every step is wrapped in try/catch
   - the page is ALWAYS revealed or replaced by a clear error with
     Retry / Sign in buttons (and the real error text for debugging)
   - a temporary network/RLS error no longer signs the user out
   ===================================================================== */

(function () {
  // Hide the page until we've verified who's looking at it.
  document.write('<style id="sfm-auth-style">body{visibility:hidden}</style>');

  var PAGE_ROLE = (document.currentScript && document.currentScript.dataset.pageRole) || '';
  var LOGIN_URL = 'login.html';
  var STEP_TIMEOUT_MS = 10000;
  var AUTHORIZED_ROLES = ['admin', 'owner', 'legal', 'technical', 'tech', 'credit'];

  function withTimeout(promise, label) {
    return new Promise(function (resolve, reject) {
      var t = setTimeout(function () {
        reject(new Error(label + ' timed out after ' + (STEP_TIMEOUT_MS / 1000) + 's'));
      }, STEP_TIMEOUT_MS);
      Promise.resolve(promise).then(
        function (v) { clearTimeout(t); resolve(v); },
        function (e) { clearTimeout(t); reject(e); }
      );
    });
  }

  function overlay(msg) {
    var d = document.createElement('div');
    d.id = 'sfmAuthOverlay';
    d.style.cssText = 'position:fixed;inset:0;z-index:99999;background:#0A0D12;color:#ECE8E0;' +
      'display:flex;flex-direction:column;gap:14px;align-items:center;justify-content:center;' +
      'font:15px Inter,system-ui,sans-serif;visibility:visible;text-align:center;padding:24px;';
    var m = document.createElement('div');
    m.id = 'sfmAuthMsg';
    m.textContent = msg || 'Checking access…';
    d.appendChild(m);
    return d;
  }

  function setMsg(ov, msg) {
    var m = ov.querySelector('#sfmAuthMsg');
    if (m) m.textContent = msg;
  }

  function btn(label, onclick) {
    var b = document.createElement('button');
    b.textContent = label;
    b.style.cssText = 'background:#C4A672;color:#0A0D12;border:0;border-radius:100px;' +
      'padding:10px 22px;font:600 13px Inter,system-ui,sans-serif;cursor:pointer;';
    b.onclick = onclick;
    return b;
  }

  // Show a clear error with actions instead of hanging forever.
  function fail(ov, headline, detail) {
    ov.innerHTML = '';
    var h = document.createElement('div');
    h.textContent = headline;
    ov.appendChild(h);
    if (detail) {
      var d = document.createElement('div');
      d.style.cssText = 'font-size:11px;color:#9BA3AE;max-width:340px;word-break:break-word;';
      d.textContent = String(detail);
      ov.appendChild(d);
    }
    var row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:10px;flex-wrap:wrap;justify-content:center;';
    row.appendChild(btn('Retry', function () { window.location.reload(); }));
    row.appendChild(btn('Sign in', function () { window.location.href = LOGIN_URL; }));
    ov.appendChild(row);
  }

  function addUserBadge(row) {
    var actions = document.querySelector('.topbar-actions');
    if (!actions) return;
    var badge = document.createElement('div');
    badge.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:11px;' +
      'color:var(--ink-dim,#9BA3AE);margin-right:6px;white-space:nowrap;';
    var label = document.createElement('span');
    label.textContent = (row.name || row.email) + ' · ' + row.role;
    var b = document.createElement('button');
    b.textContent = 'Sign out';
    b.style.cssText = 'background:none;border:1px solid var(--border,rgba(196,166,114,.3));' +
      'color:inherit;border-radius:100px;padding:4px 10px;font-size:11px;cursor:pointer;';
    b.onclick = async function () {
      try { await window.SolitaireDB.sb.auth.signOut(); } catch (e) { /* ignore */ }
      window.location.href = LOGIN_URL;
    };
    badge.appendChild(label);
    badge.appendChild(b);
    actions.prepend(badge);
  }

  function applyRole(row) {
    var sel = document.getElementById('roleSelect');
    if (!sel) return;
    var normRole = (row.role || '').toLowerCase();
    // The live DB uses 'tech' as the Technical associate's role value —
    // treat it as equivalent to a page tagged data-page-role="technical".
    var effectiveRole = (normRole === 'tech') ? 'technical' : normRole;
    if (normRole === 'owner' || normRole === 'admin') {
      // Owner/admin keeps full ability to switch views.
    } else if (effectiveRole === PAGE_ROLE) {
      sel.value = 'valuer';
      sel.disabled = true;
    } else {
      sel.value = 'agent';
      sel.disabled = true;
    }
    if (typeof sel.onchange === 'function') sel.onchange({ target: sel });
  }

  function reveal() {
    var style = document.getElementById('sfm-auth-style');
    if (style) style.remove();
    var ov = document.getElementById('sfmAuthOverlay');
    if (ov) ov.remove();
  }

  async function run(ov) {
    var sb = window.SolitaireDB && window.SolitaireDB.sb;
    if (!sb) {
      fail(ov, 'Connection error — could not load the database library.',
        'Check your internet and tap Retry. (supabase-js CDN or supabase-config.js did not load)');
      return;
    }

    // 1) Session
    var sessionRes;
    try {
      sessionRes = await withTimeout(sb.auth.getSession(), 'Session check');
    } catch (e) {
      fail(ov, 'Could not verify your session.', e && e.message);
      return;
    }
    var session = sessionRes && sessionRes.data && sessionRes.data.session;
    if (!session || !session.user) {
      window.location.href = LOGIN_URL + '?login_required=1';
      return;
    }

    // 2) Profile row in public.users
    var rowsRes;
    try {
      rowsRes = await withTimeout(
        sb.from('users').select('*').eq('auth_user_id', session.user.id).limit(1),
        'Profile lookup'
      );
    } catch (e) {
      fail(ov, 'Could not load your profile.', e && e.message);
      return;
    }
    // A temporary DB / network / RLS error must NOT sign the user out.
    if (rowsRes && rowsRes.error) {
      fail(ov, 'Could not load your profile.',
        (rowsRes.error.message || 'Database error') +
        (rowsRes.error.code ? ' (' + rowsRes.error.code + ')' : ''));
      return;
    }
    var row = rowsRes && rowsRes.data && rowsRes.data[0];
    var roleForCheck = row && (row.role || '').toLowerCase();
    if (!row || row.status !== 'active' || AUTHORIZED_ROLES.indexOf(roleForCheck) === -1) {
      setMsg(ov, 'Your account is not authorized to access the SOLITAIRE Underwriting Portal.');
      try { await sb.auth.signOut(); } catch (e) { /* ignore */ }
      setTimeout(function () { window.location.href = LOGIN_URL; }, 1800);
      return;
    }

    window.SolitaireAuth = { user: session.user, profile: row };

    // Give the page's own inline script a tick to finish its initial
    // render before we lock/relabel the role selector. Each step is
    // isolated so a page-side error can never leave the overlay stuck.
    setTimeout(function () {
      try { applyRole(row); } catch (e) { console.error('auth-guard applyRole:', e); }
      try { addUserBadge(row); } catch (e) { console.error('auth-guard badge:', e); }
      reveal();
    }, 60);
  }

  document.addEventListener('DOMContentLoaded', function () {
    var ov = overlay('Checking access…');
    document.body.appendChild(ov);

    // Last-resort watchdog: if nothing resolved in 25s, show an error.
    var watchdog = setTimeout(function () {
      if (document.getElementById('sfmAuthOverlay') && !window.SolitaireAuth) {
        fail(ov, 'Access check is taking too long.', 'Tap Retry, or Sign in again.');
      }
    }, 25000);

    run(ov).catch(function (e) {
      console.error('auth-guard error:', e);
      fail(ov, 'Something went wrong while checking access.', e && e.message);
    }).then(function () {
      if (window.SolitaireAuth) clearTimeout(watchdog);
    });
  });
})();
