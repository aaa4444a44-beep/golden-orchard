// test3532.mjs — Round 35.3.2: close EVERY gap in the ChatGPT
// V35.3.1 review (approved by the user 2026-12-03, "ابداي الجولة
// 35.3.2" — fix everything, no gap or error remains).
//
// Exactly these 7 fixes, nothing else (no Octokit, no file-content
// cache, no webhook/SSE, no PWA/APK — rounds 36/37/38; NO 1s write
// gap and NO serialization — the user's standing SPEED RULE stands,
// concurrent writes stay measured-only):
//  (1) Bind every operation to its creator session (P0): the write
//      gate threw session_changed only while a write WAITED in it —
//      publishFilesBulk / commitDelete called ghFetch at every stage
//      with ZERO session checks, so a stage started AFTER logout
//      fired with the OLD token. Now the whole operation is bound to
//      the session that started it: the session is asserted before
//      EVERY mutating stage, in-flight requests are cancelled on
//      switch, and a PATCH whose response was lost is verified by
//      re-reading HEAD before any failure is reported.
//  (2) Queue identity includes the account (P1): queueKey was
//      repo@branch:path with NO ownerId — two accounts staging into
//      the SAME repo+branch+path merged into one queue. Now identity
//      is GitHub user id + repo + branch + basePath; legacy queues
//      (ownerId null) keep loading and are adopted to their owner at
//      login, never dropped or exposed.
//  (3) Drain the low-priority queue on switch (P1): lowQueue had no
//      session binding — a job enqueued under A and executed after
//      B's login ran under B's session and shared B's promise. Now
//      every job carries its enqueue-time session; old jobs are
//      rejected/cancelled on switch and ghFetchDedup keys on the
//      CREATOR's session.
//  (4) Unified API client (P1): markNotificationRead,
//      markAllNotificationsRead, setStarred, setWatching and
//      deleteRepo used raw fetch() and bypassed the gate, Retry-After
//      handling, timeout and session cancellation. Now all through
//      ghFetch (raw: 204/205 with no body); the raw-fetch GETs
//      (getCommitCount, getLatestCommitWithCount, ghStatus) too. The
//      codeload ZIP download (different host) stays as-is.
//  (5) Per-request session context: an ETag / rate-limit reading /
//      seen SHA from a request that started under A and landed after
//      B's login was stored under B. Now each request is bound to a
//      fixed session context; a response landing after a switch is
//      never handed to the caller and never stored; rate-limit state
//      is scoped per session.
//  (6) Unified 403 handling (P1/P2): a bare 403 did NOT open the
//      shared gate while withRetry waited 60s on the one request, so
//      other writes kept firing; and isBare403 never read GitHub's
//      message, so a genuine permissions 403 also waited 60s. Now
//      403s are classified from GitHub's message: a secondary limit
//      opens the shared gate for ALL writes; a permissions denial
//      fails fast with no wait and no gate.
//  (7) Full concurrency test: the six missing cases — (a) two
//      accounts on the SAME repo + SAME path, (b) logout DURING an
//      in-flight blob upload, (c) account switch with LOW-queue jobs
//      pending, (d) bare 403 with FIVE concurrent writes, (e) a
//      stale GET landing after a new login, (f) deleteRepo during a
//      session switch — plus the 236-file concurrency run.
//
// Node-level tests only (the live behaviour is verify3532.mjs).
// Mocked GitHub only: no network, no real token, no Heroku.
// Run: node gh-verify/test3532.mjs
import { readFileSync } from 'node:fs';
import {
  ghFetch, withRetry, isTransientError,
  getWriteGateState, setAuthSessionId, newAuthSessionId, getAuthSessionId,
  sessionChangedError, publishFilesBulk, commitDelete,
  isPermission403, isSecondaryLimit403,
  queueGithubRequest, GH_PRIORITY_HIGH, GH_PRIORITY_LOW, ghFetchDedup, lastResponseEtag,
  getRateLimitState, markNotificationRead, markAllNotificationsRead,
  setStarred, setWatching, getStarred, deleteRepo,
  getLatestCommitWithCount, listContents,
} from '../github-manager/src/github.js';
import { APP_VERSION } from '../github-manager/src/version.js';
import { STR } from '../github-manager/src/i18n.js';
import {
  getSeenShas, setCacheOwnerId,
} from '../github-manager/src/storage/repoCache.js';
import {
  queueKey, queueVisibleTo, visibleQueues, adoptLegacyQueues,
  loadQueues, saveQueues, savePending,
} from '../github-manager/src/pendingStore.js';
import { projectDir } from './paths.mjs';

const PROJ = projectDir();
const T = 't-3532';
let passes = 0; let failures = 0;
function check(name, ok, detail = '') { if (ok) { passes += 1; console.log(`PASS ${name}`); } else { failures += 1; console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); } }
function ok(status, body, headers = {}) { return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- A0: version + i18n (no new key this round) ---
check('A0 version: APP_VERSION is bumped for round 35.3.2', APP_VERSION === '35.3.2', `v=${APP_VERSION}`);
{
  const en = Object.keys(STR.en); const ar = Object.keys(STR.ar);
  const missing = en.filter((k) => !STR.ar[k]); const extra = ar.filter((k) => !STR.en[k]);
  check('A0 i18n: 537 keys EN+AR, identical sets (no new key this round)', en.length === 537 && ar.length === 537 && missing.length === 0 && extra.length === 0, `en=${en.length} ar=${ar.length} missing=${missing.join(',')} extra=${extra.join(',')}`);
}

// --- Shared mocks ------------------------------------------------------
// Signal-aware mock GitHub for publishes: blob POSTs respect the
// AbortSignal (a real fetch rejects when its signal aborts), so an
// operation-level abort is observable instead of silently ignored.
class MockPub {
  constructor(repo, { blobLatencyMs = 50, patchDropResponse = false } = {}) {
    this.repo = repo; this.head = 'headsha-A';
    this.blobPosts = 0; this.treePosts = 0; this.commitPosts = 0; this.patchAttempts = 0;
    this.blobStarts = []; this.blobEnds = []; this.inFlight = 0; this.maxInFlight = 0;
    this.blobLatencyMs = blobLatencyMs; this.patchDropResponse = patchDropResponse;
  }
  async fetch(url, options = {}) {
    const u = new URL(url);
    const method = (options.method || 'GET').toUpperCase();
    const path = u.pathname;
    const signal = options.signal;
    if (method === 'GET' && path === `/repos/${this.repo}`) return ok(200, { full_name: this.repo, default_branch: 'main' });
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) return ok(200, { object: { sha: this.head } });
    if (method === 'GET' && path.startsWith(`/repos/${this.repo}/git/commits/`)) return ok(200, { tree: { sha: `tree-${this.head}` } });
    if (method === 'GET' && path.includes('/git/trees/')) return ok(200, { tree: [{ path: 'README.md', type: 'blob', mode: '100644', sha: 'r-README', size: 10 }], truncated: false });
    if (method === 'POST' && path.endsWith('/git/blobs')) {
      this.blobPosts += 1;
      const started = Date.now();
      this.blobStarts.push(started);
      this.inFlight += 1; this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
      try {
        if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, this.blobLatencyMs);
          signal?.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
        });
      } finally { this.inFlight -= 1; }
      this.blobEnds.push(Date.now());
      return ok(201, { sha: `blob-${this.blobPosts}` });
    }
    if (method === 'POST' && path.endsWith('/git/trees')) { this.treePosts += 1; return ok(201, { sha: `treesha-${this.treePosts}` }); }
    if (method === 'POST' && path.endsWith('/git/commits')) { this.commitPosts += 1; return ok(201, { sha: `commitsha-${this.commitPosts}` }); }
    if (method === 'PATCH' && path.includes('/git/refs/heads/')) {
      this.patchAttempts += 1;
      const body = JSON.parse(options.body || '{}');
      this.head = body.sha || this.head; // the move LANDS on GitHub…
      if (this.patchDropResponse) throw new TypeError('fetch failed'); // …and then the response is lost
      return ok(200, { object: { sha: this.head } });
    }
    if (method === 'POST' && path.endsWith('/git/refs')) return ok(201, { object: { sha: 'commitsha' } });
    if (method === 'PUT' && path.includes(`/repos/${this.repo}/contents/`)) return ok(201, { commit: { sha: 'seedcommit' } });
    return ok(404, { message: `unexpected ${method} ${path}` });
  }
}

// --- S1: bind every operation to its creator session -------------------
{
  // (a) Logout DURING an in-flight blob upload: the operation must
  // abort, and NOTHING may be sent under the old token after the
  // switch — no second blob, no tree, no commit, no ref move.
  setAuthSessionId(newAuthSessionId());
  const REPO = 'tester3532/pub';
  const mock = new MockPub(REPO, { blobLatencyMs: 100 });
  globalThis.fetch = mock.fetch.bind(mock);
  const files = Array.from({ length: 4 }, (_, i) => ({ target: `f${i}.bin`, base64: '//4AAQ==', status: 'new', sha: null }));
  const pubP = publishFilesBulk({ mode: 'real', token: T, repo: REPO, branch: 'main', message: 'Add files via upload', files, demoTree: null, retryDelayMs: 1, concurrency: 1 });
  await sleep(30); // blob 1 is in flight (100ms latency, concurrency 1)
  setAuthSessionId(newAuthSessionId()); // the logout/login switch
  let pubErr = null;
  try { await pubP; } catch (e) { pubErr = e; }
  check('S1 publish mid-upload: the operation aborts with session_changed', pubErr?.code === 'session_changed', `code=${pubErr?.code} message=${pubErr?.message}`);
  check('S1 publish mid-upload: exactly ONE blob was sent (the in-flight one), no second blob', mock.blobPosts === 1, `blobPosts=${mock.blobPosts}`);
  check('S1 publish mid-upload: ZERO tree/commit/ref writes after the switch', mock.treePosts === 0 && mock.commitPosts === 0 && mock.patchAttempts === 0, `trees=${mock.treePosts} commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
  // (b) Logout during a DELETE's tree read: same abort, zero writes.
  setAuthSessionId(newAuthSessionId());
  let treeGets = 0; let delTreePosts = 0; let delCommitPosts = 0; let delPatches = 0;
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    const method = (options.method || 'GET').toUpperCase();
    const path = u.pathname;
    const signal = options.signal;
    if (method === 'GET' && path === `/repos/${REPO}`) return ok(200, { full_name: REPO, default_branch: 'main' });
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) return ok(200, { object: { sha: 'head-D' } });
    if (method === 'GET' && path.startsWith(`/repos/${REPO}/git/commits/`)) return ok(200, { tree: { sha: 'tree-head-D' } });
    if (method === 'GET' && path.includes('/git/trees/')) {
      treeGets += 1;
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, 150);
        signal?.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
      });
      return ok(200, { tree: [{ path: 'a.txt', type: 'blob', mode: '100644', sha: 's-a' }], truncated: false });
    }
    if (method === 'POST' && path.endsWith('/git/trees')) { delTreePosts += 1; return ok(201, { sha: 'treesha-d' }); }
    if (method === 'POST' && path.endsWith('/git/commits')) { delCommitPosts += 1; return ok(201, { sha: 'commitsha-d' }); }
    if (method === 'PATCH' && path.includes('/git/refs/heads/')) { delPatches += 1; return ok(200, { object: { sha: 'commitsha-d' } }); }
    return ok(404, { message: `unexpected ${method} ${path}` });
  };
  const delP = commitDelete({ mode: 'real', token: T, repo: REPO, branch: 'main', paths: ['a.txt'], message: 'Delete a.txt', demoTree: null, retryDelayMs: 1 });
  await sleep(50); // the tree GET is in flight (150ms)
  setAuthSessionId(newAuthSessionId());
  let delErr = null;
  try { await delP; } catch (e) { delErr = e; }
  check('S1 delete mid-read: the operation aborts with session_changed', delErr?.code === 'session_changed', `code=${delErr?.code}`);
  check('S1 delete mid-read: ZERO writes after the switch', delTreePosts === 0 && delCommitPosts === 0 && delPatches === 0, `trees=${delTreePosts} commits=${delCommitPosts} patches=${delPatches}`);
  check('S1 delete mid-read: the tree read was actually started before the switch', treeGets === 1, `treeGets=${treeGets}`);
  // (c) PATCH landed, response lost: the operation must NOT report
  // failure or re-publish — safeUpdateRef re-reads HEAD, sees our
  // SHA, and reports the landed commit (no second commit).
  setAuthSessionId(newAuthSessionId());
  const mock2 = new MockPub(REPO, { blobLatencyMs: 5, patchDropResponse: true });
  globalThis.fetch = mock2.fetch.bind(mock2);
  const files2 = [{ target: 'one.bin', base64: '//4AAQ==', status: 'new', sha: null }];
  const res2 = await publishFilesBulk({ mode: 'real', token: T, repo: REPO, branch: 'main', message: 'Add files via upload', files: files2, demoTree: null, retryDelayMs: 1 });
  check('S1 PATCH lost response: the publish still SUCCEEDS (HEAD verified)', res2.length === 1 && res2.every((r) => r.ok) && res2.headSha === 'commitsha-1', `headSha=${res2.headSha} ok=${res2.filter((r) => r.ok).length}`);
  check('S1 PATCH lost response: exactly ONE commit was created (no re-publish)', mock2.commitPosts === 1, `commitPosts=${mock2.commitPosts}`);
  check('S1 PATCH lost response: the ref was verified, not blindly retried into a second commit', mock2.patchAttempts === 3 && mock2.head === 'commitsha-1', `patchAttempts=${mock2.patchAttempts} head=${mock2.head}`);
  // Source wiring: the operations funnel through operationFetch and
  // the per-file catches rethrow session_changed.
  const ghSrc = readFileSync(`${PROJ}/src/github.js`, 'utf8');
  check('S1 wiring: publish/commitDelete funnel through operationFetch', ghSrc.includes('operationFetch(op, token,') && (ghSrc.match(/operationFetch\(op, token,/g) || []).length === 25, `sites=${(ghSrc.match(/operationFetch\(op, token,/g) || []).length}`);
  check('S1 wiring: per-file catches rethrow session_changed (never one more failed file)', ghSrc.includes("if (e?.code === 'session_changed' || isAuthOrAccessError(e)) throw e;"));
  check('S1 wiring: setAuthSessionId aborts live operation controllers', ghSrc.includes('liveOperationControllers') && ghSrc.includes('h.controller.abort()'));
}

// --- S2: queue identity includes the account ---------------------------
{
  const userA = { id: 111, login: 'alice' };
  const userB = { id: 222, login: 'bob' };
  // (a) TWO accounts, SAME repo + SAME branch + SAME path: the
  // 35.3.1 tests and the live switch test only covered DIFFERENT
  // repos — this is the hole (queueKey had no ownerId).
  const destA = { repo: 'org/shared', branch: 'main', basePath: '', owner: 'org', repoName: 'shared', ownerId: 111 };
  const destB = { repo: 'org/shared', branch: 'main', basePath: '', owner: 'org', repoName: 'shared', ownerId: 222 };
  check('S2 same-repo queues: two accounts on the SAME dest get DIFFERENT keys', queueKey(destA) !== queueKey(destB), `A=${queueKey(destA)} B=${queueKey(destB)}`);
  check('S2 same-repo queues: same account + same dest → same key', queueKey(destA) === queueKey({ ...destA }));
  check('S2 same-repo queues: a legacy dest (ownerId null) keys differently from both', queueKey({ ...destA, ownerId: null }) !== queueKey(destA) && queueKey({ ...destA, ownerId: null }) !== queueKey(destB));
  // Storage: B staging into the same dest does NOT join A's queue.
  if (typeof globalThis.localStorage === 'undefined') {
    const store = new Map();
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
  }
  await saveQueues([]);
  await savePending({ dest: destA, files: [{ name: 'a.txt' }] });
  await savePending({ dest: destB, files: [{ name: 'b.txt' }] });
  const loaded = await loadQueues();
  check('S2 same-repo queues: two accounts keep TWO separate queues in storage', loaded.length === 2, `loaded=${loaded.map((q) => `${q.dest.repo}:${q.dest.ownerId}:${q.files.map((f) => f.name).join(',')}`).join(' | ')}`);
  const qA = loaded.find((q) => q.dest.ownerId === 111);
  const qB = loaded.find((q) => q.dest.ownerId === 222);
  check('S2 same-repo queues: A queue holds ONLY A files', qA && qA.files.length === 1 && qA.files[0].name === 'a.txt');
  check('S2 same-repo queues: B queue holds ONLY B files', qB && qB.files.length === 1 && qB.files[0].name === 'b.txt');
  check('S2 same-repo queues: A sees only A', visibleQueues(loaded, userA).length === 1 && visibleQueues(loaded, userA)[0].dest.ownerId === 111);
  check('S2 same-repo queues: B sees only B', visibleQueues(loaded, userB).length === 1 && visibleQueues(loaded, userB)[0].dest.ownerId === 222);
  // (b) Legacy migration: adoptLegacyQueues at login.
  const qLegacy = { dest: { repo: 'alice/silent-ember', branch: 'main', basePath: '', owner: 'alice', repoName: 'silent-ember', ownerId: null }, files: [{ name: 'old.txt' }], status: 'staged', errors: null };
  const qStampedA = { dest: { repo: 'alice/silent-ember', branch: 'main', basePath: '', owner: 'alice', repoName: 'silent-ember', ownerId: 111 }, files: [{ name: 'new.txt' }], status: 'staged', errors: null };
  const adopted = adoptLegacyQueues([qLegacy], userA);
  check('S2 adopt: a legacy queue of the repo owner is stamped with the user id', adopted.length === 1 && adopted[0].dest.ownerId === 111, `ownerId=${adopted[0]?.dest.ownerId}`);
  check('S2 adopt: the stamped key matches a fresh staging key (later staging MERGES)', queueKey(adopted[0].dest) === queueKey(qStampedA.dest));
  const kept = adoptLegacyQueues([qLegacy], userB);
  check('S2 adopt: a legacy queue of a repo the signer does NOT own stays legacy', kept.length === 1 && kept[0].dest.ownerId === null);
  const arr = [qStampedA];
  check('S2 adopt: nothing to adopt returns the SAME array reference (no effect loop)', adoptLegacyQueues(arr, userA) === arr);
  const demoArr = [qLegacy];
  check('S2 adopt: a demo/no-id user adopts nothing', adoptLegacyQueues(demoArr, { id: null, login: 'demo' }) === demoArr && adoptLegacyQueues(demoArr, null) === demoArr);
  const merged = adoptLegacyQueues([qLegacy, qStampedA], userA);
  check('S2 adopt: stamped + legacy for the same dest merge into ONE queue', merged.length === 1 && merged[0].files.length === 2, `queues=${merged.length} files=${merged[0]?.files.map((f) => f.name).join(',')}`);
  const legacyClash = { dest: { ...qLegacy.dest }, files: [{ name: 'same.txt', text: 'old' }], status: 'staged', errors: null };
  const stampedClash = { dest: { ...qStampedA.dest }, files: [{ name: 'same.txt', text: 'new' }], status: 'staged', errors: null };
  const mergedClash = adoptLegacyQueues([legacyClash, stampedClash], userA);
  check('S2 adopt: on a name clash the stamped (newer) file wins', mergedClash.length === 1 && mergedClash[0].files.length === 1 && mergedClash[0].files[0].text === 'new', `files=${JSON.stringify(mergedClash[0]?.files)}`);
  check('S2 adopt: legacy visibility fallback is unchanged (owner sees it, other does not)', queueVisibleTo(qLegacy, userA) === true && queueVisibleTo(qLegacy, userB) === false);
  // Source wiring: App adopts at login / on queues change.
  const appSrc = readFileSync(`${PROJ}/src/App.jsx`, 'utf8');
  check('S2 wiring: App imports adoptLegacyQueues', appSrc.includes('adoptLegacyQueues'));
  check('S2 wiring: App adopts legacy queues once the user is known', appSrc.includes('setQueues((qs) => adoptLegacyQueues(qs, user))'));
}

// --- S3: drain the low-priority queue on switch ------------------------
{
  // (a) A LOW job still WAITING when the session switches must be
  // rejected — never executed under the new account.
  setAuthSessionId(newAuthSessionId()); // A
  let lowCalls = 0;
  globalThis.fetch = async () => { lowCalls += 1; return ok(200, [{ sha: 'c1' }]); };
  const high = queueGithubRequest(async () => { await sleep(200); return 'high-done'; }, GH_PRIORITY_HIGH);
  const low = queueGithubRequest((signal, session) => ghFetchDedup(T, '/repos/x/commits?per_page=1&path=f.txt', { signal, session }), GH_PRIORITY_LOW);
  await sleep(50); // the low job is queued behind the running high job
  setAuthSessionId(newAuthSessionId()); // switch to B
  let lowErr = null;
  try { await low; } catch (e) { lowErr = e; }
  await high;
  check('S3 low queue: a pending job of the old session is REJECTED with session_changed', lowErr?.code === 'session_changed', `code=${lowErr?.code}`);
  check('S3 low queue: the rejected job NEVER sent its request', lowCalls === 0, `lowCalls=${lowCalls}`);
  // (b) A LOW job already RUNNING when the session switches is aborted.
  setAuthSessionId(newAuthSessionId()); // A
  let fetchStarted = 0; let fetchFinished = 0;
  globalThis.fetch = async (url, options = {}) => {
    fetchStarted += 1;
    const signal = options.signal;
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => { fetchFinished += 1; resolve(); }, 300);
      signal?.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
    });
    return ok(200, [{ sha: 'c1' }]);
  };
  const low2 = queueGithubRequest((signal, session) => ghFetchDedup(T, '/repos/x/commits?per_page=1&path=g.txt', { signal, session }), GH_PRIORITY_LOW);
  await sleep(50); // the low job started (no high work) and its fetch is in flight
  setAuthSessionId(newAuthSessionId()); // switch to B
  let low2Err = null;
  try { await low2; } catch (e) { low2Err = e; }
  check('S3 low queue: the RUNNING job aborts with session_changed', low2Err?.code === 'session_changed', `code=${low2Err?.code}`);
  check('S3 low queue: the aborted fetch never completed', fetchFinished === 0 && fetchStarted === 1, `started=${fetchStarted} finished=${fetchFinished}`);
  // (c) After the switch, a NEW low job under B for the SAME url runs
  // normally and returns its OWN result — no promise sharing with A.
  let bCalls = 0;
  globalThis.fetch = async () => { bCalls += 1; return ok(200, [{ sha: 'cB' }]); };
  const lowB = await queueGithubRequest((signal, session) => ghFetchDedup(T, '/repos/x/commits?per_page=1&path=g.txt', { signal, session }), GH_PRIORITY_LOW);
  check('S3 low queue: a new job under the new session runs and returns its OWN result', Array.isArray(lowB) && lowB[0]?.sha === 'cB' && bCalls === 1, `sha=${lowB?.[0]?.sha} bCalls=${bCalls}`);
  // Source wiring: the switch drains the queue; dedup keys on the creator.
  const ghSrc = readFileSync(`${PROJ}/src/github.js`, 'utf8');
  check('S3 wiring: setAuthSessionId drains stale low jobs', ghSrc.includes('cancelStaleLowJobs();'));
  check('S3 wiring: ghFetchDedup keys on the CREATOR session (options.session)', ghSrc.includes('const sessionForKey = creatorSession ?? authSessionId;'));
  const rfSrc = readFileSync(`${PROJ}/src/components/RepoFiles.jsx`, 'utf8');
  check('S3 wiring: RepoFiles forwards (signal, session) into the low queue', rfSrc.includes('ghFetchDedup(token, url, { signal, session })'));
}

// --- S4: unified API client --------------------------------------------
{
  // (a) deleteRepo during a session switch: it goes through ghFetch
  // now (gate + typed errors), single attempt — the DELETE was sent
  // while the session was valid, its RESULT is discarded on switch.
  setAuthSessionId(newAuthSessionId());
  let delCalls = 0;
  globalThis.fetch = async (url, options = {}) => {
    if ((options.method || 'GET').toUpperCase() === 'DELETE') {
      delCalls += 1;
      await sleep(200);
      return new Response(null, { status: 204 });
    }
    return ok(200, {});
  };
  const delOk = await deleteRepo(T, 'alice/gone');
  check('S4 deleteRepo: a clean DELETE (204) still returns true', delOk === true && delCalls === 1, `delCalls=${delCalls}`);
  const delP = deleteRepo(T, 'alice/gone2');
  await sleep(50); // the DELETE is in flight
  setAuthSessionId(newAuthSessionId()); // switch mid-DELETE
  let delErr = null;
  try { await delP; } catch (e) { delErr = e; }
  check('S4 deleteRepo: a DELETE in flight aborts with session_changed on switch', delErr?.code === 'session_changed', `code=${delErr?.code}`);
  check('S4 deleteRepo: exactly ONE DELETE was sent (single attempt, no retry)', delCalls === 2, `delCalls=${delCalls}`);
  globalThis.fetch = async () => ok(404, { message: 'Not Found' });
  let del404 = null;
  try { await deleteRepo(T, 'alice/nope'); } catch (e) { del404 = e; }
  check('S4 deleteRepo: a 404 still throws (typed, status 404)', del404?.status === 404, `status=${del404?.status} code=${del404?.code}`);
  // (b) The 204/205 endpoints through ghFetch.
  globalThis.fetch = async (url, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    const path = new URL(url).pathname;
    if (method === 'PATCH' && path.includes('/notifications/threads/')) return new Response(null, { status: 205 });
    if (method === 'PUT' && path === '/notifications') return new Response(null, { status: 202 });
    if (method === 'PUT' && path.includes('/user/starred/')) return new Response(null, { status: 204 });
    if (method === 'DELETE' && path.includes('/user/starred/')) return new Response(null, { status: 204 });
    if (method === 'PUT' && path.includes('/subscription')) return ok(200, { subscribed: true });
    if (method === 'DELETE' && path.includes('/subscription')) return new Response(null, { status: 204 });
    if (method === 'GET' && path.includes('/user/starred/')) return new Response(null, { status: 204 });
    return ok(200, {});
  };
  check('S4 markNotificationRead: 205 (no body) → true', (await markNotificationRead(T, 't1')) === true);
  check('S4 markAllNotificationsRead: 202 (no body) → true', (await markAllNotificationsRead(T)) === true);
  check('S4 setStarred PUT: 204 → true', (await setStarred(T, 'a/b', true)) === true);
  check('S4 setStarred DELETE: 204 → true', (await setStarred(T, 'a/b', false)) === true);
  check('S4 setWatching PUT: 200 → true', (await setWatching(T, 'a/b', true)) === true);
  check('S4 setWatching DELETE: 204 → true', (await setWatching(T, 'a/b', false)) === true);
  check('S4 ghStatus: 204 → true (starred)', (await getStarred(T, 'a/b')) === true);
  globalThis.fetch = async (url) => {
    if (new URL(url).pathname.includes('/user/starred/')) return ok(404, { message: 'Not Found' });
    return ok(200, {});
  };
  check('S4 ghStatus: 404 → false (not starred)', (await getStarred(T, 'a/b')) === false);
  globalThis.fetch = async () => ok(401, { message: 'Bad credentials' });
  let e401 = null;
  try { await markNotificationRead(T, 't1'); } catch (e) { e401 = e; }
  check('S4 markNotificationRead: 401 → token_expired (typed, from ghFetch)', e401?.code === 'token_expired', `code=${e401?.code}`);
  // (c) getLatestCommitWithCount through ghFetch.
  globalThis.fetch = async (url) => {
    if (new URL(url).pathname.includes('/commits')) {
      return ok(200, [{ sha: 'c1', commit: { message: 'm' } }], { Link: '<https://api.github.com/repos/a/b/commits?per_page=1&page=7>; rel="last"' });
    }
    return ok(404, { message: 'Not Found' });
  };
  const lc = await getLatestCommitWithCount(T, 'a/b', 'main');
  check('S4 getLatestCommitWithCount: commit + count from the Link header', lc.commit?.sha === 'c1' && lc.count === 7, `commit=${lc.commit?.sha} count=${lc.count}`);
  globalThis.fetch = async () => ok(401, { message: 'Bad credentials' });
  let lcErr = null;
  try { await getLatestCommitWithCount(T, 'a/b', 'main'); } catch (e) { lcErr = e; }
  check('S4 getLatestCommitWithCount: 401 → token_expired', lcErr?.code === 'token_expired', `code=${lcErr?.code}`);
  // (d) Source check: the engine genuinely routes every GitHub
  // request through one client now — the only raw fetches left are
  // ghFetch's own and the codeload ZIP download (different host).
  const ghSrc = readFileSync(`${PROJ}/src/github.js`, 'utf8');
  check('S4 wiring: exactly ONE fetch(API + path) remains — ghFetch itself', (ghSrc.match(/fetch\(API \+ path/g) || []).length === 1, `count=${(ghSrc.match(/fetch\(API \+ path/g) || []).length}`);
  check('S4 wiring: the only other fetch is the codeload ZIP download', (ghSrc.match(/fetch\(`https:\/\/codeload\.github\.com\//g) || []).length === 1);
  check('S4 wiring: deleteRepo goes through ghFetch (raw: 204)', ghSrc.includes("await ghFetch(token, `/repos/${fullName}`, { method: 'DELETE', raw: true });"));
  check('S4 wiring: markNotificationRead goes through ghFetch', ghSrc.includes("ghFetch(token, `/notifications/threads/${threadId}`, { method: 'PATCH', raw: true })"));
  check('S4 wiring: setStarred goes through ghFetch', ghSrc.includes("ghFetch(token, `/user/starred/${fullName}`, { method: star ? 'PUT' : 'DELETE', raw: true })"));
}

// --- S5: per-request session context ------------------------------------
{
  // (a) A stale GET landing after a new login: its ETag must never
  // be stored under the new session — and its data is never handed
  // to the caller at all.
  setAuthSessionId(newAuthSessionId()); // A
  globalThis.fetch = async () => { await sleep(100); return ok(200, { object: { sha: 'head-A' } }, { ETag: '"e-A"' }); };
  const pE = ghFetch(T, '/repos/o/a/git/ref/heads/main');
  await sleep(50);
  setAuthSessionId(newAuthSessionId()); // B
  let eErr = null;
  try { await pE; } catch (e) { eErr = e; }
  check('S5 ETag: a GET landing after a switch rejects with session_changed', eErr?.code === 'session_changed', `code=${eErr?.code}`);
  check('S5 ETag: the late response stored NOTHING under the new session', lastResponseEtag('/repos/o/a/git/ref/heads/main') === null, `etag=${lastResponseEtag('/repos/o/a/git/ref/heads/main')}`);
  setAuthSessionId(newAuthSessionId()); // C
  globalThis.fetch = async () => ok(200, { object: { sha: 'head-C' } }, { ETag: '"e-C"' });
  await ghFetch(T, '/repos/o/a/git/ref/heads/main');
  check('S5 ETag: without a switch the ETag IS stored', lastResponseEtag('/repos/o/a/git/ref/heads/main') === '"e-C"', `etag=${lastResponseEtag('/repos/o/a/git/ref/heads/main')}`);
  // (b) Rate-limit state is per session: one account's readings
  // never pause or mislabel the other's requests.
  const idA = newAuthSessionId(); setAuthSessionId(idA);
  const resetEpoch = Math.floor(Date.now() / 1000) + 3600;
  globalThis.fetch = async () => ok(200, {}, { 'X-RateLimit-Remaining': '5', 'X-RateLimit-Reset': String(resetEpoch) });
  await ghFetch(T, '/user');
  check('S5 rate limit: A readings are recorded', getRateLimitState().remaining === 5, JSON.stringify(getRateLimitState()));
  const idB = newAuthSessionId(); setAuthSessionId(idB);
  check('S5 rate limit: B starts with NO readings (not A limits)', getRateLimitState().remaining === null, JSON.stringify(getRateLimitState()));
  globalThis.fetch = async () => { await sleep(100); return ok(200, {}, { 'X-RateLimit-Remaining': '42', 'X-RateLimit-Reset': String(resetEpoch) }); };
  setAuthSessionId(idA); // back to A: start a GET, then switch to B mid-flight
  const pR = ghFetch(T, '/user');
  await sleep(50);
  setAuthSessionId(idB);
  let rErr = null;
  try { await pR; } catch (e) { rErr = e; }
  check('S5 rate limit: the late response rejects with session_changed', rErr?.code === 'session_changed', `code=${rErr?.code}`);
  check('S5 rate limit: B bucket was NOT polluted by the late A response', getRateLimitState().remaining === null, JSON.stringify(getRateLimitState()));
  setAuthSessionId(idA);
  check('S5 rate limit: switching back to A restores A readings (5, not 42)', getRateLimitState().remaining === 5, JSON.stringify(getRateLimitState()));
  // (c) Seen SHAs: a list landing after a switch stores nothing.
  setCacheOwnerId(111);
  setAuthSessionId(newAuthSessionId()); // A
  globalThis.fetch = async () => { await sleep(100); return ok(200, [{ type: 'file', path: 'a.txt', sha: 'sha-A', size: 1 }]); };
  const pL = listContents(T, 'o/a', '', 'main');
  await sleep(50);
  setCacheOwnerId(222);
  setAuthSessionId(newAuthSessionId()); // B
  let lErr = null;
  try { await pL; } catch (e) { lErr = e; }
  check('S5 seen SHAs: the list landing after a switch rejects with session_changed', lErr?.code === 'session_changed', `code=${lErr?.code}`);
  check('S5 seen SHAs: B scope holds NO SHAs from the A read', (await getSeenShas('o/a', 'main')).size === 0);
  setCacheOwnerId(111);
  check('S5 seen SHAs: A scope ALSO holds nothing (never stored)', (await getSeenShas('o/a', 'main')).size === 0);
  setAuthSessionId(newAuthSessionId());
  globalThis.fetch = async () => ok(200, [{ type: 'file', path: 'a.txt', sha: 'sha-A', size: 1 }]);
  await listContents(T, 'o/a', '', 'main');
  check('S5 seen SHAs: without a switch the SHAs ARE stored', (await getSeenShas('o/a', 'main')).get('a.txt')?.has('sha-A') === true);
  setCacheOwnerId(null);
}

// --- S6: unified 403 handling -------------------------------------------
{
  // (a) A 403 GitHub names as a permissions denial fails FAST: no
  // 60s wait, no retry, no gate. (This is the deliberate change to
  // verify31 D4b, whose mock answers exactly this message.)
  setAuthSessionId(newAuthSessionId());
  let permCalls = 0;
  globalThis.fetch = async () => { permCalls += 1; return ok(403, { message: 'Resource not accessible by integration' }); };
  const tPerm = Date.now();
  let permErr = null;
  try {
    await withRetry(() => ghFetch(T, '/repos/x/git/blobs', { method: 'POST', body: '{}' }), { attempts: 3, baseDelayMs: 1, bare403FloorMs: 20 });
  } catch (e) { permErr = e; }
  const permMs = Date.now() - tPerm;
  check('S6 permission 403: fails FAST (1 attempt, no 60s wait)', permErr?.code === 'forbidden' && permCalls === 1 && permMs < 1000, `calls=${permCalls} ms=${permMs} code=${permErr?.code}`);
  check('S6 permission 403: the shared gate does NOT open', getWriteGateState().paused === false, JSON.stringify(getWriteGateState()));
  check('S6 isPermission403: names the denial from GitHub message', isPermission403({ status: 403, ghMessage: 'Resource not accessible by integration' }) === true);
  check('S6 isPermission403: a message-less 403 is NOT a permission denial', isPermission403({ status: 403 }) === false);
  check('S6 isPermission403: "must have push access" is a denial too', isPermission403({ status: 403, ghMessage: 'Must have push access to the repository' }) === true);
  // (b) A 403 GitHub names as a secondary limit OPENS the gate.
  globalThis.fetch = async () => ok(403, { message: 'You have triggered an abuse detection mechanism. Please wait a few minutes before you try again.' });
  let secErr = null;
  try { await ghFetch(T, '/repos/x/git/blobs', { method: 'POST', body: '{}' }); } catch (e) { secErr = e; }
  check('S6 secondary 403: the error is still forbidden', secErr?.code === 'forbidden', `code=${secErr?.code}`);
  check('S6 secondary 403: the SHARED gate opens (~60s floor)', getWriteGateState().paused === true && getWriteGateState().pausedMs > 30000, JSON.stringify(getWriteGateState()));
  check('S6 isSecondaryLimit403: names the abuse message', isSecondaryLimit403({ status: 403, ghMessage: 'You have triggered an abuse detection mechanism.' }) === true);
  check('S6 isSecondaryLimit403: names "API rate limit exceeded"', isSecondaryLimit403({ status: 403, ghMessage: 'API rate limit exceeded for user ID 1.' }) === true);
  check('S6 isSecondaryLimit403: a permissions message is NOT a limit', isSecondaryLimit403({ status: 403, ghMessage: 'Resource not accessible by integration' }) === false);
  setAuthSessionId(newAuthSessionId()); // clear the gate for the next section
  // (c) Bare 403 with FIVE concurrent writes: the first 403 opens
  // the gate and the other five send NOTHING while it is paused.
  let sent = 0;
  globalThis.fetch = async () => { sent += 1; return ok(403, {}); };
  const first = ghFetch(T, '/repos/x/git/blobs', { method: 'POST', body: '{}' }).catch((e) => e);
  for (let i = 0; i < 50 && !getWriteGateState().paused; i++) await sleep(20);
  check('S6 bare 403 x5: the first bare 403 opens the shared gate', getWriteGateState().paused === true, JSON.stringify(getWriteGateState()));
  const rest = Array.from({ length: 5 }, () => ghFetch(T, '/repos/x/git/blobs', { method: 'POST', body: '{}' }).catch((e) => e));
  await sleep(200);
  check('S6 bare 403 x5: five concurrent writes send NOTHING while the gate is paused', sent === 1, `sent=${sent}`);
  setAuthSessionId(newAuthSessionId()); // the switch releases the waiters
  const results = await Promise.all([first, ...rest]);
  check('S6 bare 403 x5: the first write failed with forbidden (its 403 already landed)', results[0]?.code === 'forbidden', `code=${results[0]?.code}`);
  check('S6 bare 403 x5: the five waiting writes die with session_changed (never sent)', results.slice(1).every((e) => e?.code === 'session_changed'), `codes=${results.slice(1).map((e) => e?.code).join(',')}`);
  // (d) A 403 WITH Retry-After still opens the gate (regression).
  setAuthSessionId(newAuthSessionId());
  globalThis.fetch = async () => ok(403, { message: 'rate limited' }, { 'Retry-After': '1' });
  try { await ghFetch(T, '/repos/x/git/blobs', { method: 'POST', body: '{}' }); } catch { /* expected */ }
  check('S6 Retry-After 403: the gate still opens (existing behaviour)', getWriteGateState().paused === true, JSON.stringify(getWriteGateState()));
  setAuthSessionId(newAuthSessionId()); // clear the gate for the next section
  // Source wiring: the gate opens for a bare 403 that is not a
  // permissions denial, and isTransientError exempts permissions.
  const ghSrc = readFileSync(`${PROJ}/src/github.js`, 'utf8');
  check('S6 wiring: noteWriteRateLimit opens the gate for a non-permission 403', ghSrc.includes("(e.status === 403 && !isPermission403(e))"));
  check('S6 wiring: isTransientError exempts permission 403s from the bare-403 retry', ghSrc.includes('if (isBare403(e) && !isPermission403(e) && attempt <= 1) return true;'));
}

// --- S7: 236-file concurrency run (measurement + behaviour) -------------
// The reviewer's full concurrency run: 236 files, default concurrency
// 5, NO 1s gap imposed (the speed rule stands). Behaviour + numbers.
{
  setAuthSessionId(newAuthSessionId());
  const REPO = 'tester3532/pub236';
  const mock = new MockPub(REPO, { blobLatencyMs: 2 });
  globalThis.fetch = mock.fetch.bind(mock);
  const N = 236;
  const files = Array.from({ length: N }, (_, i) => ({ target: `dir/file${String(i).padStart(3, '0')}.bin`, base64: '//4AAQ==', status: 'new', sha: null }));
  const t0 = Date.now();
  const results = await publishFilesBulk({ mode: 'real', token: T, repo: REPO, branch: 'main', message: 'Add 236 files via upload', files, demoTree: null, retryDelayMs: 1 });
  const totalMs = Date.now() - t0;
  const gaps = mock.blobStarts.slice(1).map((s, i) => s - mock.blobStarts[i]);
  const medianGap = gaps.length ? [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)] : 0;
  const sequentialMs = N * mock.blobLatencyMs;
  const oneSecondGapMs = (N - 1) * 1000 + sequentialMs;
  console.log(`MEASURE 236-file publish: ${N} binary blobs, blob latency ${mock.blobLatencyMs}ms, default concurrency 5`);
  console.log(`MEASURE total publish: ${totalMs}ms | blob POSTs: ${mock.blobPosts} | tree POSTs: ${mock.treePosts} (200-entry batches) | commits: ${mock.commitPosts} | ref moves: ${mock.patchAttempts}`);
  console.log(`MEASURE max concurrent blob POSTs: ${mock.maxInFlight} | median gap between blob sends: ${medianGap}ms`);
  console.log(`MEASURE projections: sequential (no overlap) ~= ${sequentialMs}ms | sequential + 1s gap ~= ${oneSecondGapMs}ms`);
  check('S7 236 files: every file lands in ONE commit + ONE ref move', results.length === N && results.every((r) => r.ok) && mock.commitPosts === 1 && mock.patchAttempts === 1, `ok=${results.filter((r) => r.ok).length}/${N} commits=${mock.commitPosts} patches=${mock.patchAttempts}`);
  check('S7 236 files: all 236 blob POSTs were sent', mock.blobPosts === N, `blobPosts=${mock.blobPosts}`);
  check('S7 236 files: trees are batched at the 200-entry cap (2 batches)', mock.treePosts === 2, `treePosts=${mock.treePosts}`);
  check('S7 236 files: blob POSTs ARE concurrent (max in flight 2..5)', mock.maxInFlight >= 2 && mock.maxInFlight <= 5, `maxInFlight=${mock.maxInFlight}`);
  check('S7 236 files: NO 1s gap between blob sends (median gap < 500ms)', medianGap < 500, `medianGap=${medianGap}ms`);
  check('S7 236 files: the whole publish is far faster than the 1s-gap projection', totalMs < oneSecondGapMs / 10, `totalMs=${totalMs} projection=${oneSecondGapMs}ms`);
}

console.log(`\nTEST3532: ${passes} PASS, ${failures} FAIL`);
if (failures) process.exitCode = 1;
