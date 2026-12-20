// Net — Frontend App
// The Doom Scroll Antidote

const API = '/api';
let currentFilter = localStorage.getItem('net-filter') || 'unread';
let currentSource = localStorage.getItem('net-source') || '';
let fontSize = localStorage.getItem('net-font-size') || 'medium';
let articles = [];
let stats = { unread: 0, saved: 0 };

// The dashboard loads a window of 100 articles. Marking one read takes it out
// of the unread view without refilling the window, so the feed ran dry after
// 100 and needed a page refresh. Once the visible list falls to 80, the next
// 20 articles in the same order are appended.
const FEED_WINDOW = 100;
const TOP_UP_AT = 80;
const TOP_UP_SIZE = 20;
// Each top-up sends the whole loaded window as the exclusion list, and the
// server refuses a list longer than 1000. A session that reads this far stops
// topping up and a refresh starts a fresh window.
const MAX_LOADED = 1000;
let loadingMore = false;
let feedExhausted = false;
// Bumped by every loadDashboard; a top-up that started before a reload must
// not append its results to the new view.
let viewGeneration = 0;

// The feed this page is reading, pinned to the moment it was opened: the
// server's `snapshot`, sent back on every top-up so newly fetched articles
// wait for a refresh instead of arriving under a reader who is working
// through older ones. Only a reload, the refresh button or a fetch starts a
// new one — switching filter does not, because that is not a refresh.
let feedSnapshot = null;

// --- Init ---
document.addEventListener('DOMContentLoaded', () => {
  // Persist defaults if not previously set
  if (!localStorage.getItem('net-filter')) localStorage.setItem('net-filter', 'unread');
  if (!localStorage.getItem('net-font-size')) localStorage.setItem('net-font-size', 'medium');
  applyFontSize(fontSize);
  setupFilters();
  setupToolbar();
  setupRefresh();
  setupUndo();
  setupAdmin();
  loadDashboard();
});

// --- Undo ---
// The last article marked read, so Undo puts its read state back to unread.
// Saved-ness is not part of it: marking read never changes it.
let lastRead = null;
let undoToastTimer = null;
const UNDO_TOAST_MS = 10000;

function setupUndo() {
  document.getElementById('btnUndo').addEventListener('click', undoLastRead);
  document.getElementById('btnUndoClose').addEventListener('click', hideUndoToast);
}

function recordUndo(art) {
  lastRead = { id: art.id };
  showUndoToast(art.title);
}

function showUndoToast(title) {
  document.getElementById('undoTitle').textContent = title || '';
  const toast = document.getElementById('undoToast');
  toast.style.display = 'flex';
  // Next frame, so the opacity transition has a starting state to run from
  requestAnimationFrame(() => toast.classList.add('visible'));
  clearTimeout(undoToastTimer);
  undoToastTimer = setTimeout(hideUndoToast, UNDO_TOAST_MS);
}

function hideUndoToast() {
  clearTimeout(undoToastTimer);
  undoToastTimer = null;
  lastRead = null;
  const toast = document.getElementById('undoToast');
  toast.classList.remove('visible');
  toast.style.display = 'none';
}

async function undoLastRead() {
  const item = lastRead;
  if (!item) return;
  hideUndoToast();
  const art = articles.find(a => a.id === item.id);
  if (art) {
    setArticleState(art, 'unread', art.saved);
    renderArticles();
  }
  const ok = await markUnread([item.id]);
  if (!ok && art && art.state === 'unread') {
    setArticleState(art, 'read', art.saved);
    renderArticles();
    showFlash('Could not undo — try again');
  }
}

// --- Copy link ---
// A long press on a card (touch) or the Copy link button (desktop) puts the
// article's URL on the clipboard. navigator.clipboard needs a secure context
// (the site is https) and is tried first; the selection fallback covers the
// rest. The confirmation is a flash toast, not an undo offer: there is
// nothing to take back.
let flashTimer = null;

function showFlash(message) {
  const toast = document.getElementById('flashToast');
  if (!toast) return;
  toast.textContent = message;
  toast.style.display = 'block';
  // Next frame, so the opacity transition has a starting state to run from
  requestAnimationFrame(() => toast.classList.add('visible'));
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    toast.classList.remove('visible');
    toast.style.display = 'none';
  }, 1800);
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (err) {
    // fall through to the selection-based copy
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  document.body.appendChild(area);
  area.select();
  area.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch (err) {
    ok = false;
  }
  area.remove();
  return ok;
}

async function copyArticleLink(url) {
  if (!url) return;
  const ok = await copyText(url);
  showFlash(ok ? 'Link copied' : 'Could not copy the link');
}

// Mark one article read, remembering how to put it back. A saved article
// stays saved: the two are independent.
//
// The page is updated BEFORE the write is sent. Waiting for the response left
// a swiped card sitting there, invisible, still holding its space for as long
// as the round trip took. A write that fails puts the article back as it was
// and says so. `render` is false for the swipe, which re-renders once its
// slide-out animation has finished.
async function markArticleRead(art, { render = true } = {}) {
  if (!art || art.state === 'read') return;
  recordUndo(art);
  setArticleState(art, 'read', art.saved);
  if (render) renderArticles();
  const ok = await markRead([art.id]);
  if (!ok && art.state === 'read') {
    setArticleState(art, 'unread', art.saved);
    renderArticles();
    showFlash('Could not mark as read — try again');
  }
}

// --- Admin: user management ---
function setupAdmin() {
  fetch(`${API}/me`)
    .then(res => res.json())
    .then(me => {
      if (me.is_admin) {
        const btn = document.getElementById('btnAdmin');
        btn.style.display = 'inline-block';
        btn.addEventListener('click', openAdminModal);
        document.getElementById('btnAdminClose').addEventListener('click', closeAdminModal);
        document.getElementById('adminModal').addEventListener('click', (e) => {
          if (e.target.id === 'adminModal') closeAdminModal();
        });
        document.getElementById('addUserForm').addEventListener('submit', addUser);
      }
    })
    .catch(err => console.error('Failed to check admin status:', err));
}

function openAdminModal() {
  document.getElementById('adminModal').style.display = 'flex';
  loadUsers();
}

function closeAdminModal() {
  document.getElementById('adminModal').style.display = 'none';
}

async function loadUsers() {
  const listEl = document.getElementById('userList');
  listEl.innerHTML = '<p class="hint">Loading…</p>';
  try {
    const res = await fetch(`${API}/admin/users`);
    const data = await res.json();
    if (!res.ok) {
      listEl.innerHTML = `<p class="error">${data.error || 'Failed to load users'}</p>`;
      return;
    }
    listEl.innerHTML = data.users.map(u => `
      <div class="user-row">
        <div class="user-info">
          <strong>${escapeHtml(u.display_name)}</strong>
          <span class="user-username">@${escapeHtml(u.username)}</span>
          ${u.token ? `<code class="user-token" title="Login URL">https://net.lxg2it.com/?t=${escapeHtml(u.token)}</code>
            <button class="btn-copy" data-token="${escapeHtml(u.token)}">Copy link</button>
            ${u.username !== 'scott' ? `<button class="btn-rotate" data-id="${u.id}">Rotate</button>` : ''}` : ''}
        </div>
        ${u.username !== 'scott' ? `<button class="btn-delete" data-id="${u.id}">Delete</button>` : ''}
      </div>
    `).join('');
    listEl.querySelectorAll('.btn-copy').forEach(btn => {
      btn.addEventListener('click', () => {
        navigator.clipboard.writeText(`https://net.lxg2it.com/?t=${btn.dataset.token}`);
        btn.textContent = 'Copied!';
        setTimeout(() => { btn.textContent = 'Copy link'; }, 1500);
      });
    });
    listEl.querySelectorAll('.btn-delete').forEach(btn => {
      btn.addEventListener('click', () => deleteUser(btn.dataset.id));
    });
    listEl.querySelectorAll('.btn-rotate').forEach(btn => {
      btn.addEventListener('click', () => rotateToken(btn.dataset.id));
    });
  } catch (err) {
    listEl.innerHTML = `<p class="error">Failed to load users: ${err.message}</p>`;
  }
}

async function addUser(e) {
  e.preventDefault();
  const username = document.getElementById('newUsername').value.trim();
  const displayName = document.getElementById('newDisplayName').value.trim();
  try {
    const res = await fetch(`${API}/admin/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, display_name: displayName }),
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || 'Failed to create user');
      return;
    }
    document.getElementById('newUsername').value = '';
    document.getElementById('newDisplayName').value = '';
    await loadUsers();
  } catch (err) {
    alert('Failed to create user: ' + err.message);
  }
}

async function rotateToken(id) {
  if (!confirm("Rotate this user's token? Their old login link will stop working immediately.")) return;
  try {
    const res = await fetch(`${API}/admin/users/${id}/rotate-token`, { method: 'POST' });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      alert(data.error || 'Failed to rotate token');
      return;
    }
    await loadUsers();
  } catch (err) {
    alert('Failed to rotate token: ' + err.message);
  }
}

async function deleteUser(id) {
  if (!confirm('Delete this user and their read state?')) return;
  try {
    const res = await fetch(`${API}/admin/users/${id}`, { method: 'DELETE' });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      alert(data.error || 'Failed to delete user');
      return;
    }
    await loadUsers();
  } catch (err) {
    alert('Failed to delete user: ' + err.message);
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

// --- API Calls ---
// `fresh` opens a new snapshot — the feed as it is now. Without it the view
// keeps the one this page opened with, so a filter switch or a source change
// reads the same feed just as a top-up does.
async function loadDashboard({ fresh = false } = {}) {
  viewGeneration++;
  feedExhausted = false;
  if (fresh) feedSnapshot = null;
  showLoading();
  try {
    // The state and source filters are applied by the server, so the window
    // is filled from the whole database rather than from one latest-100 slice.
    const params = new URLSearchParams({ limit: String(FEED_WINDOW), state: currentFilter });
    if (currentSource) params.set('source', currentSource);
    if (feedSnapshot) params.set('before', feedSnapshot);
    const res = await fetch(`${API}/dashboard?${params}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    articles = data.articles;
    stats = { unread: data.total_unread, saved: data.total_saved };
    feedSnapshot = data.snapshot || feedSnapshot;
    setNewerCount(data.newer || 0);
    populateSourceFilter(data.sources);
    // A fresh view has no undo to offer: the article it would restore may no
    // longer be in `articles`.
    hideUndoToast();
    renderArticles();
  } catch (err) {
    console.error('Failed to load dashboard:', err);
    showLoadError();
  }
  hideLoading();
}

// A failed load used to leave the page blank — the spinner went away and
// nothing replaced it, which reads as "there are no articles" rather than
// "the server is broken". Measured 2026-12-19: every request 500'd for 11
// hours and the feed just looked empty.
function showLoadError() {
  if (articles.length > 0) {
    showFlash('Could not reach the server — showing the feed you last loaded');
    return;
  }
  const container = document.getElementById('articlesList');
  const emptyEl = document.getElementById('empty');
  container.innerHTML = '';
  emptyEl.style.display = 'block';
  emptyEl.innerHTML = '<p>The feed could not be loaded — the server returned an error.</p><button id="btnRetryLoad" class="btn-fetch">Try again</button>';
  document.getElementById('btnRetryLoad')?.addEventListener('click', () => loadDashboard());
}

// --- New-arrival badge ---
// The articles that have arrived since this view was opened, held back until a
// refresh. Shown as a count on the refresh button, because a feed that has
// silently stopped growing is indistinguishable from a feed with nothing new
// in it.
let newerCount = 0;

function setNewerCount(n) {
  newerCount = Math.max(0, Math.trunc(Number(n) || 0));
  const badge = document.getElementById('newBadge');
  const btn = document.getElementById('btnRefresh');
  if (!badge || !btn) return;
  badge.textContent = newerCount > 99 ? '99+' : String(newerCount);
  badge.style.display = newerCount > 0 ? 'flex' : 'none';
  btn.title = newerCount > 0
    ? `${newerCount} new since you opened this feed — refresh to include them`
    : 'Refresh feed';
}

async function refreshNewerCount() {
  if (!feedSnapshot) return;
  try {
    const params = new URLSearchParams({ before: feedSnapshot, state: currentFilter });
    if (currentSource) params.set('source', currentSource);
    const res = await fetch(`${API}/newer?${params}`);
    if (!res.ok) return;
    const data = await res.json();
    setNewerCount(data.newer);
  } catch (err) {
    // A badge that cannot update is not something the reader needs told.
  }
}

// --- Feed top-up ---
// Called from renderArticles with how many articles the current view shows.
// The server is asked for the next slice EXCLUDING everything already loaded,
// so what comes back continues the same newest-first order no matter how many
// of the loaded ones have been read since.
function maybeTopUp(visibleCount) {
  if (loadingMore || feedExhausted) return;
  // A first load that came back short was the whole feed: nothing to top up.
  if (articles.length < FEED_WINDOW) return;
  if (visibleCount > TOP_UP_AT) return;
  if (articles.length + TOP_UP_SIZE > MAX_LOADED) {
    feedExhausted = true;
    return;
  }
  loadMoreArticles();
}

async function loadMoreArticles() {
  if (loadingMore || feedExhausted) return;
  const generation = viewGeneration;
  loadingMore = true;
  let fresh = [];
  let failed = false;
  let newer = null;
  try {
    const res = await fetch(`${API}/dashboard/more`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        limit: TOP_UP_SIZE,
        state: currentFilter,
        source: currentSource || null,
        exclude: articles.map(a => a.id),
        before: feedSnapshot,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const known = new Set(articles.map(a => a.id));
    fresh = (data.articles || []).filter(a => !known.has(a.id));
    if (typeof data.newer === 'number') newer = data.newer;
  } catch (err) {
    failed = true;
    console.error('Failed to load more articles:', err);
  }
  loadingMore = false;
  // A failed request is retried on the next render; a view that was replaced
  // while this was in flight is left alone.
  if (failed || generation !== viewGeneration) return;
  if (newer !== null) setNewerCount(newer);
  if (fresh.length < TOP_UP_SIZE) feedExhausted = true;
  if (fresh.length === 0) return;
  articles = articles.concat(fresh);
  renderArticles();
}

// Every write returns true only if the server accepted it, so the caller can
// put back the local change it already showed.
async function postJSON(path, body) {
  try {
    const res = await fetch(`${API}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.ok;
  } catch (err) {
    console.error(`POST ${path} failed:`, err);
    return false;
  }
}

function markRead(ids) {
  return postJSON('/mark-read', { article_ids: ids });
}

function markUnread(ids) {
  return postJSON('/mark-unread', { article_ids: ids });
}

function saveArticle(ids) {
  return postJSON('/save', { article_ids: ids });
}

function unsaveArticle(ids) {
  return postJSON('/unsave', { article_ids: ids });
}

async function triggerFetch() {
  const emptyEl = document.getElementById('empty');
  emptyEl.innerHTML = '<p>Fetching from all sources…</p>';
  try {
    const res = await fetch(`${API}/fetch`, { method: 'POST' });
    const job = await res.json();
    // An explicit fetch is a refresh: the new articles it pulls are the point
    await loadDashboard({ fresh: true });
  } catch (err) {
    console.error('Fetch failed:', err);
    emptyEl.innerHTML = '<p>Fetch failed. Check server logs.</p>';
  }
}

// --- Stats ---
function updateStats() {
  document.querySelector('.stat.unread').textContent = `${stats.unread.toLocaleString()} unread`;
  document.querySelector('.stat.saved').textContent = `${stats.saved.toLocaleString()} saved`;
  document.querySelector('.stat.total').textContent = `${articles.length} shown`;
}

// How the server counts these: everything not marked read counts as unread
// (a saved article stays in the unread feed until it is read), and saved is
// its own list — an article can be read and saved at the same time.
function stateCounts(state, saved) {
  return { unread: state !== 'read' ? 1 : 0, saved: saved ? 1 : 0 };
}

// Change an article's read state and saved-ness locally and keep the header
// counts in step. Both are passed every time so neither can drift from what
// the server now holds.
function setArticleState(art, newState, newSaved) {
  const before = stateCounts(art.state, art.saved);
  const after = stateCounts(newState, newSaved);
  stats.unread += after.unread - before.unread;
  stats.saved += after.saved - before.saved;
  art.state = newState;
  art.saved = !!newSaved;
  if (newState === 'read') art.read_at = new Date().toISOString();
  else if (newState === 'unread') art.read_at = null;
  // The undo offer names one article and one change; if that article is no
  // longer read, the offer is stale.
  if (lastRead && lastRead.id === art.id && newState !== 'read') hideUndoToast();
}

function populateSourceFilter(sources) {
  const select = document.getElementById('sourceFilter');
  select.innerHTML = '<option value="">All sources</option>';
  // With every source listed the picker would be ~70 options on a phone, so
  // only sources that have something in the current view are offered — plus
  // whichever one is already selected, so switching views never drops it.
  for (const source of sources || []) {
    if (source.count === 0 && source.id !== currentSource) continue;
    const option = document.createElement('option');
    option.value = source.id;
    option.textContent = `${source.label} (${source.count.toLocaleString()})`;
    select.appendChild(option);
  }
  // A saved source id that no longer exists falls back to all sources
  if (currentSource && !(sources || []).some(source => source.id === currentSource)) {
    currentSource = '';
    localStorage.removeItem('net-source');
  }
  select.value = currentSource;
}

// --- Filters ---
function setupFilters() {
  // Set initial active button from saved preference
  document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
  const activeBtn = document.querySelector(`.filter-btn[data-filter="${currentFilter}"]`);
  if (activeBtn) activeBtn.classList.add('active');

  document.querySelectorAll('.filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentFilter = btn.dataset.filter;
      localStorage.setItem('net-filter', currentFilter);
      loadDashboard();
    });
  });

  document.getElementById('sourceFilter').addEventListener('change', (e) => {
    currentSource = e.target.value;
    if (currentSource) localStorage.setItem('net-source', currentSource);
    else localStorage.removeItem('net-source');
    loadDashboard();
  });
}

function setupToolbar() {
  // Font size buttons
  document.querySelectorAll('.font-size-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      fontSize = btn.dataset.size;
      localStorage.setItem('net-font-size', fontSize);
      applyFontSize(fontSize);
      updateFontSizeButtons();
    });
  });
  updateFontSizeButtons();
}

function setupRefresh() {
  document.getElementById('btnRefresh').addEventListener('click', () => loadDashboard({ fresh: true }));
  document.getElementById('btnFetch')?.addEventListener('click', triggerFetch);
  // A tab that was hidden for an hour comes back to a feed whose snapshot is
  // an hour old: ask what has arrived since, so the badge is current before
  // the reader starts rather than only after the next top-up.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshNewerCount();
  });
}

// --- Font size ---
function applyFontSize(size) {
  const multipliers = { small: '0.85', medium: '1', large: '1.2' };
  document.documentElement.style.setProperty('--font-mult', multipliers[size] || '1');
}

function updateFontSizeButtons() {
  document.querySelectorAll('.font-size-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.size === fontSize);
  });
}

// --- Rendering ---
function filterArticles() {
  let filtered = articles;

  if (currentFilter === 'unread') {
    filtered = filtered.filter(a => a.state !== 'read');
  } else if (currentFilter === 'saved') {
    filtered = filtered.filter(a => a.saved);
  }

  if (currentSource) {
    filtered = filtered.filter(a => a.source_id === currentSource);
  }

  return filtered;
}

function renderArticles() {
  const container = document.getElementById('articlesList');
  const emptyEl = document.getElementById('empty');
  const filtered = filterArticles();

  updateStats();
  maybeTopUp(filtered.length);

  if (filtered.length === 0) {
    container.innerHTML = '';
    emptyEl.style.display = 'block';
    if (currentSource || currentFilter !== 'all') {
      emptyEl.innerHTML = '<p>Nothing here for this filter.</p><button id="btnClearFilter" class="btn-fetch">Show everything</button>';
      document.getElementById('btnClearFilter')?.addEventListener('click', resetFilters);
    } else if (articles.length === 0) {
      emptyEl.innerHTML = '<p>No articles yet. Pull up your net!</p><button id="btnFetch" class="btn-fetch">Fetch Now</button>';
      document.getElementById('btnFetch')?.addEventListener('click', triggerFetch);
    } else {
      emptyEl.innerHTML = '<p>No articles match this filter.</p>';
    }
    return;
  }

  emptyEl.style.display = 'none';
  container.innerHTML = filtered.map(article => renderArticle(article)).join('');

  // Attach event listeners
  container.querySelectorAll('.article-card').forEach(card => {
    const id = card.dataset.id;

    // Card click: open + mark as read
    card.addEventListener('click', async (e) => {
      if (e.target.tagName === 'BUTTON' || e.target.tagName === 'LABEL') return;
      // A swipe ends in a tap event too; it is a dismissal, not an open
      if (card.dataset.swiped) return;
      // So does a long press, which copied the link instead of opening it
      if (card.dataset.longPressed) {
        delete card.dataset.longPressed;
        return;
      }
      window.open(card.dataset.url, '_blank');
      const art = articles.find(a => a.id === id);
      if (art && art.state !== 'read') {
        await markArticleRead(art);
      }
    });

    // Read button: a toggle on read vs not-read. A saved article is not read,
    // so the button there marks it read, exactly as its label says. Like
    // everything else here the page moves first and the write follows.
    card.querySelector('.read-btn')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      const art = articles.find(a => a.id === id);
      if (!art) return;
      if (art.state === 'read') {
        setArticleState(art, 'unread', art.saved);
        renderArticles();
        const ok = await markUnread([id]);
        if (!ok && art.state === 'unread') {
          setArticleState(art, 'read', art.saved);
          renderArticles();
          showFlash('Could not mark as unread — try again');
        }
      } else {
        await markArticleRead(art);
      }
    });

    // Save button: the star only ever toggles saved-ness. Reading or unreading
    // an article leaves it alone, and unsaving says nothing about whether it
    // has been read.
    card.querySelector('.save-btn')?.addEventListener('click', async (e) => {
      e.stopPropagation();
      const art = articles.find(a => a.id === id);
      if (!art) return;
      const wasSaved = !!art.saved;
      setArticleState(art, art.state, !wasSaved);
      renderArticles();
      const ok = wasSaved ? await unsaveArticle([id]) : await saveArticle([id]);
      // Put it back only if the star is still where this click left it: a
      // second click may have moved it again while the first write was out.
      if (!ok && !!art.saved === !wasSaved) {
        setArticleState(art, art.state, wasSaved);
        renderArticles();
        showFlash(wasSaved ? 'Could not unsave — try again' : 'Could not save — try again');
      }
    });

    // Copy link button (desktop; hidden on touch, where long press does it)
    card.querySelector('.copy-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      copyArticleLink(card.dataset.url);
    });

    // Swipe to dismiss (mark as read on swipe-left)
    setupSwipe(card, id);
  });
}

function resetFilters() {
  currentFilter = 'all';
  currentSource = '';
  localStorage.setItem('net-filter', 'all');
  localStorage.removeItem('net-source');
  document.querySelectorAll('.filter-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.filter === 'all');
  });
  loadDashboard();
}

function renderArticle(a) {
  const isRead = a.state === 'read';
  const isSaved = !!a.saved;
  const timeAgo = formatTimeAgo(a.published_at || a.fetched_at);
  const sourceType = getSourceType(a.source_id);
  const interests = a.matched_interests || [];
  const cardClass = [
    'article-card',
    isRead ? 'read' : '',
    isSaved ? 'saved-article' : '',
  ].filter(Boolean).join(' ');

  // Clear button labels
  const readLabel = isRead ? '↩ Mark unread' : '✓ Mark read';

  // The lead image, when the source supplied one. Loading it is the browser's
  // job and the publisher's bandwidth — only the URL is ours to carry, so it
  // is checked for shape here and a failed load just leaves the card as it
  // was before images existed.
  const thumbImg = /^https?:\/\//.test(a.image_url || '')
    ? `<img class="article-thumb" src="${attr(a.image_url)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.remove()">`
    : '';

  return `
    <div class="${cardClass}" data-id="${a.id}" data-url="${a.url}" data-state="${a.state}">
      <div class="article-meta">
        <span class="source-badge ${sourceType}">${a.source_label}</span>
        ${interests.slice(0, 3).map(k => `<span class="interest-badge">${h(k)}</span>`).join('')}
        <span class="interest-score" title="Relevance: ${(a.interest_score * 100).toFixed(0)}%">
          ${scoreDot(a.interest_score)}
        </span>
        <span class="article-time">${timeAgo}</span>
      </div>
      <div class="article-body">
        <div class="article-text">
          <div class="article-title">${h(a.title)}</div>
          ${a.snippet ? `<div class="article-snippet">${h(a.snippet)}</div>` : ''}
        </div>
        ${thumbImg}
      </div>
      <div class="article-actions">
        <button class="read-btn">${readLabel}</button>
        <button class="save-btn">${isSaved ? '★ Saved' : '☆ Save'}</button>
        <button class="copy-btn" title="Copy article link">Copy link</button>
      </div>
    </div>
  `;
}

// --- Swipe-to-dismiss ---
// A swipe in EITHER direction marks the article read. Distance alone made it
// feel dead under a flick — a flick is fast, not long — so a quick short
// gesture commits too, on velocity.
const SWIPE_DISTANCE = 36;   // px of travel that always commits
const FLICK_DISTANCE = 12;   // px a flick must still travel ...
const FLICK_VELOCITY = 0.25; // ... at this speed in px per ms (250 px/s)
// A long press (finger down, still) copies the article's link instead.
const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP = 10;  // px the finger may drift and still count as a press

function setupSwipe(card, articleId) {
  let startX = 0;
  let startY = 0;
  let startTime = 0;
  let axis = null;   // 'x' once the gesture is clearly horizontal, 'y' if vertical
  let swiping = false;
  let pressTimer = null;
  let pressFired = false;

  function clearPressTimer() {
    if (pressTimer) {
      clearTimeout(pressTimer);
      pressTimer = null;
    }
  }

  card.addEventListener('touchstart', (e) => {
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    startTime = Date.now();
    axis = null;
    swiping = true;
    pressFired = false;
    // A press flag that no click consumed must not swallow the next tap
    delete card.dataset.longPressed;
    card.style.transition = 'none';
    clearPressTimer();
    pressTimer = setTimeout(() => {
      pressTimer = null;
      pressFired = true;
      // A press is not a swipe: stop the drag path and undo any drift it drew
      swiping = false;
      card.style.transition = 'transform 0.2s ease, opacity 0.2s ease';
      card.style.transform = '';
      card.style.opacity = '';
      if (navigator.vibrate) navigator.vibrate(15);
      copyArticleLink(card.dataset.url);
    }, LONG_PRESS_MS);
  }, { passive: true });

  card.addEventListener('touchmove', (e) => {
    const dx = e.touches[0].clientX - startX;
    const dy = e.touches[0].clientY - startY;
    // Moving the finger is a gesture, not a press
    if (pressTimer && Math.hypot(dx, dy) > LONG_PRESS_SLOP) clearPressTimer();
    if (!swiping) return;
    // Decide the gesture's axis once: a scroll drags nothing, and a horizontal
    // swipe is not abandoned because of a little vertical drift.
    if (axis === null) {
      if (Math.abs(dx) > 6 && Math.abs(dx) > Math.abs(dy)) axis = 'x';
      else if (Math.abs(dy) > 6 && Math.abs(dy) > Math.abs(dx)) axis = 'y';
    }
    if (axis !== 'x') return;
    card.style.transform = `translateX(${dx}px)`;
    card.style.opacity = String(Math.max(0, 1 - Math.abs(dx) / 200));
  }, { passive: true });

  card.addEventListener('touchcancel', () => {
    clearPressTimer();
    swiping = false;
    card.style.transition = 'transform 0.2s ease, opacity 0.2s ease';
    card.style.transform = '';
    card.style.opacity = '';
  });

  card.addEventListener('touchend', async (e) => {
    clearPressTimer();
    if (pressFired) {
      // The tap that ends the press would otherwise open the article
      pressFired = false;
      card.dataset.longPressed = '1';
      // If no click follows, the flag must not swallow a later one
      setTimeout(() => { delete card.dataset.longPressed; }, 700);
      return;
    }
    if (!swiping) return;
    swiping = false;
    const dx = e.changedTouches[0].clientX - startX;
    const speed = Math.abs(dx) / Math.max(1, Date.now() - startTime);
    const commit = axis === 'x' && (
      Math.abs(dx) >= SWIPE_DISTANCE ||
      (Math.abs(dx) >= FLICK_DISTANCE && speed >= FLICK_VELOCITY)
    );

    card.style.transition = 'transform 0.2s ease, opacity 0.2s ease';
    if (!commit) {
      card.style.transform = '';
      card.style.opacity = '';
      return;
    }

    // Out the way it was thrown. A swipe also ends in a click; the flag keeps
    // that click from opening the article.
    card.dataset.swiped = '1';
    card.style.transform = `translateX(${dx < 0 ? '-' : ''}100%)`;
    card.style.opacity = '0';
    const art = articles.find(a => a.id === articleId);
    // Read state moves now; the write goes out behind it and must not hold
    // the list up. The list is re-rendered when the card has finished sliding
    // out, which is when the next article moves into its place.
    if (art && art.state !== 'read') {
      markArticleRead(art, { render: false });
    }
    setTimeout(() => renderArticles(), 250);
  });
}

// --- Helpers ---
// Escape for use inside a double-quoted HTML attribute. h() leaves quotes
// alone (they are harmless in text nodes), so a URL carrying one would break
// out of src="...".
function attr(s) {
  return h(s).replace(/"/g, '&quot;');
}

function h(s) {
  if (!s) return '';
  const div = document.createElement('div');
  div.textContent = s;
  return div.innerHTML;
}

function formatTimeAgo(dateStr) {
  if (!dateStr) return '';
  const date = new Date(dateStr);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return 'just now';
  if (diffMins < 60) return `${diffMins}m`;
  if (diffHours < 24) return `${diffHours}h`;
  if (diffDays < 7) return `${diffDays}d`;
  return date.toLocaleDateString('en-AU', { month: 'short', day: 'numeric' });
}

function getSourceType(sourceId) {
  if (sourceId.startsWith('rss-')) return 'rss';
  if (sourceId.startsWith('reddit-')) return 'reddit';
  if (sourceId.startsWith('hackernews')) return 'hackernews';
  return '';
}

function scoreDot(score) {
  if (score >= 0.5) return '🟢';
  if (score >= 0.15) return '🟡';
  if (score > 0) return '⚪';
  return '';
}

function showLoading() {
  document.getElementById('loading').style.display = 'block';
  document.getElementById('empty').style.display = 'none';
}

function hideLoading() {
  document.getElementById('loading').style.display = 'none';
}
