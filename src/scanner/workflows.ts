import type { SiteConfig } from './types';

export function generateGitHubWorkflows(config: SiteConfig): {
  scanYml: string;
  pagesYml: string;
} {
  const cron = config.search.schedule.cron_utc;

  const scanYml = `name: Remote Credit Risk Analytics Scan (12h)

# Runs automatically every 12 hours at 00:30 & 12:30 UTC (06:00 & 18:00 IST),
# on demand via Actions -> Run workflow, or via a [SCAN] issue opened by the repo owner.
on:
  schedule:
    - cron: "${cron}"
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
  scan:
    if: >-
      github.event_name != 'issues' ||
      (github.event.issue.user.login == github.repository_owner && startsWith(github.event.issue.title, '[SCAN]'))
    runs-on: ubuntu-latest
    timeout-minutes: 45
    outputs:
      pages_ready: \${{ steps.pages.outcome == 'success' }}
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - name: Setup Node.js 22
        uses: actions/setup-node@v4
        with:
          node-version: "22"
      - name: Install dependencies
        run: npm install --no-audit --no-fund
      - name: Run scoring & vertical unit tests
        run: npx tsx --test src/scanner/scoring.test.ts
      - name: Run 6-phase Remote Credit Risk Analytics scan
        env:
          REMOTE_ONLY: "true"
          LINKEDIN_REMOTE_FILTER: "f_WT=2"
          SCAN_TRIGGER: \${{ github.event_name == 'schedule' && 'schedule_12h' || github.event_name == 'issues' && 'issue_request' || 'manual' }}
        run: npx tsx src/server/cliScan.ts --mode=\${{ inputs.mode || 'full' }}
      - name: Commit updated scan data
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add data state public/data
          if ! git diff --cached --quiet; then
            git commit -m "Remote credit risk analytics 12h scan $(date -u +%Y-%m-%dT%H:%MZ)"
            git pull --rebase --autostash origin "\${GITHUB_REF_NAME:-main}" || true
            git push origin "HEAD:\${GITHUB_REF_NAME:-main}"
          fi
      - name: Build static dashboard
        run: npm run build
      - id: pages
        continue-on-error: true
        uses: actions/configure-pages@v5
        with:
          enablement: true
      - if: steps.pages.outcome == 'success'
        uses: actions/upload-pages-artifact@v3
        with:
          path: dist

  deploy:
    needs: scan
    if: needs.scan.outputs.pages_ready == 'true'
    runs-on: ubuntu-latest
    environment:
      name: github-pages
      url: \${{ steps.deployment.outputs.page_url }}
    steps:
      - id: deployment
        uses: actions/deploy-pages@v4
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
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
      - run: npm install --no-audit --no-fund && npm run build
      - uses: actions/configure-pages@v5
        with:
          enablement: true
      - uses: actions/upload-pages-artifact@v3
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
        uses: actions/deploy-pages@v4
`;

  return { scanYml, pagesYml };
}
