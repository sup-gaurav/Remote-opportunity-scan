import type { SiteConfig } from './types';

export function generateGitHubWorkflows(config: SiteConfig): {
  scanYml: string;
  pagesYml: string;
} {
  const cron = config.search.schedule.cron_utc;

  const scanYml = `name: Remote Credit Risk Analytics Scan (3h · 16 Batches)

# Runs automatically every 3 hours at odd times: 01:47, 04:47, 07:47, 10:47, 13:47, 16:47, 19:47 & 22:47 UTC
# (07:17, 10:17, 13:17, 16:17, 19:17, 22:17, 01:17 & 04:17 IST),
# on push to scanner code/workflow paths, on demand via Actions -> Run workflow,
# or via a [SCAN] issue opened by the repo owner.
# Splits ${config.employers.length} target employers, live ATS feeds, remote job boards, and
# LinkedIn Remote (f_WT=2) queries across 16 concurrent batch runners, then merges & publishes.
on:
  schedule:
    - cron: "${cron}"
  push:
    branches: [main]
    paths:
      - ".github/workflows/scan.yml"
      - "src/scanner/config.ts"
      - "src/scanner/scoring.ts"
      - "src/server/liveScanner.ts"
      - "src/server/linkedinScanner.ts"
  workflow_dispatch:
    inputs:
      mode:
        description: "Scan mode (full, quick, or ats)"
        required: false
        default: "full"
        type: choice
        options:
          - full
          - quick
          - ats
  issues:
    types: [opened]

permissions:
  contents: write
  pages: write
  id-token: write
  issues: write

concurrency:
  group: remote-credit-analytics-scan
  cancel-in-progress: false

jobs:
  scan-batch:
    name: Scan Batch \${{ matrix.batch }} / 16
    if: >-
      github.event_name != 'issues' ||
      (github.event.issue.user.login == github.repository_owner && startsWith(github.event.issue.title, '[SCAN]'))
    runs-on: ubuntu-latest
    timeout-minutes: 45
    strategy:
      fail-fast: false
      matrix:
        batch: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]
    steps:
      - name: Checkout repository
        uses: actions/checkout@v7
      - name: Setup Node.js 24
        uses: actions/setup-node@v7
        with:
          node-version: "24"
      - name: Install dependencies
        run: npm install --no-audit --no-fund
      - name: Run scoring, catalog & vertical unit tests
        if: matrix.batch == 1
        run: npx tsx --test src/scanner/scoring.test.ts
      - name: Run Batch \${{ matrix.batch }}/16 remote scan
        env:
          REMOTE_ONLY: "true"
          LINKEDIN_REMOTE_FILTER: "f_WT=2"
          SCAN_TRIGGER: \${{ github.event_name == 'schedule' && 'schedule_3h' || github.event_name == 'issues' && 'issue_request' || github.event_name == 'push' && 'code_push' || 'manual' }}
        run: npx tsx src/server/cliScan.ts --mode=\${{ inputs.mode || 'full' }} --batch=\${{ matrix.batch }} --total-batches=16 --output=batch-results/batch-\${{ matrix.batch }}.json
      - name: Upload batch \${{ matrix.batch }} results
        uses: actions/upload-artifact@v7
        with:
          name: scan-batch-\${{ matrix.batch }}
          path: batch-results/batch-\${{ matrix.batch }}.json
          retention-days: 1
          if-no-files-found: warn

  merge-and-publish:
    name: Merge 16 Batches & Publish Dashboard
    needs: scan-batch
    if: always() && (needs.scan-batch.result == 'success' || needs.scan-batch.result == 'failure')
    runs-on: ubuntu-latest
    timeout-minutes: 20
    outputs:
      pages_ready: \${{ steps.pages.outcome == 'success' }}
    steps:
      - name: Checkout repository
        uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - name: Setup Node.js 24
        uses: actions/setup-node@v7
        with:
          node-version: "24"
      - name: Install dependencies
        run: npm install --no-audit --no-fund
      - name: Download batch 1–16 artifacts
        uses: actions/download-artifact@v8
        with:
          pattern: scan-batch-*
          merge-multiple: true
          path: batch-results
      - name: Merge, deduplicate & score all 16 batches
        env:
          REMOTE_ONLY: "true"
          LINKEDIN_REMOTE_FILTER: "f_WT=2"
          SCAN_TRIGGER: \${{ github.event_name == 'schedule' && 'schedule_3h' || github.event_name == 'issues' && 'issue_request' || github.event_name == 'push' && 'code_push' || 'manual' }}
        run: npx tsx src/server/cliScan.ts --merge-dir=batch-results --mode=\${{ inputs.mode || 'full' }}
      - name: Commit updated scan data
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add data state public/data
          if ! git diff --cached --quiet; then
            git commit -m "Remote credit risk analytics 16-batch scan $(date -u +%Y-%m-%dT%H:%MZ)"
            git pull --rebase --autostash origin "\${GITHUB_REF_NAME:-main}" || true
            git push origin "HEAD:\${GITHUB_REF_NAME:-main}"
          fi
      - name: Build static dashboard
        run: npm run build
      - id: pages
        continue-on-error: true
        uses: actions/configure-pages@v6
      - if: steps.pages.outcome == 'success'
        uses: actions/upload-pages-artifact@v5
        with:
          path: dist

  deploy:
    needs: merge-and-publish
    if: always() && needs.merge-and-publish.result == 'success' && needs.merge-and-publish.outputs.pages_ready == 'true'
    runs-on: ubuntu-latest
    environment:
      name: github-pages
      url: \${{ steps.deployment.outputs.page_url }}
    steps:
      - id: deployment
        uses: actions/deploy-pages@v5
`;

  const pagesYml = `name: Publish Remote Credit Risk Analytics Dashboard

on:
  push:
    branches: [main, master]
    paths: ['src/**', 'index.html', 'public/data/**', 'data/**', 'package.json', 'vite.config.ts']
  workflow_dispatch:

permissions:
  contents: read
  pages: write
  id-token: write

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: "24"
      - run: npm install --no-audit --no-fund && npm run build
      - uses: actions/configure-pages@v6
      - uses: actions/upload-pages-artifact@v5
        with:
          path: dist

  deploy:
    needs: build
    runs-on: ubuntu-latest
    environment:
      name: github-pages
      url: \${{ steps.deployment.outputs.page_url }}
    steps:
      - id: deployment
        uses: actions/deploy-pages@v5
`;

  return { scanYml, pagesYml };
}
