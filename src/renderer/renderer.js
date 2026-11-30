'use strict';

const api = window.certiorari;

// ---- app state ------------------------------------------------------------
let certsCache = [];
let currentUrl = '';
let currentCert = null; // { thumbprint, serialNumber, label }
let partitionSeq = 0; // bumps each time we need a fresh TLS session
let currentPartition = null; // partition of the live webview (nuked on cert change)
let pickerResolve = null; // set while the picker modal is open
let unlockTarget = null; // cert being edited in the unlock modal

// Picker sort state. Defaults to name ascending; persists across picker opens
// for the lifetime of the window.
let sortKey = 'name'; // 'name' | 'expires'
let sortDir = 'asc'; // 'asc' | 'desc'

// Popup mode: main opened this window for a link the site targeted at a new
// window (window.open / target="_blank"). The query string carries the URL to
// open and the opener's partition, so we join its TLS session (same cert,
// same cookies) instead of minting a fresh one.
const BOOT_PARAMS = new URLSearchParams(location.search);
const IS_POPUP = BOOT_PARAMS.get('popup') === '1';

// ---- element helpers ------------------------------------------------------
const $ = (id) => document.getElementById(id);
const show = (el) => el.classList.remove('hidden');
const hide = (el) => el.classList.add('hidden');

function switchView(which) {
  $('view-start').classList.toggle('active', which === 'start');
  $('view-browser').classList.toggle('active', which === 'browser');
}

function normalizeUrl(input) {
  let u = (input || '').trim();
  if (!u) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = 'https://' + u;
  try {
    return new URL(u).toString();
  } catch {
    return '';
  }
}

// ===========================================================================
//  START VIEW
// ===========================================================================
(async function initStart() {
  if (IS_POPUP) return initPopup();
  const last = await api.getLastUrl();
  $('url-input').value = last || ''; // autopopulate last URL, default empty
  $('url-input').focus();
})();

// Skip the start screen and go straight to browsing the popup's URL, on the
// opener's partition. The cert button shows whatever cert is mapped for this
// host (inherited from the opener) and works exactly like in the main window.
async function initPopup() {
  const url = BOOT_PARAMS.get('url') || '';
  currentUrl = url;
  const identity = await api.getCertForUrl(url);
  if (identity) {
    currentCert = identity;
    $('cert-btn-label').textContent = identity.label;
  }
  switchView('browser');
  mountWebview(url, BOOT_PARAMS.get('partition') || null);
}

$('url-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('start-error').textContent = '';
  const url = normalizeUrl($('url-input').value);
  if (!url) {
    $('start-error').textContent = 'Please enter a valid URL.';
    return;
  }
  currentUrl = url;
  await api.setLastUrl(url);

  const cert = await openPicker();
  if (!cert) return; // user cancelled
  await applyCertAndBrowse(cert, url, true);
});

// ===========================================================================
//  CERT PICKER
// ===========================================================================
async function openPicker() {
  show($('picker-modal'));
  $('picker-search').value = '';
  $('picker-search').focus();
  await loadCerts();
  renderPicker('');
  return new Promise((resolve) => {
    pickerResolve = resolve;
  });
}

function closePicker(result) {
  hide($('picker-modal'));
  const r = pickerResolve;
  pickerResolve = null;
  if (r) r(result || null);
}

async function loadCerts() {
  try {
    const all = await api.listCerts(currentUrl);
    // Only show certificates that are still valid (notAfter in the future).
    const now = Date.now();
    certsCache = all.filter((c) => !c.notAfter || new Date(c.notAfter).getTime() > now);
  } catch (err) {
    certsCache = [];
    console.error('listCerts failed', err);
  }
  $('picker-empty').classList.toggle('hidden', certsCache.length > 0);
}

function renderPicker(filter) {
  const list = $('picker-list');
  list.innerHTML = '';

  // Full-text, case-insensitive search. The haystack is the full Subject DN
  // (plus the visible label/sub-line so what you SEE is also searchable).
  // Multiple whitespace-separated terms must ALL match (AND), so you can narrow
  // 50 look-alikes with e.g. "acme 2026".
  const tokens = (filter || '').toLowerCase().split(/\s+/).filter(Boolean);
  const matches = certsCache.filter((c) => {
    if (!tokens.length) return true;
    const haystack = `${c.subject} ${c.label} ${c.sublabel}`.toLowerCase();
    return tokens.every((t) => haystack.includes(t));
  });

  sortMatches(matches);

  for (const c of matches) {
    const row = document.createElement('div');
    row.className = 'cert-row';
    if (currentCert && currentCert.thumbprint === c.thumbprint) row.classList.add('selected');

    const main = document.createElement('div');
    main.className = 'cr-main';
    const label = document.createElement('div');
    label.className = 'cr-label';
    label.innerHTML = highlight(c.label, tokens);
    const sub = document.createElement('div');
    sub.className = 'cr-sub';
    sub.innerHTML = highlight(c.sublabel, tokens);
    main.appendChild(label);
    main.appendChild(sub);

    // Expiration section — colored by urgency, hover shows days remaining.
    const exp = expiryBadge(c.notAfter);

    // Per-cert password affordance (advanced / .pfx path; see README).
    const pw = document.createElement('button');
    pw.className = 'cr-pw';
    pw.textContent = '🔒';
    pw.title = 'Set / save a password for this certificate';
    pw.addEventListener('click', (ev) => {
      ev.stopPropagation();
      openUnlock(c);
    });
    api.secret.has(c.thumbprint).then((has) => {
      if (has) {
        pw.classList.add('saved');
        pw.textContent = '🔑';
        pw.title = 'A password is saved for this certificate';
      }
    });

    row.appendChild(main);
    row.appendChild(exp);
    row.appendChild(pw);
    row.addEventListener('click', () => closePicker(c));
    list.appendChild(row);
  }

  // Result count + empty / no-match states.
  const total = certsCache.length;
  const count = $('picker-count');
  if (!total) {
    count.textContent = '';
  } else if (tokens.length) {
    count.textContent = `${matches.length} of ${total} match`;
  } else {
    count.textContent = `${total} certificate${total === 1 ? '' : 's'}`;
  }
  $('picker-nomatch').classList.toggle('hidden', !(total && matches.length === 0));
  $('picker-clear').classList.toggle('hidden', !(filter && filter.length));
}

// Escape cert text for safe innerHTML, then wrap search hits in <mark>.
// Subjects come from the cert store, so escaping here prevents HTML injection.
function escapeHtml(s) {
  return String(s).replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])
  );
}
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function highlight(text, tokens) {
  const safe = escapeHtml(text || '');
  if (!tokens || !tokens.length) return safe;
  const re = new RegExp('(' + tokens.map(escapeRegExp).join('|') + ')', 'gi');
  return safe.replace(re, '<mark>$1</mark>');
}

// Build the expiration badge for a row. Color thresholds (days until notAfter):
//   > 30  green · 8–30  yellow · <= 7  red.   Hover shows the day count.
function expiryBadge(notAfter) {
  const el = document.createElement('div');
  el.className = 'cr-exp';
  if (!notAfter) {
    el.textContent = '—';
    return el;
  }
  const when = new Date(notAfter);
  const days = Math.ceil((when.getTime() - Date.now()) / 86400000);
  const level = days <= 7 ? 'danger' : days <= 30 ? 'warn' : 'ok';
  el.classList.add(`cr-exp-${level}`);
  el.textContent = when.toLocaleDateString();
  el.title = days === 1 ? '1 day until expiration' : `${days} days until expiration`;
  return el;
}

// ---- sorting --------------------------------------------------------------
// Case-insensitive, numeric-aware name compare ("Cert 2" < "Cert 10"),
// falling back to sublabel then thumbprint so the order is fully deterministic.
function cmpName(a, b) {
  const opts = { sensitivity: 'base', numeric: true };
  return (
    (a.label || '').localeCompare(b.label || '', undefined, opts) ||
    (a.sublabel || '').localeCompare(b.sublabel || '', undefined, opts) ||
    (a.thumbprint || '').localeCompare(b.thumbprint || '')
  );
}

// Sorts `matches` in place according to sortKey/sortDir. Expiry ties break by
// name in the same direction, so toggling reverses the whole column.
function sortMatches(matches) {
  const dir = sortDir === 'asc' ? 1 : -1;
  matches.sort((a, b) => {
    if (sortKey === 'expires') {
      const ta = new Date(a.notAfter).getTime() || 0;
      const tb = new Date(b.notAfter).getTime() || 0;
      if (ta !== tb) return (ta - tb) * dir;
      return cmpName(a, b) * dir;
    }
    return cmpName(a, b) * dir;
  });
}

function renderSortControls() {
  const buttons = [
    ['name', $('sort-name')],
    ['expires', $('sort-expires')],
  ];
  for (const [key, el] of buttons) {
    const active = sortKey === key;
    el.classList.toggle('active', active);
    el.querySelector('.sort-arrow').textContent = active ? (sortDir === 'asc' ? '▴' : '▾') : '';
  }
}

function setSort(key) {
  if (sortKey === key) {
    sortDir = sortDir === 'asc' ? 'desc' : 'asc';
  } else {
    sortKey = key;
    sortDir = 'asc';
  }
  renderSortControls();
  renderPicker($('picker-search').value);
}

$('sort-name').addEventListener('click', () => setSort('name'));
$('sort-expires').addEventListener('click', () => setSort('expires'));
renderSortControls();

$('picker-search').addEventListener('input', (e) => renderPicker(e.target.value));
$('picker-clear').addEventListener('click', () => {
  const s = $('picker-search');
  s.value = '';
  renderPicker('');
  s.focus();
});
$('picker-close').addEventListener('click', () => closePicker(null));
$('picker-modal').addEventListener('click', (e) => {
  if (e.target === $('picker-modal')) closePicker(null);
});
$('picker-edit-mappings').addEventListener('click', () => api.mappings.openEditor(currentUrl));

// When the mappings editor saves, re-resolve labels live if the picker is open.
api.onMappingsChanged(async () => {
  if (pickerResolve && !$('picker-modal').classList.contains('hidden')) {
    await loadCerts();
    renderPicker($('picker-search').value);
  }
});

// ===========================================================================
//  APPLY CERT + BROWSE
// ===========================================================================
async function applyCertAndBrowse(cert, url, freshSession) {
  currentCert = {
    thumbprint: cert.thumbprint,
    serialNumber: cert.serialNumber,
    label: cert.label,
  };
  $('cert-btn-label').textContent = cert.label;

  // Tell main which cert to present for this host during the handshake.
  await api.setCertForUrl(url, currentCert);

  switchView('browser');
  if (freshSession) {
    mountWebview(url); // fresh partition => guaranteed new TLS handshake
  }
}

// Recreate the <webview> with a brand-new in-memory partition. This is what
// forces Chromium to renegotiate TLS (and thus re-fire select-client-certificate)
// so a newly chosen cert actually takes effect. Popup windows pass the
// opener's partition instead, to stay in its TLS session.
function mountWebview(url, existingPartition) {
  const container = $('browser-container');
  container.innerHTML = '';

  const partition =
    existingPartition || `clientcert-${Date.now()}-${++partitionSeq}`; // unique, in-memory (no 'persist:')
  currentPartition = partition;
  // Let main know, so popups opened from this window join this partition.
  api.registerPartition(partition);
  const wv = document.createElement('webview');
  wv.setAttribute('partition', partition);
  wv.setAttribute('allowpopups', 'true');
  wv.setAttribute('src', url);
  container.appendChild(wv);
  console.log(`[mount] webview partition=${partition} url=${url}`);

  wv.addEventListener('did-start-loading', () => setStatus('Loading…'));
  wv.addEventListener('did-stop-loading', () => setStatus(''));
  wv.addEventListener('did-navigate', () => {
    $('addr-input').value = wv.getURL();
  });
  wv.addEventListener('did-navigate-in-page', () => {
    $('addr-input').value = wv.getURL();
  });
  wv.addEventListener('did-fail-load', (e) => {
    if (e.errorCode === -3) return; // -3 == aborted, ignore
    setStatus(`Failed to load: ${e.errorDescription} (${e.errorCode})`);
  });

  $('addr-input').value = url;
}

function currentWebview() {
  return $('browser-container').querySelector('webview');
}

function setStatus(text) {
  $('status').textContent = text;
}

// ---- toolbar actions ------------------------------------------------------
$('home-btn').addEventListener('click', () => {
  switchView('start');
  $('url-input').focus();
});
$('back-btn').addEventListener('click', () => {
  const wv = currentWebview();
  if (wv && wv.canGoBack()) wv.goBack();
});
$('reload-btn').addEventListener('click', () => {
  const wv = currentWebview();
  if (wv) wv.reload();
});

$('addr-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = normalizeUrl($('addr-input').value);
  if (!url) return;
  currentUrl = url;
  // Keep using the same chosen cert on whatever host we navigate to.
  if (currentCert) await api.setCertForUrl(url, currentCert);
  const wv = currentWebview();
  if (wv) wv.loadURL(url);
});

// "Change certificate" — re-pick, then remount with a fresh session so the new
// cert is applied and the page reloads automatically.
$('cert-btn').addEventListener('click', async () => {
  const cert = await openPicker();
  if (!cert) return;
  // Reload the page the user is ACTUALLY on (in-page navigation doesn't update
  // currentUrl), so the new cert is applied to the current page, not the
  // originally-entered URL.
  const live = (currentWebview() && currentWebview().getURL()) || currentUrl;
  currentUrl = live;
  const oldPartition = currentPartition;

  await applyCertAndBrowse(cert, live, false);

  // NUCLEAR: tear down the old partition's + default session's sockets, caches,
  // cookies and storage, then mount on a brand-new partition. The new partition
  // is a fresh NetworkContext, which is the only real reset for the client-cert
  // selection cache.
  setStatus('Resetting HTTPS state…');
  const cleared = await api.nukeSession(oldPartition);
  console.log('[nuke]', cleared);
  mountWebview(live); // fresh partition => new handshake with the new cert
  setStatus('HTTPS state reset — new isolated session');
});

// ---- cert-applied feedback from main --------------------------------------
api.onCertApplied((p) => {
  const banner = $('cert-banner');
  if (p.ok) {
    banner.className = 'banner ok';
    banner.textContent = `Using certificate: ${p.label}`;
    show(banner);
    setTimeout(() => hide(banner), 2500);
  } else {
    banner.className = 'banner';
    banner.textContent = p.reason || 'Certificate was not accepted by the server.';
    show(banner);
  }
});

// ---- persistent handshake diagnostic in the status bar --------------------
api.onCertDiag((d) => {
  const el = $('cert-diag');
  if (!el) return;
  let cls = 'cert-diag';
  let text;
  if (d.defaultSession) {
    cls += ' bad';
    text = `⚠ SHARED session (wc#${d.wcId}) — cert is pinned, won't change`;
  } else if (d.want && d.matched) {
    cls += ' ok';
    text = `🔐 ${d.host} · ${d.offered} offered · wc#${d.wcId} · isolated → "${d.want}"`;
  } else if (d.want && !d.matched) {
    cls += ' warn';
    text = `✗ "${d.want}" not among ${d.offered} offered · ${d.host} · wc#${d.wcId}`;
  } else {
    text = `${d.host} · ${d.offered} offered · wc#${d.wcId} · no app cert (native picker)`;
  }
  el.className = cls;
  el.textContent = `${d.at}  ${text}`;
});

// ===========================================================================
//  UNLOCK / SAVE PASSWORD MODAL  (advanced / .pfx path)
// ===========================================================================
async function openUnlock(cert) {
  unlockTarget = cert;
  $('unlock-cert-label').textContent = cert.label;
  $('unlock-pw').value = '';
  $('unlock-remember').checked = false;

  const available = await api.secret.available();
  const has = await api.secret.has(cert.thumbprint);
  const note = $('unlock-saved-note');
  if (!available) {
    note.textContent = 'Secure storage is unavailable on this system; passwords cannot be saved.';
    show(note);
  } else if (has) {
    note.textContent = 'A password is already saved for this certificate.';
    show(note);
  } else {
    hide(note);
  }
  $('unlock-forget').classList.toggle('hidden', !has);

  show($('unlock-modal'));
  $('unlock-pw').focus();
}

function closeUnlock() {
  hide($('unlock-modal'));
  unlockTarget = null;
}

$('unlock-close').addEventListener('click', closeUnlock);
$('unlock-modal').addEventListener('click', (e) => {
  if (e.target === $('unlock-modal')) closeUnlock();
});

$('unlock-save').addEventListener('click', async () => {
  if (!unlockTarget) return;
  const pw = $('unlock-pw').value;
  const remember = $('unlock-remember').checked;
  // NOTE: For store certs, Windows owns the native unlock prompt — saving here
  // only feeds the .pfx/local-proxy path. We never store plaintext: secret.set
  // encrypts via DPAPI (see secrets.js).
  if (remember && pw) {
    await api.secret.set(unlockTarget.thumbprint, pw);
  }
  closeUnlock();
  if (pickerResolve) renderPicker($('picker-search').value); // refresh the 🔑 indicator
});

$('unlock-forget').addEventListener('click', async () => {
  if (!unlockTarget) return;
  await api.secret.forget(unlockTarget.thumbprint);
  closeUnlock();
  if (pickerResolve) renderPicker($('picker-search').value);
});

// Esc closes whichever modal is open.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('unlock-modal').classList.contains('hidden')) return closeUnlock();
  if (!$('picker-modal').classList.contains('hidden')) return closePicker(null);
});
