# Remote Credit Risk Analytics Radar

An automated, **remote-only** job scanner and analytics dashboard for **Credit Risk Analytics** roles across **five specialized verticals**, prioritizing job descriptions with **SAS > SQL > Python > Excel** and refreshing automatically **every 12 hours** via GitHub Actions and GitHub Pages.

---

## Quick Start: Activate Your Dashboard & First Scan on GitHub (2 Minutes)

After syncing this repository to GitHub, follow these 3 quick steps once:

### 1. Enable GitHub Pages (gives you your live Dashboard URL)
1. Open your GitHub repository → click **Settings** (top tab).
2. In the left sidebar, click **Pages**.
3. Under **Build and deployment → Source**, select **GitHub Actions**.
4. Your live dashboard will publish automatically at:
   `https://<your-github-username>.github.io/<your-repo-name>/`

### 2. Enable Workflow Write Permissions (so the 12-hour scanner can save results)
1. Go to **Settings → Actions → General**.
2. Scroll down to **Workflow permissions**.
3. Select **Read and write permissions** and click **Save**.

### 3. Run Your First Scan Now
1. Click the **Actions** tab at the top of your GitHub repository.
2. In the left sidebar, click **Remote Credit Risk Analytics Scan (12h)**.
3. Click **Run workflow** (right side) → keep mode as `full` → click the green **Run workflow** button.
4. Wait ~1–2 minutes for the `scan` and `deploy` jobs to turn green.
5. Open your GitHub Pages Dashboard URL shown directly under the `deploy` job!

> **Automatic 12-Hour Schedule:** Once enabled, GitHub Actions automatically runs a fresh remote scan every 12 hours at **00:30 & 12:30 UTC (06:00 & 18:00 IST)** and republishes the updated dashboard without needing your computer open.

---

## Core Methodology

### 1. Strict Remote-Only Filtering
- **LinkedIn Public Search** enforces LinkedIn's official Remote filter (`f_WT=2`) across vertical and employer queries.
- **Public ATS Feeds** (Greenhouse, Lever, SmartRecruiters, Ashby, Workday, Oracle HCM) inspect remote flags, workplace type, location, and JD text.
- Any posting verified as onsite or hybrid-only is automatically excluded (`non_remote`) rather than polluting the Shortlist (visible only if you enable *Show filtered out*).

### 2. JD Tool Priority Hierarchy (`SAS > SQL > Python > Excel`)
Roles are scored out of 100 points with explicit priority weighting on tools detected in the job description:

| Priority | Tool | Weight | Signal Patterns |
| --- | --- | ---: | --- |
| **P1 (Highest)** | **SAS** | **+10 pts** | `SAS`, `Base SAS`, `SAS EG`, `SAS Viya`, `PROC SQL`, `SAS Macro` |
| **P2** | **SQL** | **+7 pts** | `SQL`, `T-SQL`, `PL/SQL`, `Snowflake`, `BigQuery`, `Redshift`, `Teradata`, `PostgreSQL` |
| **P3** | **Python** | **+5 pts** | `Python`, `pandas`, `numpy`, `scikit-learn`, `PySpark`, `XGBoost`, `LightGBM` |
| **P4** | **Excel** | **+3 pts** | `Excel`, `VBA`, `Pivot Tables`, `Power Query`, `XLOOKUP / VLOOKUP` |

Secondary BI/Cloud tools (`Power BI`, `Tableau`, `R`, `Spark`, `AWS`, `Azure`, `Alteryx`) are also tracked cleanly without outranking the four primary tools.

### 3. Five Credit Risk Analytics Verticals
Every remote role is automatically tagged and filterable across five verticals:
1. **Retail & Consumer Credit** — Credit cards, unsecured loans, mortgages, auto, BNPL, origination & behavioral scorecards, bureau analytics.
2. **Wholesale & Corporate Credit** — Corporate/commercial/SME lending, counterparty credit risk (CCR), obligor rating models, CIB portfolios.
3. **Regulatory, IFRS 9 & Stress Testing** — IFRS 9 / Ind AS 109 / CECL expected credit loss (ECL), Basel III/IV IRB, RWA, CCAR/DFAST, ICAAP.
4. **Portfolio Strategy & Credit Policy** — Credit policy, acquisition cut-offs, vintage & roll-rate tracking, early warning systems (EWS), loss forecasting, collections analytics.
5. **Model Risk & Validation** — Independent model validation, MRM / SR 11-7, PSI/CSI backtesting, ongoing model monitoring & governance.

---

## 6-Phase Scanning Pipeline

| Phase | Stage | Source |
| --- | --- | --- |
| **1–2** | Remote Vertical & Employer Queries (`f_WT=2`) | LinkedIn Public Guest API |
| **3** | Naukri Remote Canary (`wfhType=2`) | Naukri.com (direct remote links in Launcher) |
| **4** | Public Career-Portal Remote Feeds | Greenhouse, Lever, SmartRecruiters, Ashby, Workday, Oracle |
| **5** | Deduplication, JD Tool Parsing & Vertical Tagging | Cross-platform archive merge |
| **6** | `SAS > SQL > Python > Excel` Scoring & Publication | `data/`, `state/`, `public/data/bootstrap.json` |

---

## Dashboard Views

- **Shortlist**: KPI ledger, 5-vertical interactive selector bar, Top 10 Ranked Remote Roles, SAS/SQL/Python/Excel tool filters, time windows (`30h / 72h / 7d / All`), Bulk Tracking (`Applied / Saved / Skip`), Role Detail Drawer, and CSV export.
- **Employers**: 50 global banks, credit bureaus, card leaders, consulting firms, and remote-first fintechs with ATS feed status and one-click Remote LinkedIn 24h (`f_WT=2`) & Naukri WFH links.
- **Launcher**: Pre-built vertical-grouped LinkedIn Remote (`f_WT=2`), Naukri WFH (`wfhType=2`), and recurring manual remote platforms (Wellfound, iimjobs, eFinancialCareers, Instahyre, Cutshort) with check reminders.
- **Coverage**: 6-phase timings, 12-hour run history, and transparent gap reporting (throttled/capped sources are reported honestly, never as zero vacancies).
- **Logic & 12h**: Full scoring formula, live tool weight tuner, 5-vertical taxonomy, exclusion gates, and GitHub Actions workflow viewer.

---

## Running Locally

```bash
npm install
npx tsx --test src/scanner/scoring.test.ts   # Run unit tests
npx tsx src/server/cliScan.ts --mode=full    # Run a live 6-phase remote scan
npm run dev                                  # Start dashboard & API on http://localhost:3000
npm run build                                # Build static GitHub Pages bundle in dist/
```
