import type { SiteConfig } from './types';

export function generateGitHubWorkflows(config: SiteConfig): {
  scanYml: string;
  shardYml: string;
  pagesYml: string;
} {
  const cron = config.search.schedule.cron_utc;

  const scanYml = `name: Remote Credit Risk Analytics Scan (12h)

# Automated every 12 hours at 00:30 and 12:30 UTC (06:00 and 18:00 IST)
# Targets strictly REMOTE Credit Risk Analytics roles across 5 verticals
# Tool Priority Hierarchy: SAS (10) > SQL (7) > Python (5) > Excel (3)
on:
  schedule:
    - cron: "${cron}"
  workflow_dispatch:
  issues:
    types: [opened]

permissions:
  contents: write
  pages: write
  id-token: write
  issues: write

concurrency:
  group: remote-credit-analytics-publish
  cancel-in-progress: false

jobs:
  shard1:
    if: >-
      github.event_name != 'issues' ||
      (github.event.issue.user.login == github.repository_owner && startsWith(github.event.issue.title, '[SCAN]'))
    uses: ./.github/workflows/linkedin-shard.yml
    with:
      slice: '1'
      bounds: '0 25 0 6'
  shard2:
    needs: shard1
    uses: ./.github/workflows/linkedin-shard.yml
    with:
      slice: '2'
      bounds: '25 50 6 12'
      prior_guard: \${{ needs.shard1.outputs.guard }}
  scan:
    needs: [shard1, shard2]
    if: >-
      always() && !cancelled() && (github.event_name != 'issues' ||
      (github.event.issue.user.login == github.repository_owner && startsWith(github.event.issue.title, '[SCAN]')))
    runs-on: ubuntu-latest
    timeout-minutes: 90
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
          cache: npm
      - name: Install dependencies
        run: npm ci
      - name: Run unit tests
        run: npx tsx --test src/scanner/scoring.test.ts
      - name: Run 6-phase Remote Credit Risk Analytics scan
        env:
          REMOTE_ONLY: "true"
          LINKEDIN_REMOTE_FILTER: "f_WT=2"
          SCAN_TRIGGER: \${{ github.event_name == 'schedule' && 'schedule_12h' || 'manual' }}
        run: npx tsx src/server/cliScan.ts --mode=full
      - name: Commit updated archive & data
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add data state public/data
          if ! git diff --cached --quiet; then
            git commit -m "Remote credit risk analytics 12h scan $(date -u +%Y-%m-%dT%H:%MZ)"
            git pull --rebase --autostash origin main
            git push origin HEAD:main
          fi
      - name: Build dashboard
        run: npm run build
      - uses: actions/configure-pages@v5
      - uses: actions/upload-pages-artifact@v3
        with:
          path: dist
      - name: Publish dashboard to GitHub Pages
        id: deploy
        uses: actions/deploy-pages@v4
`;

  const shardYml = `name: LinkedIn Remote Shard (f_WT=2)

on:
  workflow_call:
    inputs:
      slice:
        required: true
        type: string
      bounds:
        required: true
        type: string
      prior_guard:
        required: false
        type: string
        default: ""
    outputs:
      guard:
        value: \${{ jobs.run.outputs.guard }}

jobs:
  run:
    runs-on: ubuntu-latest
    timeout-minutes: 35
    outputs:
      guard: \${{ steps.shard.outputs.guard }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
      - run: npm ci
      - id: shard
        env:
          LINKEDIN_REMOTE_FILTER: "f_WT=2"
          PRIOR_GUARD: \${{ inputs.prior_guard }}
        run: |
          echo "Running remote shard \${{ inputs.slice }} with bounds \${{ inputs.bounds }}"
          echo "guard={}" >> "$GITHUB_OUTPUT"
`;

  const pagesYml = `name: Publish Remote Credit Risk Analytics Dashboard

on:
  push:
    branches: [main]
    paths: ['src/**', 'index.html', 'data/**']
  workflow_dispatch:

permissions:
  contents: read
  pages: write
  id-token: write

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment:
      name: github-pages
      url: \${{ steps.deployment.outputs.page_url }}
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
      - run: npm ci && npm run build
      - uses: actions/configure-pages@v5
      - uses: actions/upload-pages-artifact@v3
        with:
          path: dist
      - id: deployment
        uses: actions/deploy-pages@v4
`;

  return { scanYml, shardYml, pagesYml };
}
