# Remote Credit Risk Analytics Radar

An automated, **remote-only** job scanner and analytics dashboard for **Credit Risk Analytics** roles across **five specialized verticals**, prioritizing job descriptions with **SAS > SQL > Python > Excel**, scanning **450+ global MNC employers**, **165+ verified live ATS feeds (6 vendors)**, **7 established non-LinkedIn remote job publishing APIs**, and **LinkedIn Remote (`f_WT=2`)** across **16 concurrent GitHub Actions batches every 4 hours at odd times**.

---

## Quick Start: Activate Your Dashboard & First Scan on GitHub (2 Minutes)

After syncing this repository to GitHub, follow these 3 quick steps once:

### 1. Enable GitHub Pages (gives you your live Dashboard URL)
1. Open your GitHub repository → click **Settings** (top tab).
2. In the left sidebar, click **Pages**.
3. Under **Build and deployment → Source**, select **GitHub Actions**.
4. Your live dashboard will publish automatically at:
   `https://<your-github-username>.github.io/<your-repo-name>/`

### 2. Enable Workflow Write Permissions (so the 4-hour scanner can save results)
1. Go to **Settings → Actions → General**.
2. Scroll down to **Workflow permissions**.
3. Select **Read and write permissions** and click **Save**.

### 3. Run Your First 3-Batch Scan Now
1. Click the **Actions** tab at the top of your GitHub repository.
2. In the left sidebar, click **Remote Credit Risk Analytics Scan (4h · 16 Batches)**.
3. Click **Run workflow** (right side) → keep mode as `full` → click the green **Run workflow** button.
4. GitHub Actions runs **Batch 1**, **Batch 2**, and **Batch 3** concurrently, then runs **Merge 3 Batches & Publish Dashboard** → **Deploy**.
5. Open your GitHub Pages Dashboard URL shown directly under the `deploy` job!

> **Automatic 4-Hour Odd-Time Schedule:** Once enabled, GitHub Actions automatically runs a fresh 16-batch concurrent remote scan every 4 hours at odd off-peak times — **01:17, 05:17, 09:17, 13:17, 17:17 & 21:17 UTC (02:47, 06:47, 10:47, 14:47, 18:47 & 22:47 IST)** — backed by an hourly self-healing watchdog (`.github/workflows/schedule-watchdog.yml`), and republishes the updated dashboard without needing your computer open.

---

## Exhaustive Coverage & 3-Batch Concurrent Architecture

| Source Layer | Coverage | Distribution |
| --- | --- | --- |
| **Target MNC Employers** | **450+ global banks, GCCs, credit bureaus, rating agencies, Big 4/consulting, risk analytics KPOs, insurers, asset managers, private credit, & remote-first fintechs** | Evenly split across **Batches 1, 2, and 3** |
| **Live Career-Portal (ATS) Feeds** | **165+ verified direct feeds across 6 vendors**: Workday CXS, Oracle HCM, Greenhouse, Lever, SmartRecruiters, and Ashby | Round-robin by vendor across **Batches 1, 2, and 3** |
| **Established Non-LinkedIn Remote Job Boards** | **7 live public feeds**: Remotive, Himalayas (Batch 1) · Jobicy, Working Nomads, We Work Remotely RSS (Batch 2) · RemoteOK, Arbeitnow (Batch 3) | **Batches 1, 2, and 3** |
| **LinkedIn Remote Queries (`f_WT=2`)** | **280+ keyword searches**: 8 credit title groups across 8 Indian cities, India-wide and worldwide, then the other credit, SAS and data/BI searches | Credit first in every batch; rate-limited searches resume where they stopped |
| **Naukri, iimjobs and hirist** | Roles listed in your own job alert emails, because Naukri blocks the scanner (optional, see [set-up](#optional-naukri-and-iimjobs-through-your-job-alert-emails)) | One batch reads the mailbox |
| **Launcher Manual Remote Platforms** | Wellfound, FlexJobs, Remote.co, Built In Remote, HiringCafe, Welcome to the Jungle (Otta), iimjobs, eFinancialCareers, Instahyre, Cutshort, & Naukri WFH (`wfhType=2`) | One-click links in **Launcher** |

---

## Core Methodology

### 1. Strict Remote-Only Filtering (v3.0 Zero-Tolerance Gate)
- **LinkedIn Public Search** combines `f_WT=2` with explicit `AND (remote OR "work from home" OR WFH)` search terms, never forges `"Remote · "` prefixes or `is_remote_flag: true`, fetches full job descriptions, and drops any posting that lacks explicit positive remote-work evidence or mentions hybrid/on-site/in-office arrangements. Credit descriptions that failed to load are asked for again at the end of the batch.
- **Public ATS Feeds** (Workday, Oracle HCM, Greenhouse, Lever, SmartRecruiters, Ashby) verify native workplace metadata (`workplaceType`, `remoteType`, `location.hybrid`) and full JD text — immediately rejecting `Hybrid`/`OnSite` even if a loose `isRemote` flag is set.
- **Established Remote Job Boards** (Remotive, Himalayas, Jobicy, Working Nomads, We Work Remotely, RemoteOK, Arbeitnow) are re-verified against the full JD body so listings mentioning hybrid, in-office days, or `"not remote-only"` are disqualified.
- **Central Scorer (`classifyRemote`)** never lets `is_remote_flag` override an explicit hybrid/onsite/in-office signal anywhere in the title, location, or full JD, strips negative remote disclaimers (`"not a remote role"`, `"no remote"`) before testing positive remote proof, and excludes any non-verified posting as `non_remote`.

**Credit roles to verify.** A credit risk role with a remote clue but no proof is listed in its own dashboard and digest section, with the reason: the description could not be loaded, the role is open across India but never mentions remote, an alert email did not state the work mode, or the employer's own site says office while a job board says remote. These roles never count as qualified. A role whose description names a city and never mentions remote is treated as an office role. Later scans re-read LinkedIn postings on this list and move each one to the main list or drop it once the description settles the question.

### 2. JD Tool Priority Hierarchy (`SAS > SQL > Python > Excel`)
Roles are scored out of 100 points with explicit priority weighting on tools detected in the job description:

| Priority | Tool | Weight | Signal Patterns |
| --- | --- | ---: | --- |
| **P1 (Highest)** | **SAS** | **+10 pts** | `SAS`, `Base SAS`, `SAS EG`, `SAS Viya`, `PROC SQL`, `SAS Macro` |
| **P2** | **SQL** | **+7 pts** | `SQL`, `T-SQL`, `PL/SQL`, `Snowflake`, `BigQuery`, `Redshift`, `Teradata`, `PostgreSQL` |
| **P3** | **Python** | **+5 pts** | `Python`, `pandas`, `numpy`, `scikit-learn`, `PySpark`, `XGBoost`, `LightGBM` |
| **P4** | **Excel** | **+3 pts** | `Excel`, `VBA`, `Pivot Tables`, `Power Query`, `XLOOKUP / VLOOKUP` |

Secondary BI/Cloud tools (`Power BI`, `Tableau`, `R`, `Spark`, `AWS`, `Azure`, `Alteryx`) are also tracked cleanly without outranking the four primary tools.

### 3. Two Lanes: Credit Risk and Data/BI

| | Credit risk | Data/BI |
| --- | --- | --- |
| Listed for | 45 days after posting | 7 days after posting |
| Domain score | Credit terms only | Credit and data/BI terms |
| Cut-off | 45 | 55 |
| Still-open rule | After 7 days, must be seen in a scan or pass a direct posting check | None beyond the 7-day limit |

A title such as "Lending Strategy Manager" is credit risk on its own. An ambiguous one such as "Risk Analytics Manager" is credit risk only if the JD names at least two credit terms. The rules are in `src/scanner/lanes.ts`; the numbers are in `credit_lane` in `src/scanner/config.ts`.

### 4. Five Credit Risk Analytics Verticals
1. **Retail & Consumer Credit** — Credit cards, unsecured loans, mortgages, auto, BNPL, origination & behavioral scorecards, bureau analytics.
2. **Wholesale & Corporate Credit** — Corporate/commercial/SME lending, counterparty credit risk (CCR), obligor rating models, CIB portfolios.
3. **Regulatory, IFRS 9 & Stress Testing** — IFRS 9 / Ind AS 109 / CECL expected credit loss (ECL), Basel III/IV IRB, RWA, CCAR/DFAST, ICAAP.
4. **Portfolio Strategy & Credit Policy** — Credit policy, acquisition cut-offs, vintage & roll-rate tracking, early warning systems (EWS), loss forecasting, collections analytics.
5. **Model Risk & Validation** — Independent model validation, MRM / SR 11-7, PSI/CSI backtesting, ongoing model monitoring & governance.

---

## 3-Batch Concurrent Scanning Pipeline

1. **Parallel Fan-Out (`scan-batch` matrix `[1, 2, 3]`)**
   - Each batch runner scans ~1/3 of target employers, ~55 verified ATS feeds (6 vendors), 2–3 established remote job boards, and its share of the LinkedIn keyword searches. Every Workday employer is tried each run. Workday's bot check refuses about half of them, a different half each time, so any portal that failed is tried once more and the dashboard also counts portals answered in the last 24 hours. The Coverage tab lists the ones to check by hand.
   - Batch 1 also runs the full unit test suite (`scoring.test.ts`).
   - Each runner uploads `batch-results/batch-{1,2,3}.json` as a short-lived artifact.
2. **Merge & Publish (`merge-and-publish`)**
   - Downloads all 3 batch artifacts, deduplicates and merges observations into `state/archive.json` (preferring richer JD text), scores every role using `SAS > SQL > Python > Excel`, commits updated data, builds `dist/`, and uploads the GitHub Pages artifact.
3. **Deploy (`deploy`)**
   - Publishes the updated static dashboard to GitHub Pages.

---

## Optional: Naukri and iimjobs through your job alert emails

Without this set-up the scan works as before and Coverage shows the step as "Not set up".

1. **Use a separate Gmail account for alerts.** A Gmail app password opens the whole mailbox, so do not use your main account. In your main Gmail, create a filter for `from:(naukrialerts@naukri.com OR jobalert@naukri.com OR iimjobs.com OR hirist.com)` that forwards to the new account.
2. In the new account, turn on 2-Step Verification, then create an app password at <https://myaccount.google.com/apppasswords>.
3. In this repository open **Settings → Secrets and variables → Actions** and add `GMAIL_ALERTS_USER` (the new address) and `GMAIL_ALERTS_APP_PASSWORD` (the 16 letters).
4. On Naukri and iimjobs, create alerts for credit risk titles with the work-from-home filter on.

**Check it:** after the next scan, Coverage shows how many alert emails were read. "Gmail refused the sign-in" means a wrong address or app password. "0 alert emails" means none arrived in the last 2 days, or the forwarding filter does not match.

This repository is public. The scan stores only the job title, employer, city, experience range, date and a link without tracking or login codes. It opens the mailbox read-only and reads digest senders only, not recruiter emails.

---

## Running Locally

```bash
npm install
npm test                                                            # Run unit, catalog & scanner tests
npx tsx src/server/cliScan.ts --mode=full --batch=1 --total-batches=3 --output=batch-results/batch-1.json
npx tsx src/server/cliScan.ts --merge-dir=batch-results --mode=full # Merge batch outputs
npx tsx src/server/cliScan.ts --mode=full                           # Run all 3 batches sequentially
npm run dev                                                         # Start dashboard & API on http://localhost:3000
npm run build                                                       # Build static GitHub Pages bundle in dist/
```
