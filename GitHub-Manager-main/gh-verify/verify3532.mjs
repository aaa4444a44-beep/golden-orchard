// Round 35.3.2 headless verification — run: node verify3532.mjs
// Prerequisite: `npm run build` in github-manager/ first.
// Drives the built app against a STRICT mock GitHub for the round-35.3.2
// fixes (approved by the user 2026-12-03, "ابداي الجولة 35.3.2" — fix
// everything, no gap or error remains):
//  (V1) Same-repo queue isolation in the Upload Centre: TWO accounts
//      staging into the SAME repo + SAME branch + SAME path (the hole
//      the 35.3.1 tests and the live switch test never covered — they
//      only used different repos). The centre shows ONLY the
//      signed-in account's queue; the other account's file must be
//      nowhere on screen, and the tab badge counts only the visible
//      file.
//  (V2) Logout DURING a live publish: 10 binary files with every
//      blob POST delayed 2s; sign out (Account tab → Sign out) while
//      the blobs are in flight. The publish must abort: no new blob
//      sends after the logout, ZERO tree/commit/ref writes, and the
//      10 files stay staged for a retry after re-login.
//  (V3) Low-queue drain in the live app: open a repo with 10 files
//      (10 per-row commit-detail requests, low priority, 400ms each);
//      log out while they drain. No row request may fire after the
//      logout — the pending jobs are rejected, the running one is
//      aborted — and the app still works after re-login.
// The remaining review cases are node-covered in test3532 (S1c the
// PATCH-lost-response verify, S4f deleteRepo during a switch, S6d the
// bare-403 gate with five concurrent writes, S5e the stale GET).
// Mocked GitHub only: no network, no real token, no Heroku.
// Ports: this file serves the app on 3016 (verify3531 uses 3015).
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { chromiumLaunchOptions, projectDir } from './paths.mjs';

const BASE = 'http://localhost:3016';
const PROJ = projectDir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonOk = (d, extraHeaders = {}) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(d), headers: extraHeaders });
const jsonErr = (s, msg = 'Not Found') => ({ status: s, contentType: 'application/json', body: JSON.stringify({ message: msg }) });
const NOW = Date.now();
const b64 = (s) => Buffer.from(s).toString('base64');
const mockUser = { login: 'tester', id: 1, avatar_url: '', html_url: 'https://github.com/tester' };
const mk = (id, name, lang, size, mins) => ({ id, full_name: 'tester/' + name, name, default_branch: 'main', private: true, description: '', language: lang, size, updated_at: new Date(NOW - mins * 60000).toISOString(), owner: { login: 'tester', avatar_url: '' }, stargazers_count: 0, forks_count: 0, html_url: 'https://github.com/tester/' + name });
const commitAt = (minsAgo, msg) => [{ sha: `c${minsAgo}`, commit: { message: msg, author: { name: 'tester', date: new Date(Date.now() - minsAgo * 60000).toISOString() } }, author: { login: 'tester' } }];
const gitSha = (text) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');

const server = spawn('node', ['server.js'], { cwd: PROJ, env: { ...process.env, PORT: '3016' }, stdio: 'ignore' });
async function waitServer() {
  for (let i = 0; i < 30; i++) { try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return; } catch {} await sleep(500); }
  throw new Error('no server');
}
await waitServer();

let pass = 0; let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass += 1; console.log(`PASS ${name} ${detail}`); }
  else { fail += 1; console.log(`FAIL ${name} ${detail}`); }
}

// --- Mock GitHub (copied from verify3531, plus rowDelayMs and
// abort-safe blob/row handlers: a request the page aborts mid-flight
// must not crash the route handler) ----------------------------------
function repoState(files) {
  return {
    head: 'head-1',
    headDev: 'head-dev-1',
    files: files.map((f) => ({ path: f.path, text: f.text })),
    blobs: {}, blobSeq: 0, treeSeq: 0, commitSeq: 0,
    contentsDelayMs: 0, readmeDelayMs: 0,
    failBlobWith: null,
    failBlob429Once: false,
    branchTreeShas: null,
    headTreeShas: null,
    refDelayMs: 0,
    refFail: null,
    failContentsOnce: false,
    truncateRecursive: false,
    truncateSubtree: false,
    hasSubdir: false,
    refFail404: false,
    failContents: false,
    rowMins: null,
    rowDelayMs: 0,
    blobPlan: null,
    blobSendLog: [],
  };
}
const etagFor = (st, branch) => `"e-${branch === 'dev' ? st.headDev : st.head}"`;
function treeEntries(st, shas) {
  return st.files.map((f) => ({ path: f.path, type: 'blob', mode: '100644', sha: (shas && shas[f.path]) || gitSha(f.text), size: f.text.length }));
}
function rootEntries(st) {
  const roots = new Map();
  for (const f of st.files) {
    const [top, ...rest] = f.path.split('/');
    if (rest.length === 0) roots.set(top, { name: top, path: top, type: 'file', size: f.text.length, sha: gitSha(f.text) });
    else if (!roots.has(top)) roots.set(top, { name: top, path: top, type: 'dir', size: 0, sha: 'subtree-sha' });
  }
  return [...roots.values()].sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
}
function dirEntries(st, dir) {
  return st.files.filter((f) => f.path.startsWith(dir + '/') && !f.path.slice(dir.length + 1).includes('/'))
    .map((f) => ({ name: f.path.slice(dir.length + 1), path: f.path, type: 'file', size: f.text.length, sha: gitSha(f.text) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
function applyTree(st, body) {
  for (const e of body.tree || []) {
    if (e.sha === null) { st.files = st.files.filter((f) => f.path !== e.path); continue; }
    let text = null;
    if (typeof e.content === 'string') text = e.content;
    else if (e.sha && st.blobs[e.sha] != null) text = Buffer.from(st.blobs[e.sha], 'base64').toString('utf8');
    if (text == null) continue;
    const i = st.files.findIndex((f) => f.path === e.path);
    if (i >= 0) st.files[i].text = text; else st.files.push({ path: e.path, text });
  }
}
function mockGitHub(page, repos, counters) {
  return page.route('**/api.github.com/**', async (route) => {
    const u = new URL(route.request().url()); const p = u.pathname; const m = route.request().method();
    const mRepo = p.match(/^\/repos\/([^/]+\/[^/]+)/);
    const full = mRepo ? mRepo[1] : null;
    const st = full ? repos[full] : null;
    const c = full ? (counters[full] ||= { refGets: 0, devRefGets: 0, ref304: 0, conditionalGets: 0, treeGets: 0, contentsGets: 0, blobPosts: 0, treePosts: 0, commitPosts: 0, patchAttempts: 0, commitsLatest: 0, commitsRow: 0, contentsPuts: 0, treeBodies: [] }) : null;
    if (p === '/user') return route.fulfill(jsonOk(mockUser));
    if (p === '/user/repos') return route.fulfill(jsonOk(Object.keys(repos).map((f, i) => mk(i + 1, f.split('/')[1], null, 0, 57))));
    if (st && p === `/repos/${full}` && m === 'GET') return route.fulfill(jsonOk(mk(1, full.split('/')[1], null, 0, 57)));
    if (st && p === `/repos/${full}/branches` && m === 'GET') return route.fulfill(jsonOk([{ name: 'main' }, { name: 'dev' }]));
    if (st && p === `/repos/${full}/tags` && m === 'GET') return route.fulfill(jsonOk([]));
    const mRefMatch = st && p.match(new RegExp(`^/repos/${full.replace('/', '\\/')}/git/ref/heads/(.+)$`));
    const mRef = mRefMatch && m === 'GET';
    if (mRef) {
      const branch = decodeURIComponent(mRefMatch[1]);
      c.refGets += 1;
      if (branch === 'dev') c.devRefGets += 1;
      try {
        if (branch === 'main' && st.refDelayMs > 0) await sleep(st.refDelayMs);
        if (st.refFail?.once) {
          st.refFail.once = false;
          const resetAt = Math.floor(Date.now() / 1000) + st.refFail.resetInSec;
          return await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ message: 'API rate limit exceeded' }), headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(resetAt), 'Access-Control-Expose-Headers': 'ETag, X-RateLimit-Remaining, X-RateLimit-Reset' } });
        }
        if (st.refFail404) return await route.fulfill(jsonErr(404, 'Not Found'));
        const head = branch === 'dev' ? st.headDev : st.head;
        const inm = route.request().headers()['if-none-match'];
        if (inm) c.conditionalGets += 1;
        if (inm && inm === etagFor(st, branch)) { c.ref304 += 1; return await route.fulfill({ status: 304, headers: { ETag: etagFor(st, branch), 'Access-Control-Expose-Headers': 'ETag, X-RateLimit-Remaining, X-RateLimit-Reset' } }); }
        return await route.fulfill(jsonOk({ object: { sha: head } }, { ETag: etagFor(st, branch), 'Access-Control-Expose-Headers': 'ETag, X-RateLimit-Remaining, X-RateLimit-Reset' }));
      } catch {
        return;
      }
    }
    if (st && p.startsWith(`/repos/${full}/git/commits/`)) return route.fulfill(jsonOk({ tree: { sha: 'tree-' + st.head } }));
    if (st && p.includes('/git/trees/') && u.searchParams.get('recursive') === '1') {
      c.treeGets += 1;
      const seg = decodeURIComponent(p.split('/git/trees/')[1]);
      if (seg === 'subtree-sha') {
        const sub = [{ path: 'nested.txt', type: 'blob', mode: '100644', sha: gitSha('nested\n'), size: 7 }];
        return route.fulfill(jsonOk({ tree: sub, truncated: !!st.truncateSubtree }));
      }
      if (st.truncateRecursive) return route.fulfill(jsonOk({ tree: treeEntries(st, st.branchTreeShas), truncated: true }));
      if (seg === 'main' || seg === '') return route.fulfill(jsonOk({ tree: treeEntries(st, st.branchTreeShas), truncated: false }));
      if (seg === st.head) return route.fulfill(jsonOk({ tree: treeEntries(st, st.headTreeShas), truncated: false }));
      return route.fulfill(jsonErr(404));
    }
    if (st && p.includes('/git/trees/') && !u.searchParams.get('recursive')) {
      const seg = decodeURIComponent(p.split('/git/trees/')[1]);
      if (seg === 'subtree-sha') {
        const sub = [{ path: 'nested.txt', type: 'blob', mode: '100644', sha: gitSha('nested\n'), size: 7 }];
        return route.fulfill(jsonOk({ tree: sub, truncated: false }));
      }
      const top = [];
      for (const f of st.files) {
        if (!f.path.includes('/')) top.push({ path: f.path, type: 'blob', mode: '100644', sha: gitSha(f.text), size: f.text.length });
      }
      if (st.hasSubdir) top.push({ path: 'sub', type: 'tree', mode: '040000', sha: 'subtree-sha' });
      return route.fulfill(jsonOk({ tree: top, truncated: false }));
    }
    if (st && p.includes('/commits') && m === 'GET') {
      if (u.searchParams.get('path')) {
        c.commitsRow += 1;
        const mins = st.rowMins?.[u.searchParams.get('path')] ?? 3;
        try {
          if (st.rowDelayMs > 0) await sleep(st.rowDelayMs);
          return await route.fulfill(jsonOk(commitAt(mins, 'Update file')));
        } catch { return; }
      }
      c.commitsLatest += 1;
      return route.fulfill(jsonOk(commitAt(0, 'Add files via upload'), { Link: '<https://api.github.com/repos/x/commits?per_page=1&page=2>; rel="next", <https://api.github.com/repos/x/commits?per_page=1&page=7>; rel="last"' }));
    }
    if (st && p.startsWith(`/repos/${full}/contents`) && m === 'GET') {
      c.contentsGets += 1;
      if (st.failContents) return route.fulfill(jsonErr(500, 'Server Error'));
      const target = decodeURIComponent(p.replace(`/repos/${full}/contents`, '').replace(/^\//, ''));
      const delay = target.toLowerCase() === 'readme.md' ? st.readmeDelayMs : st.contentsDelayMs;
      if (delay > 0) await sleep(delay);
      if (!target && st.failContentsOnce) { st.failContentsOnce = false; return route.fulfill(jsonErr(500, 'Server Error')); }
      if (!target) return route.fulfill(jsonOk(rootEntries(st)));
      const entries = dirEntries(st, target);
      if (entries.length) return route.fulfill(jsonOk(entries));
      const f = st.files.find((x) => x.path === target);
      if (!f) return route.fulfill(jsonErr(404));
      return route.fulfill(jsonOk({ name: f.path.split('/').pop(), path: f.path, type: 'file', size: f.text.length, sha: gitSha(f.text), content: b64(f.text), encoding: 'base64' }));
    }
    if (st && p.endsWith('/git/blobs') && m === 'POST') {
      c.blobPosts += 1;
      const body = JSON.parse(route.request().postData() || '{}');
      st.blobSendLog.push({ t: Date.now(), b64: body.content || '' });
      try {
        const plan = st.blobPlan && st.blobPlan[c.blobPosts - 1];
        if (plan) {
          if (plan.delayMs > 0) await sleep(plan.delayMs);
          if (plan.status !== 201) {
            return await route.fulfill({ status: plan.status, contentType: 'application/json', body: JSON.stringify({ message: 'API rate limit exceeded' }), headers: { 'Retry-After': String(plan.retryAfter || 1), 'Access-Control-Expose-Headers': 'ETag, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After' } });
          }
        }
        if (st.failBlob429Once) {
          st.failBlob429Once = false;
          return await route.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ message: 'API rate limit exceeded' }), headers: { 'Retry-After': '1', 'Access-Control-Expose-Headers': 'ETag, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After' } });
        }
        if (st.failBlobWith && Buffer.from(body.content || '', 'base64').toString('utf8').includes(st.failBlobWith)) {
          return await route.fulfill(jsonErr(500, 'Internal Server Error'));
        }
        const sha = `blob-${++st.blobSeq}`;
        st.blobs[sha] = body.content || '';
        return await route.fulfill(jsonOk({ sha }));
      } catch {
        // The page aborted the request (logout mid-publish): the
        // fulfill goes nowhere — swallow, do not crash the handler.
        return;
      }
    }
    if (st && p.endsWith('/git/trees') && m === 'POST') {
      c.treePosts += 1;
      const body = JSON.parse(route.request().postData() || '{}');
      c.treeBodies.push(body);
      return route.fulfill(jsonOk({ sha: `treesha-${++st.treeSeq}` }));
    }
    if (st && p.endsWith('/git/commits') && m === 'POST') {
      c.commitPosts += 1;
      return route.fulfill(jsonOk({ sha: `commitsha-${++st.commitSeq}` }));
    }
    if (st && p.includes('/git/refs/heads/') && m === 'PATCH') {
      c.patchAttempts += 1;
      const body = JSON.parse(route.request().postData() || '{}');
      applyTree(st, c.treeBodies[c.treeBodies.length - 1] || { tree: [] });
      st.head = body.sha || `head-${c.patchAttempts + 1}`;
      return route.fulfill(jsonOk({ object: { sha: st.head } }));
    }
    if (st && p.endsWith('/git/refs') && m === 'POST') return route.fulfill(jsonOk({ object: { sha: 'commitsha' } }));
    if (st && p.startsWith(`/repos/${full}/contents/`) && m === 'PUT') {
      c.contentsPuts += 1;
      const body = JSON.parse(route.request().postData() || '{}');
      const target = decodeURIComponent(p.replace(`/repos/${full}/contents/`, ''));
      const text = Buffer.from(body.content || '', 'base64').toString('utf8');
      const i = st.files.findIndex((f) => f.path === target);
      if (i >= 0) st.files[i].text = text; else st.files.push({ path: target, text });
      return route.fulfill(jsonOk({ commit: { sha: 'seedcommit' } }));
    }
    return route.fulfill(jsonErr(404));
  });
}

async function seedPage(page, lang, queues) {
  await page.addInitScript(({ l, q }) => {
    localStorage.setItem('ghm.prefs.v1', JSON.stringify({ lang: l, themeMode: 'light', accent: 'blue', tabSize: 4, mdMono: false }));
    localStorage.setItem('ghm.auth.v1', JSON.stringify({ token: 'test-token' }));
    sessionStorage.setItem('gm_place_v1', JSON.stringify({ mode: 'app', view: 'home' }));
    if (q) localStorage.setItem('gm_pending_v1', JSON.stringify({ version: 1, queues: q }));
  }, { l: lang, q: queues || null });
}
async function openRepo(page, name) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  await page.locator('.repo-card', { hasText: name }).first().click();
  await page.waitForSelector('.gh-table', { timeout: 15000 });
  await sleep(500);
}
async function stageFiles(page, STR, files) {
  await page.locator('.fab').click();
  await sleep(300);
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 20000 }).catch(async (e) => { console.log('stageFiles: filechooser timed out — sheet buttons:', await page.locator('.menu-list button').allInnerTexts().catch(() => [])); throw e; }),
    page.getByRole('button', { name: STR.uploadFiles }).click(),
  ]);
  await chooser.setFiles(files);
  await page.waitForSelector('.upload-centre', { timeout: 15000 });
  await sleep(600);
  let enabled = false;
  for (let i = 0; i < 20; i++) {
    enabled = await page.getByRole('button', { name: STR.confirmPublish }).isEnabled().catch(() => false);
    if (enabled) break;
    await sleep(250);
  }
  return enabled;
}
async function waitJobStatus(page, cls, timeoutMs = 30000) {
  for (let i = 0; i < timeoutMs / 250; i++) {
    if ((await page.locator(`.job-status.${cls}`).count()) > 0) return true;
    await sleep(250);
  }
  return false;
}
// Sign out through the real UI: Account tab → Sign out button.
async function signOut(page, STR) {
  await page.locator('nav.tabbar button', { hasText: STR.account }).click();
  await page.waitForSelector('.btn-danger-block', { timeout: 10000 });
  await page.locator('.btn-danger-block').click();
  await page.waitForSelector('input[placeholder*="ghp_"]', { timeout: 10000 });
}
// Re-login after a logout: the seed script re-applies the token on
// every navigation (addInitScript), so a reload signs back in.
async function relogin(page) {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
}

const browser = await chromium.launch(chromiumLaunchOptions());
const STR = (await import('../github-manager/src/i18n.js')).STR.en;

// --- Scenario V1: two accounts, SAME repo + SAME branch + SAME path ---
{
  const queues = [
    { dest: { repo: 'tester/repo-a', branch: 'main', basePath: '', owner: 'tester', repoName: 'repo-a', ownerId: 1 }, files: [{ name: 'a-shared.txt', base64: b64('hello A\n'), status: 'new', sha: null }], status: 'staged', errors: null },
    { dest: { repo: 'tester/repo-a', branch: 'main', basePath: '', owner: 'tester', repoName: 'repo-a', ownerId: 222 }, files: [{ name: 'b-shared.txt', base64: b64('hello B\n'), status: 'new', sha: null }], status: 'staged', errors: null },
  ];
  const st = repoState([{ path: 'README.md', text: '# repo-a\n' }]);
  const repos = { 'tester/repo-a': st };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en', queues);
  await mockGitHub(page, repos, counters);
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.repo-card', { timeout: 15000 });
  const badge = await page.locator('.tab-badge').innerText().catch(() => '');
  check('V1 badge: counts ONLY the signed-in account file (1, not 2)', badge.trim() === '1', `badge=${badge}`);
  await page.locator('.tab-badge').click();
  await page.waitForSelector('.upload-centre', { timeout: 15000 });
  await sleep(800);
  const pills = await page.locator('.uc-queue').allInnerTexts();
  // TEST BUG fixed in-round (not an app bug): the switcher only
  // renders when MORE THAN ONE queue is visible
  // (UploadCentre.jsx: `queues.length > 1 && ...` — "A single
  // queue shows nothing extra"). With two queues STORED but only
  // A's visible, the correct rendering is NO switcher at all —
  // which is itself the isolation proof: the UI cannot even offer
  // the other account's queue to switch to.
  check('V1 switcher: NO queue switcher renders (only ONE queue is visible to this account)', pills.length === 0, `pills=${JSON.stringify(pills)}`);
  const rows = await page.locator('.uc-list .uc-row').count();
  check('V1 review: the single visible queue holds exactly ONE file (the signed-in account one)', rows === 1, `rows=${rows}`);
  const bodyText = await page.locator('body').innerText();
  check('V1 review: the signed-in account file is shown', bodyText.includes('a-shared.txt'), 'a-shared.txt missing');
  check('V1 hidden: the OTHER account file (same repo, same path) is NOWHERE on screen', !bodyText.includes('b-shared.txt'), 'b-shared.txt leaked onto the screen');
  await ctx.close();
}

// --- Scenario V2: logout DURING a live publish -------------------------
{
  const BIN_DIR = '/tmp/v3532-bins';
  mkdirSync(BIN_DIR, { recursive: true });
  const binPaths = [];
  for (let i = 0; i < 10; i++) {
    const p = `${BIN_DIR}/vbin-${i}.bin`;
    writeFileSync(p, Buffer.from([0x00, 0xff, 0xfe, i, 0x80, 0x81, 0x90 + i]));
    binPaths.push(p);
  }
  const st = repoState([{ path: 'README.md', text: '# test-3532\n' }]);
  // Every blob POST is delayed 2s, so the publish is still in its
  // blob phase when the user signs out (~0.5s after Confirm).
  st.blobPlan = Array.from({ length: 10 }, () => ({ status: 201, delayMs: 2000 }));
  const repos = { 'tester/test-3532': st };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-3532');
  const enabled = await stageFiles(page, STR, binPaths);
  check('V2 stage: all 10 binary files are ready to publish', enabled);
  await page.getByRole('button', { name: STR.confirmPublish }).click();
  await sleep(400); // the publish is in its blob phase (5 blobs in flight, 2s each)
  const blobsBeforeLogout = counters['tester/test-3532'].blobPosts;
  await signOut(page, STR);
  check('V2 logout: the app shows the login screen after sign-out', (await page.locator('input[placeholder*="ghp_"]').count()) === 1);
  await sleep(1000); // long enough for any un-aborted work to send
  const c = counters['tester/test-3532'];
  check('V2 abort: only the first blob pool was sent (5), nothing after the logout', c.blobPosts === 5 && st.blobSendLog.length === 5, `blobPosts=${c.blobPosts} sendLog=${st.blobSendLog.length} beforeLogout=${blobsBeforeLogout}`);
  check('V2 abort: ZERO tree/commit/ref writes after the logout', c.treePosts === 0 && c.commitPosts === 0 && c.patchAttempts === 0, `trees=${c.treePosts} commits=${c.commitPosts} patches=${c.patchAttempts}`);
  check('V2 abort: NOTHING landed in the mock repo', repos['tester/test-3532'].files.filter((f) => f.path.startsWith('vbin-')).length === 0, `landed=${repos['tester/test-3532'].files.filter((f) => f.path.startsWith('vbin-')).length}`);
  // Re-login: the 10 files are still staged (the aborted operation
  // left them staged, never published, never cleared).
  await relogin(page);
  const badge = await page.locator('.tab-badge').innerText().catch(() => '');
  check('V2 staged: after re-login the badge counts the 10 staged files again', badge.trim() === '10', `badge=${badge}`);
  await page.locator('.tab-badge').click();
  await page.waitForSelector('.upload-centre', { timeout: 15000 });
  await sleep(800);
  const bodyText = await page.locator('body').innerText();
  check('V2 staged: all 10 files are still in the review after re-login', bodyText.includes('vbin-0.bin') && bodyText.includes('vbin-9.bin'), 'staged files missing after re-login');
  await ctx.close();
}

// --- Scenario V3: account switch with LOW-queue jobs pending -----------
{
  const files = Array.from({ length: 10 }, (_, i) => ({ path: `row${i}.txt`, text: `row ${i}\n` }));
  const st = repoState(files);
  st.rowDelayMs = 400; // each per-row commit read takes 400ms; the low queue drains one at a time
  const repos = { 'tester/test-3532-low': st };
  const counters = {};
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await seedPage(page, 'en');
  await mockGitHub(page, repos, counters);
  await openRepo(page, 'test-3532-low');
  await sleep(800); // the low queue has started draining (a row or two in)
  const c = counters['tester/test-3532-low'];
  check('V3 drain: row requests were flowing before the logout', c.commitsRow >= 1, `commitsRow=${c.commitsRow}`);
  await signOut(page, STR);
  const atLogout = c.commitsRow;
  await sleep(2000); // long enough for the queued rows to have fired if they were not drained
  check('V3 drain: NO row request fires after the logout (pending jobs rejected, running one aborted)', c.commitsRow === atLogout, `atLogout=${atLogout} after2s=${c.commitsRow}`);
  check('V3 drain: the queue did NOT run to completion under the new session', c.commitsRow < 10, `commitsRow=${c.commitsRow}`);
  await relogin(page);
  check('V3 drain: the app still works after re-login (repo list loads)', (await page.locator('.repo-card').count()) >= 1);
  await ctx.close();
}

// --- Bundle checks ---
{
  const assets = readdirSync(`${PROJ}/dist/assets`).filter((f) => f.endsWith('.js'));
  const bundle = assets.map((f) => readFileSync(`${PROJ}/dist/assets/${f}`, 'utf8')).join('\n');
  check('bundle is the 35.3.2 build (APP_VERSION literal present)', bundle.includes('35.3.2'));
  check('bundle carries the session_changed abort code', bundle.includes('session_changed'));
  check('bundle carries the session-cancel message', bundle.includes('Write cancelled: the account changed'));
  check('bundle carries the per-request session context (ghMessage)', bundle.includes('ghMessage'));
  check('bundle classifies 403s from GitHub message (permissions regex)', bundle.includes('resource not accessible by integration'));
  check('bundle does NOT contain the deleted suppressor (suppressNextChange)', !bundle.includes('suppressNextChange'));
  check('bundle is the current build (single JS asset)', assets.length === 1, assets.join(','));
}

console.log(`\nVERIFY3532: ${pass} PASS, ${fail} FAIL`);
await browser.close();
server.kill();
process.exit(fail ? 1 : 0);
