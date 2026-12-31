import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright-core';

const DIST_DIR = path.resolve(process.cwd(), 'dist');
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

function findChrome() {
  for (const p of CHROME_CANDIDATES) {
    if (p && fs.existsSync(p)) return p;
  }
  return undefined;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function makeFixturePayload(nowMs, phase) {
  const iso = (hoursAgo) => new Date(nowMs - hoursAgo * 3_600_000).toISOString();
  const baseConfig = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'data/config.json'), 'utf-8'));
  const baseStatus = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'data/status.json'), 'utf-8'));

  const sharedUrl = 'https://boards.greenhouse.io/controlco/jobs/shared-portal-1';
  const makeJob = (opts) => ({
    id: opts.id,
    alt_ids: opts.alt_ids || [],
    role_key: opts.role_key,
    title: opts.title,
    company: opts.company,
    location: opts.location || 'Remote · India',
    locations: opts.locations || [opts.location || 'Remote · India'],
    cities: opts.cities || ['India'],
    is_remote_flag: true,
    remote_type: 'remote_india',
    remote_label: 'Remote · India',
    is_remote: true,
    employer_id: null,
    category: 'F',
    tier: 'F1',
    primary_vertical: 'retail_consumer',
    verticals: ['retail_consumer'],
    description: opts.description || 'Lead retail credit risk analytics using SAS, SQL, Python, and Excel.',
    excerpt: opts.description || 'Lead retail credit risk analytics using SAS, SQL, Python, and Excel.',
    desc_chars: 120,
    posted_at: opts.posted_at,
    original_posted_at: opts.original_posted_at || opts.posted_at,
    precision: 'hour',
    posted_source: 'greenhouse',
    posted_text: 'Today',
    first_seen: opts.posted_at,
    last_seen: iso(0.5),
    in_latest_scan: true,
    platforms: ['greenhouse'],
    reposted: Boolean(opts.reposted),
    sources: [{ platform: 'greenhouse', job_id: opts.job_id || opts.id, url: opts.url, via: ['ats'], posted_at: opts.posted_at }],
    apply_url: opts.url,
    applicants_n: 10,
    applicants_text: '10 applicants',
    closed: false,
    excluded: null,
    band: opts.score >= 85 ? 'Tier 1' : 'Tier 2',
    matched: {
      priority_tools: ['SAS', 'SQL', 'Python'],
      secondary_tools: [],
      core: ['Credit risk', 'Scorecards'],
      techniques: ['Vintage / roll-rate'],
    },
    score: {
      total: opts.score,
      base: opts.score - 4,
      cap: 100,
      role: 30,
      tools: 22,
      domain: 10,
      employer: 11,
      seniority: 8,
      remote: 5,
      fresh: 4,
      role_class: 'Core Credit Risk Analytics title',
      seniority_label: 'Senior Manager / Lead',
      title_only: false,
      tool_points: { SAS: 10, SQL: 7, Python: 5, Excel: 0, 'Power BI': 0, AWS: 0 },
    },
  });

  // On phase 2 (simulating a new scan), skipped jobs get brand-new IDs!
  const jobs = [
    // Job 1: Skipped via Top-10 quick Skip; phase 2 changes id, matched via role_key
    makeJob({
      id: phase === 1 ? 'top10-v1' : 'top10-v2-changed-id',
      role_key: 'experian|senior credit risk manager',
      title: 'Senior Credit Risk Manager',
      company: 'Experian',
      posted_at: iso(2),
      score: 94,
      url: phase === 1
        ? 'https://boards.greenhouse.io/experian/jobs/101?utm_source=scan1'
        : 'https://boards.greenhouse.io/experian/jobs/999?utm_source=scan2',
    }),
    // Job 2: Skipped via table dropdown; phase 2 changes id, matched via alt_ids
    makeJob({
      id: phase === 1 ? 'drop-v1' : 'drop-v2-changed-id',
      alt_ids: phase === 2 ? ['drop-v1'] : [],
      role_key: phase === 1 ? 'fico|credit scorecard lead v1' : 'fico|credit scorecard lead v2',
      title: phase === 1 ? 'Credit Scorecard Lead' : 'Credit Scorecard Lead (Renamed)',
      company: 'FICO',
      posted_at: iso(4),
      score: 91,
      url: 'https://boards.greenhouse.io/fico/jobs/202',
    }),
    // Job 3: Skipped via table dropdown; phase 2 changes id AND role_key, matched via normalized URL
    makeJob({
      id: phase === 1 ? 'url-v1' : 'url-v2-changed-id',
      role_key: phase === 1 ? 'equifax|ifrs 9 analyst v1' : 'equifax|ifrs 9 analyst v2',
      title: phase === 1 ? 'IFRS 9 Analytics Specialist' : 'IFRS 9 Specialist',
      company: 'Equifax',
      posted_at: iso(6),
      score: 88,
      url: phase === 1
        ? 'https://boards.greenhouse.io/equifax/jobs/303?utm_campaign=alpha&trk=1'
        : 'https://boards.greenhouse.io/equifax/jobs/303?utm_campaign=beta&refId=2',
    }),
    // Job 4: Shared-URL neighbor of Job 5 (must NEVER be hidden when Job 5 is skipped)
    makeJob({
      id: 'shared-keep',
      role_key: 'controlco|credit policy analyst keep',
      title: 'Credit Policy Analyst Keep',
      company: 'ControlCo',
      posted_at: iso(8),
      score: 82,
      url: sharedUrl,
    }),
    // Job 5: Multi-city active job (must stay visible)
    makeJob({
      id: 'multicity-active',
      role_key: 'transunion|portfolio risk lead',
      title: 'Portfolio Risk Lead',
      company: 'TransUnion',
      posted_at: iso(10),
      score: 86,
      cities: ['Bengaluru, India', 'Mumbai, India', 'Pune, India'],
      locations: ['Remote · Bengaluru, India', 'Remote · Mumbai, India', 'Remote · Pune, India'],
      url: 'https://boards.greenhouse.io/transunion/jobs/505',
    }),
    // Job 6: Reposted role (hidden by default hideReposts: true)
    makeJob({
      id: 'repost-role',
      role_key: 'barclays|vintage analytics manager',
      title: 'Vintage Analytics Manager',
      company: 'Barclays',
      posted_at: iso(1),
      original_posted_at: iso(480),
      reposted: true,
      score: 96,
      url: 'https://boards.greenhouse.io/barclays/jobs/606',
    }),
    // Job 7: Shared-URL skipped job to verify sharedUrls never cross-contaminate Job 4
    makeJob({
      id: 'shared-skip',
      role_key: 'controlco|credit policy analyst skip',
      title: 'Credit Policy Analyst Skip',
      company: 'ControlCo',
      posted_at: iso(12),
      score: 79,
      url: sharedUrl,
    }),
  ];

  return {
    config: baseConfig,
    status: {
      ...baseStatus,
      funnel: {
        ...baseStatus.funnel,
        qualified_total: jobs.length,
        qualified_primary: jobs.length,
        qualified_secondary: jobs.length,
      },
    },
    jobs,
    generated_at: iso(0.1),
    digest_markdown: '',
  };
}

async function run() {
  let phase = 1;
  const nowMs = Date.now();

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/api/bootstrap' || reqUrl.pathname === '/data/bootstrap.json') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(makeFixturePayload(nowMs, phase)));
      return;
    }
    if (reqUrl.pathname.startsWith('/api/')) {
      res.writeHead(404);
      res.end('{}');
      return;
    }
    let filePath = path.join(DIST_DIR, reqUrl.pathname === '/' ? 'index.html' : reqUrl.pathname);
    if (!filePath.startsWith(DIST_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(DIST_DIR, 'index.html');
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/`;

  const executablePath = findChrome();
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  try {
    const page = await browser.newPage();
    const consoleErrors = [];
    const pageErrors = [];
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
      console.error('PAGEERROR:', err.message);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
        console.error('CONSOLE ERROR:', msg.text());
      }
    });
    // Block external GitHub Actions polling so tests run strictly offline & deterministically
    await page.route('https://api.github.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '{"workflow_runs":[]}' })
    );

    await page.goto(baseUrl, { waitUntil: 'networkidle' });

    // 1. Default sort is Posted ↓ (Newest) and Hide reposts is checked
    const sortVal = await page.getByLabel('Sort roles').inputValue();
    assert.equal(sortVal, 'age', 'Default sort must be age (Posted ↓)');
    const hideRepostsBox = page.getByLabel('Hide reposts');
    assert.equal(await hideRepostsBox.isChecked(), true, 'Hide reposts must be checked by default');
    assert.equal(await page.locator('tbody tr').filter({ hasText: 'Vintage Analytics Manager' }).count(), 0);

    // 2. Uncheck Hide reposts -> Repost badge + original_posted_at tooltip visible, plus multi-city +2 badge
    await hideRepostsBox.uncheck();
    await page.waitForTimeout(100);
    const repostBadge = page.getByTestId('repost-badge').first();
    assert.equal(await repostBadge.isVisible(), true, 'Repost badge should be visible when Hide reposts is off');
    const repostTitle = await repostBadge.getAttribute('title');
    assert.ok(repostTitle && repostTitle.includes('Originally posted:'), `Expected original_posted_at tooltip, got: ${repostTitle}`);
    const multiCityBadge = page.getByTestId('multi-city-badge').first();
    assert.equal(await multiCityBadge.textContent(), '+2', 'Multi-city badge should show +2 for 3 cities');
    await hideRepostsBox.check();

    // Summary card sits on top and follows skips
    const summaryCard = page.getByTestId('summary-card');
    const freshCount = async () => Number(await summaryCard.locator('div > div').first().textContent());
    assert.match((await summaryCard.textContent()) || '', /Fresh roles, last 30h.*Verified fresh.*Tier 1.*Tier 2.*Target employers hiring.*LinkedIn queries answered/);
    const freshBefore = await freshCount();
    assert.ok(freshBefore > 0, `Summary card should count fresh roles, got: ${freshBefore}`);

    // 3. Quick Skip on Top-10 pick (Experian) hides it from Top-10, table, and KPIs
    const expTop10Row = page.locator('div').filter({ hasText: /^01.*Senior Credit Risk Manager/ }).first();
    await page.getByTestId('top10-skip-btn').first().click();
    await page.waitForTimeout(100);
    assert.equal(await page.locator('tbody tr').filter({ hasText: 'Senior Credit Risk Manager' }).count(), 0, 'Skipped Top-10 job must disappear from table');
    assert.equal(await freshCount(), freshBefore - 1, 'Skipping a fresh role must lower the summary card count');
    void expTop10Row;

    // 4. Dropdown Skip on FICO (alt_ids), Equifax (normalized URL), and ControlCo Skip (shared URL)
    await page.getByLabel('Track status for Credit Scorecard Lead').selectOption('skipped');
    await page.getByLabel('Track status for IFRS 9 Analytics Specialist').selectOption('skipped');
    await page.getByLabel('Track status for Credit Policy Analyst Skip').selectOption('skipped');
    await page.waitForTimeout(150);

    const hiddenSummary = await page.getByTestId('hidden-done-count').textContent();
    assert.ok(hiddenSummary && hiddenSummary.includes('4 applied/skipped hidden'), `Expected 4 hidden, got: ${hiddenSummary}`);
    assert.equal(await page.locator('tbody tr').filter({ hasText: 'Credit Policy Analyst Keep' }).count(), 1, 'Shared-URL neighbor must stay visible');

    // 5. Simulate a NEW SCAN where IDs change + reload page completely
    phase = 2;
    await page.reload({ waitUntil: 'networkidle' });

    assert.equal(await page.locator('tbody tr').filter({ hasText: 'Senior Credit Risk Manager' }).count(), 0, 'role_key skip must persist across ID change');
    assert.equal(await page.locator('tbody tr').filter({ hasText: 'Credit Scorecard Lead' }).count(), 0, 'alt_ids skip must persist across ID/title change');
    assert.equal(await page.locator('tbody tr').filter({ hasText: 'IFRS 9 Specialist' }).count(), 0, 'normalized URL skip must persist across ID/role_key change');
    assert.equal(await page.locator('tbody tr').filter({ hasText: 'Credit Policy Analyst Skip' }).count(), 0, 'skipped shared-URL job stays hidden');
    assert.equal(await page.locator('tbody tr').filter({ hasText: 'Credit Policy Analyst Keep' }).count(), 1, 'shared-URL control job MUST remain visible after reload');
    assert.equal(await page.locator('tbody tr').filter({ hasText: 'Portfolio Risk Lead' }).count(), 1, 'unskipped active job remains visible');

    // 6. Search + Clear filters MUST keep hideHandled: true (skipped jobs do NOT reappear!)
    await page.getByLabel('Search roles').fill('NoSuchRoleXYZ');
    await page.waitForTimeout(100);
    await page.getByRole('button', { name: 'Clear filters' }).first().click();
    await page.waitForTimeout(150);
    assert.equal(await page.getByLabel('Hide applied & skipped').isChecked(), true, 'Clear filters must preserve Hide applied & skipped');
    assert.equal(await page.locator('tbody tr').filter({ hasText: 'Senior Credit Risk Manager' }).count(), 0, 'Skipped role must NOT reappear after Clear filters');

    // 7. Restore skipped job ('Credit Policy Analyst Skip') from Skipped Log and confirm mark_fps cleaned
    const fpsBefore = await page.evaluate(() => JSON.parse(localStorage.getItem('rcra_mark_fps_v1') || '{}'));
    const skippedCountBefore = Object.values(fpsBefore).filter((v) => v === 'skipped').length;
    const rowsBefore = await page.locator('tbody tr').count();
    await page.getByRole('button', { name: /Skipped Log/ }).click();
    await page.waitForTimeout(100);
    const sharedSkipEntry = page.locator('div').filter({ hasText: 'Credit Policy Analyst Skip' }).filter({ has: page.getByRole('button', { name: 'Restore' }) }).last();
    await sharedSkipEntry.getByRole('button', { name: 'Restore' }).click();
    await page.waitForTimeout(150);
    const fpsAfter = await page.evaluate(() => JSON.parse(localStorage.getItem('rcra_mark_fps_v1') || '{}'));
    const skippedCountAfter = Object.values(fpsAfter).filter((v) => v === 'skipped').length;
    const rowsAfter = await page.locator('tbody tr').count();
    assert.ok(
      skippedCountAfter < skippedCountBefore,
      `Expected mark_fps skipped entries to decrease on Restore (${skippedCountBefore} -> ${skippedCountAfter})`
    );
    assert.equal(fpsAfter['id:shared-skip'], undefined, 'Restored job id must be removed from mark_fps');
    assert.equal(rowsAfter, rowsBefore + 1, `Expected restored job row to reappear (${rowsBefore} -> ${rowsAfter})`);

    // 8. Batch 1 — Boolean/field search + match highlighting
    await page.getByLabel('Search roles').fill('company:TransUnion -Experian');
    await page.waitForTimeout(100);
    assert.equal(await page.locator('tbody tr').count(), 1, 'Boolean field search company:TransUnion -Experian should match 1 row');
    assert.ok((await page.locator('tbody mark').count()) >= 1, 'Search match highlight <mark> should appear');
    await page.getByLabel('Search roles').fill('score:>=85');
    await page.waitForTimeout(100);
    assert.equal(await page.locator('tbody tr').count(), 1, 'Numeric search score:>=85 should match only TransUnion (86) among active unskipped rows');

    // 9. Batch 1 — Save Filter Preset, clear, reload, re-apply
    await page.getByTestId('presets-btn').click();
    await page.getByLabel('Preset name').fill('High Score TU');
    await page.getByTestId('save-preset-btn').click();
    await page.waitForTimeout(100);
    await page.getByRole('button', { name: 'Clear filters' }).first().click();
    await page.waitForTimeout(100);
    assert.ok((await page.locator('tbody tr').count()) >= 2, 'Clearing filters should broaden rows again');
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'High Score TU' }).click();
    await page.waitForTimeout(100);
    assert.equal(await page.locator('tbody tr').count(), 1, 'Reloaded saved preset must re-apply search filter');
    await page.getByRole('button', { name: 'Clear filters' }).first().click();
    await page.waitForTimeout(100);

    // 10. Batch 1 — More Filters (min score + multi-city)
    await page.getByTestId('more-filters-btn').click();
    await page.getByLabel('Multi-City Only').check();
    await page.waitForTimeout(100);
    assert.equal(await page.locator('tbody tr').filter({ hasText: 'Portfolio Risk Lead' }).count(), 1, 'Multi-City filter should retain TransUnion');
    assert.equal(await page.locator('tbody tr').filter({ hasText: 'Credit Policy Analyst Keep' }).count(), 0, 'Multi-City filter should hide single-city role');
    await page.getByLabel('Multi-City Only').uncheck();

    // 11. Batch 1 — Mute company & unmute
    await page.getByLabel('Mute company TransUnion').click();
    await page.waitForTimeout(100);
    assert.equal(await page.locator('tbody tr').filter({ hasText: 'Portfolio Risk Lead' }).count(), 0, 'Muted company must be hidden');
    const mutedCounter = await page.getByTestId('muted-hidden-count').textContent();
    assert.ok(mutedCounter && mutedCounter.includes('1 muted'), `Expected muted counter, got: ${mutedCounter}`);
    await page.getByTestId('unmute-company-transunion').click();
    await page.waitForTimeout(100);
    assert.equal(await page.locator('tbody tr').filter({ hasText: 'Portfolio Risk Lead' }).count(), 1, 'Unmuted company must reappear');
    await page.getByTestId('more-filters-btn').click();

    // 12. Batch 2 — Command Palette (Ctrl+K) & Shortcut Help modal
    await page.keyboard.press('Control+k');
    await page.waitForTimeout(100);
    assert.equal(await page.getByTestId('command-palette').isVisible(), true, 'Ctrl+K should open Command Palette');
    await page.getByLabel('Command palette search').fill('Shortcuts');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(100);
    assert.equal(await page.getByTestId('shortcut-help-modal').isVisible(), true, 'Command Palette action should open Shortcuts modal');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);

    // 13. Batch 2 — Keyboard j/x triage skip + Undo Toast restores row
    const beforeKeyCount = await page.locator('tbody tr').count();
    await page.keyboard.press('j');
    await page.waitForTimeout(60);
    assert.equal(await page.locator('tbody tr[data-focused="true"]').count(), 1, 'Pressing j should focus first row');
    await page.keyboard.press('x');
    await page.waitForTimeout(100);
    assert.equal(await page.locator('tbody tr').count(), beforeKeyCount - 1, 'Pressing x should skip focused row');
    assert.equal(await page.getByTestId('undo-toast').isVisible(), true, 'Undo toast should appear after skip');
    await page.getByTestId('toast-undo-btn').click();
    await page.waitForTimeout(120);
    assert.equal(await page.locator('tbody tr').count(), beforeKeyCount, 'Undo toast button should restore skipped row');

    // 14. Batch 2 — Pin role floats to top & persists across reload
    await page.locator('tbody').getByLabel('Pin Credit Policy Analyst Keep').click();
    await page.waitForTimeout(100);
    const firstRowText = await page.locator('tbody tr').first().textContent();
    assert.ok(firstRowText && firstRowText.includes('Credit Policy Analyst Keep'), 'Pinned role should float to top of table');
    await page.reload({ waitUntil: 'networkidle' });
    const firstRowReloaded = await page.locator('tbody tr').first().textContent();
    assert.ok(firstRowReloaded && firstRowReloaded.includes('Credit Policy Analyst Keep'), 'Pinned role should persist across reload');
    await page.locator('tbody').getByLabel('Unpin Credit Policy Analyst Keep').click();
    await page.waitForTimeout(80);

    // 15. Batch 2 — View Options (Card Grid, Compact density, toggle column)
    await page.getByTestId('view-options-btn').click();
    await page.getByTestId('density-compact-btn').click();
    await page.getByTestId('layout-cards-btn').click();
    await page.waitForTimeout(100);
    assert.equal(await page.getByTestId('cards-grid-view').isVisible(), true, 'Cards grid view should render');
    await page.getByTestId('layout-table-btn').click();
    await page.getByTestId('density-comfortable-btn').click();
    await page.getByTestId('view-options-btn').click();

    // 16. Batch 3 — RoleDrawer tabs (JD & Signals, Notes & Custom Tags, Similar Roles) + reload persistence
    await page.locator('tbody tr').filter({ hasText: 'Portfolio Risk Lead' }).getByRole('button', { name: 'Portfolio Risk Lead', exact: true }).click();
    await page.waitForTimeout(100);
    assert.equal(await page.getByTestId('role-drawer').isVisible(), true, 'RoleDrawer should open on title click');
    assert.equal(await page.getByTestId('similar-roles-list').isVisible(), true, 'Similar roles list should render inside Overview');
    await page.getByTestId('drawer-tab-jd').click();
    await page.waitForTimeout(60);
    assert.equal(await page.getByTestId('jd-mode-toggle').isVisible(), true, 'JD Excerpt/Full toggle should be visible');
    await page.getByTestId('drawer-tab-notes').click();
    await page.getByTestId('role-note-input').fill('Strong SAS match - follow up Tuesday');
    await page.getByTestId('save-note-btn').click();
    await page.getByTestId('add-custom-tag-input').fill('DreamRole');
    await page.getByTestId('add-custom-tag-btn').click();
    await page.waitForTimeout(100);
    await page.getByLabel('Close role details').click();
    await page.waitForTimeout(80);
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await page.getByTestId('note-indicator').first().isVisible(), true, 'Saved note indicator must persist across reload');
    assert.ok((await page.getByTestId('row-tag-chip').filter({ hasText: 'DreamRole' }).count()) >= 1, 'Custom tag chip must persist across reload');
    // Filter by custom tag
    await page.getByTestId('more-filters-btn').click();
    await page.getByLabel('Filter by tag').selectOption('DreamRole');
    await page.waitForTimeout(80);
    assert.equal(await page.locator('tbody tr').count(), 1, 'Tag filter should narrow to tagged role');
    await page.getByLabel('Filter by tag').selectOption('all');
    await page.getByTestId('more-filters-btn').click();

    // 17. Upfront-Info Cards & Table Upgrade + Profile Fit Modal
    assert.equal(await page.getByTestId('verify-roles').count(), 0, 'Credit roles to verify card must be removed');
    assert.ok((await page.getByTestId('top10-role-card').count()) >= 1, 'Top-10 2-column role cards should render');
    assert.ok((await page.getByTestId('score-badge').count()) >= 1, 'ScoreBadge squares should render');
    assert.ok((await page.getByTestId('freshness-pill').count()) >= 1, 'Freshness pills should render upfront');
    await page.getByTestId('profile-fit-btn').click();
    await page.waitForTimeout(80);
    assert.equal(await page.getByTestId('profile-fit-modal').isVisible(), true, 'Profile Fit modal should open');
    // Toggle Python off -> Python should surface as a red -Python missing-skill pill live
    await page.getByTestId('profile-skill-Python').click();
    await page.waitForTimeout(80);
    assert.ok((await page.getByTestId('missing-skill-pill').filter({ hasText: 'Python' }).count()) >= 1, 'Unchecked profile skill should show as red missing pill');
    // Toggle Python back on to leave profile clean
    await page.getByTestId('profile-skill-Python').click();
    await page.getByLabel('Close skill profile modal').click();
    await page.waitForTimeout(80);

    // 18. Desktop 1280px & Mobile 390x844 horizontal overflow sanity checks
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(100);
    const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(desktopOverflow <= 2, `Expected no desktop 1280px horizontal overflow, got ${desktopOverflow}px`);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);
    const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(mobileOverflow <= 2, `Expected no mobile horizontal overflow, got ${mobileOverflow}px`);
    await page.setViewportSize({ width: 1280, height: 800 });

    assert.equal(pageErrors.length, 0, `Unexpected page errors: ${pageErrors.join(' | ')}`);
    assert.equal(consoleErrors.length, 0, `Unexpected console errors: ${consoleErrors.join(' | ')}`);

    console.log('::notice title=Browser Regression::ALL BROWSER REGRESSION ASSERTIONS PASSED');
  } finally {
    await browser.close();
    server.close();
  }
}

run().catch((err) => {
  const msg = String(err?.stack || err?.message || err).replace(/\r?\n/g, ' | ');
  console.log(`::error title=Browser Regression::${msg}`);
  console.error('BROWSER REGRESSION FAILED:', err);
  process.exit(1);
});
