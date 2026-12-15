/* Validation page: review collected handwriting samples (Google sign-in only).
 * Anyone signed in with Google can validate (no approval). Each validator casts one vote per sample, stored as
 * reviews/{submissionId}_{validatorUid}; a label is decided by >= 2 agreeing votes, so the queue keeps serving a
 * sample until it is decided. Nobody votes on their own samples. A returning user is signed in automatically. */
import { signIn as fbSignIn, signOut, currentUser, loadFirebase } from './fb.js';
import { norm, voteStatus } from './votes.js';

const $ = (id) => document.getElementById(id);
const VERDICTS = ['correct', 'wrong_label', 'illegible', 'not_kyrgyz', 'personal_info'];
const VERDICT_KEY = { correct: 'v.correct', wrong_label: 'v.wrong', illegible: 'v.illegible', not_kyrgyz: 'v.notky', personal_info: 'v.pii' };
const APP_VERSION = 'validate-1.2';
const PAGE = 200, MIN_QUEUE = 30;
const t = (...a) => window.KHTR.t(...a);

let fb = null;          // {db, uid, fs, user}
let queue = [];         // samples to review
let pos = 0;
let lastDoc = null;     // Firestore pagination cursor
let exhausted = false;  // all samples scanned
const hist = [];        // samples already shown in this visit, oldest first (Back button)
const mine = new Map(); // submission id -> {verdict, corrected}: this visit's own votes
let busy = false;       // a vote is being saved or samples are loading: ignore further clicks
const skipped = { own: 0, voted: 0, decided: 0, scanned: 0 };
let lowWater = 0;       // ms: all samples older than this are own / voted / decided for this validator
let lwFrozen = false;   // an open sample was met in this scan: stop moving the mark
const lwKey = () => `khtr_val_lw_${fb.uid}`;
const ms = (t) => (t && t.toMillis ? t.toMillis() : t instanceof Date ? t.getTime() : +t || 0);

const disagree = (s) => s.model_reading != null && norm(s.model_reading) !== norm(s.text);
const votes = new Map();   // submission id -> [review, ...] (all validators)
const OPEN = { pending: 0, disputed: 1, unreviewed: 2 };   // still needs votes; queue order

// ---- Firebase --------------------------------------------------------------------------------
async function signIn() {
  if (!window.FIREBASE_CONFIG) { $('auth-info').textContent = t('val.noConfig'); return; }
  fb = await fbSignIn();
  $('src').textContent = fb.user.email;
  $('start').hidden = true;
  $('review').hidden = false;
  $('status').textContent = t('val.loading');
  lowWater = +(localStorage.getItem(lwKey()) || 0) || 0;
  await fillQueue();
  show();
}

/* Votes of the given samples only ("in" queries of 30 ids), instead of reading every vote on each visit. */
async function loadVotes(ids) {
  const { db, fs } = fb;
  for (const id of ids) votes.set(id, []);
  for (let i = 0; i < ids.length; i += 30) {
    const snap = await fs.getDocs(fs.query(fs.collection(db, 'reviews'), fs.where('submission_id', 'in', ids.slice(i, i + 30))));
    for (const d of snap.docs) { const r = d.data(); if (votes.has(r.submission_id)) votes.get(r.submission_id).push(r); }
  }
}

/* Scan samples oldest first, page by page, until the queue has MIN_QUEUE open samples or all are scanned.
 * The scan starts at this validator's "low-water mark": every sample before it is their own, already voted on by
 * them, or decided, so it never needs to be read again (kept in localStorage; a new device just rescans once). */
async function fillQueue() {
  const { db, fs, uid } = fb;
  const fresh = [];
  while (!exhausted && queue.length - pos + fresh.length < MIN_QUEUE) {
    const parts = [fs.collection(db, 'submissions')];
    if (!lastDoc && lowWater) parts.push(fs.where('created_at', '>=', new Date(lowWater)));
    parts.push(fs.orderBy('created_at'), fs.limit(PAGE));
    if (lastDoc) parts.push(fs.startAfter(lastDoc));
    const snap = await fs.getDocs(fs.query(...parts));
    await loadVotes(snap.docs.map((d) => d.id));   // before moving the cursor: a failed page is read again
    if (snap.docs.length) lastDoc = snap.docs[snap.docs.length - 1];
    exhausted = snap.docs.length < PAGE;
    for (const d of snap.docs) {
      const s = d.data(), revs = votes.get(d.id) || [];
      skipped.scanned++;
      let open = false;
      if (s.writer_id === uid) skipped.own++;
      else if (revs.some((r) => r.validator_uid === uid)) skipped.voted++;
      else if (!(voteStatus(revs) in OPEN)) skipped.decided++;
      else { fresh.push({ id: d.id, ...s }); open = true; }
      if (open) lwFrozen = true;
      else if (!lwFrozen && ms(s.created_at)) lowWater = ms(s.created_at);
    }
    try { localStorage.setItem(lwKey(), String(lowWater)); } catch { /* private mode */ }
  }
  queue = queue.slice(pos).concat(sortQueue(fresh));
  pos = 0;
}

async function saveReview(sample, verdict, corrected) {
  await fb.fs.setDoc(fb.fs.doc(fb.db, 'reviews', `${sample.id}_${fb.uid}`), {
    submission_id: sample.id, verdict, corrected_text: corrected || '', app_version: APP_VERSION,
    validator_uid: fb.uid, created_at: fb.fs.serverTimestamp() });
}

// within a page: samples one vote short of a decision first, then disputed, then new ones; model/label disagreements first
function sortQueue(items) {
  const st = (s) => OPEN[voteStatus(votes.get(s.id) || [])] ?? 2;
  return items.map((s, i) => [st(s), disagree(s) ? 0 : 1, i, s])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]).map((x) => x[3]);
}

// ---- review UI --------------------------------------------------------------------------------
function show() {
  $('fix-row').hidden = true;
  const s = queue[pos];
  $('progress').textContent = t('val.progress', mine.size, `${Math.max(0, queue.length - pos)}${exhausted ? '' : '+'}`);
  document.querySelectorAll('[data-back]').forEach((b) => { b.disabled = !hist.length; });
  $('empty').hidden = !!s;
  $('sample').hidden = !s;
  if (!s) {
    $('status').textContent = '';
    $('empty-info').textContent = t('val.emptyInfo', skipped.scanned, skipped.own, skipped.voted, skipped.decided);
    return;
  }
  $('img').src = s.png;
  $('m-prompt').textContent = s.prompt_text || '';
  $('m-text').textContent = s.text || '';
  const m = s.model_reading;
  $('m-model').innerHTML = m == null ? '<span class="muted">—</span>'
    : `${m.toLowerCase()} <span class="${disagree(s) ? 'bad' : 'ok'}">${t(disagree(s) ? 'val.neq' : 'val.eq')}</span>`;
  const b = s.brush || {};
  $('m-brush').textContent = [b.preset, s.pointer_type].filter(Boolean).join(' / ');
  const n = (votes.get(s.id) || []).filter((r) => r.validator_uid !== fb.uid).length;   // others' verdicts are not shown, so votes stay independent
  $('m-votes').textContent = n ? t('val.votesN', n) : t('val.votes0');
  const my = mine.get(s.id);   // reopened with Back: show the earlier vote
  document.querySelectorAll('[data-v]').forEach((b) => { b.classList.toggle('selected', !!my && b.dataset.v === my.verdict); });
  $('fix').value = (my && my.corrected) || s.text || '';
  $('status').textContent = my ? t('val.yourVote', t(VERDICT_KEY[my.verdict]).replace(/^\d\s*/, '') + (my.corrected ? ` (${my.corrected})` : '')) : '';
  replay();
}

let anim = null;
function replay() {
  cancelAnimationFrame(anim);
  const s = queue[pos], cv = $('strokes'), g = cv.getContext('2d');
  let data = null;
  try { data = s && s.strokes ? (typeof s.strokes === 'string' ? JSON.parse(s.strokes) : s.strokes) : null; } catch { data = null; }
  const has = !!(data && data.strokes && data.strokes.length);
  cv.hidden = !has;
  $('replay-row').hidden = !has;
  if (!has) return;
  const pts = data.strokes.flatMap((st) => st.points.map((p) => p[0])), ys = data.strokes.flatMap((st) => st.points.map((p) => p[1]));
  const x0 = Math.min(...pts) - 10, y0 = Math.min(...ys) - 10, w = Math.max(...pts) - x0 + 10, h = Math.max(...ys) - y0 + 10;
  const k = Math.min(1, 360 / w, 160 / h);
  cv.width = Math.ceil(w * k); cv.height = Math.ceil(h * k);
  const all = [];
  data.strokes.forEach((st, si) => st.points.forEach((p, pi) => all.push({ si, pi, x: (p[0] - x0) * k, y: (p[1] - y0) * k, w: Math.max(1, (p[4] || 2) * k) })));
  let i = 0;
  const step = () => {
    g.fillStyle = '#fff'; if (i === 0) g.fillRect(0, 0, cv.width, cv.height);
    for (let n = 0; n < 4 && i < all.length; n++, i++) {
      const p = all[i], q = all[i - 1];
      g.strokeStyle = '#1b1b22'; g.lineCap = 'round'; g.lineWidth = p.w;
      g.beginPath();
      if (q && q.si === p.si) g.moveTo(q.x, q.y); else g.moveTo(p.x, p.y);
      g.lineTo(p.x + 0.01, p.y); g.stroke();
    }
    if (i < all.length) anim = requestAnimationFrame(step);
  };
  step();
}

/* Leave the current sample (voted or skipped) and show the next one. */
async function next() {
  hist.push(queue[pos++]);
  let err = null;
  if (!exhausted && queue.length - pos < 5) { try { await fillQueue(); } catch (e) { console.error(e); err = e; } }
  show();
  if (err && !queue[pos]) $('empty-info').textContent = err.message;
}

/* Reopen the previous sample. Voting again overwrites the earlier vote (same document id); Skip keeps it. */
function back() {
  if (busy || !hist.length) return;
  const s = hist.pop();
  queue = [s, ...queue.slice(pos).filter((x) => x.id !== s.id)];
  pos = 0;
  show();
}

async function skip() {
  if (busy || !queue[pos]) return;
  busy = true;
  try { await next(); } finally { busy = false; }
}

async function verdict(v) {
  const s = queue[pos];
  if (!s || busy) return;
  if (v === 'wrong_label' && $('fix-row').hidden) { $('fix-row').hidden = false; $('fix').focus(); $('fix').select(); return; }
  const corrected = v === 'wrong_label' ? $('fix').value.trim() : '';
  if (v === 'wrong_label' && !corrected) { $('status').textContent = t('val.enterText'); return; }
  busy = true;
  try {
    await saveReview(s, v, corrected);
    mine.set(s.id, { verdict: v, corrected });
    await next();
  } catch (e) { $('status').textContent = t('val.saveFail', e.message); } finally { busy = false; }
}

// ---- wire up ----------------------------------------------------------------------------------
const fail = (e) => { console.error(e); $('start').hidden = false; $('review').hidden = true; $('auth-info').textContent = t('val.signinFail', e.message); };
window.addEventListener('khtr:lang', () => { if (!$('review').hidden) { const keep = $('fix').value; show(); $('fix').value = keep; } });
$('signin').onclick = () => signIn().catch(fail);
$('signout').onclick = async () => { await signOut(); location.reload(); };
document.querySelectorAll('[data-v]').forEach((b) => { b.onclick = () => verdict(b.dataset.v); });
$('skip').onclick = skip;
document.querySelectorAll('[data-back]').forEach((b) => { b.onclick = back; });
$('replay').onclick = replay;
$('fix-save').onclick = () => verdict('wrong_label');
$('recheck').onclick = async () => {
  queue = []; pos = 0; lastDoc = null; exhausted = false; lwFrozen = false;
  Object.keys(skipped).forEach((k) => { skipped[k] = 0; });
  await fillQueue(); show();
};
document.addEventListener('keydown', (e) => {
  if ($('review').hidden || e.repeat) return;   // a held key must not vote on several samples
  if (e.target === $('fix')) { if (e.key === 'Enter') verdict('wrong_label'); if (e.key === 'Escape') $('fix-row').hidden = true; return; }
  const k = e.key.toLowerCase();
  if (k === 'b' || k === 'backspace') { e.preventDefault(); back(); return; }
  if (!queue[pos]) return;
  if (k >= '1' && k <= '5') verdict(VERDICTS[+k - 1]);
  else if (k === 's') $('skip').click();
  else if (k === 'r') replay();
});
// returning user: sign in without a click
currentUser().then((u) => { if (u && !u.isAnonymous) signIn().catch(fail); }).catch(() => {});
loadFirebase().catch(() => {});
