import type {
  AtsStatusRecord,
  PhaseRecord,
  PriorityToolKey,
  QueryStatusRecord,
  RawJobInput,
  RunHistoryRecord,
  ScanStatus,
  ScoredJobRecord,
  SiteConfig,
  VerticalId,
} from './types';
import { VERIFY_REASON_TEXT } from './lanes';
import { RemoteCreditRiskScorer, nextScheduledRunUtc, stableId } from './scoring';

function hoursAgoIso(hours: number, nowMs: number): string {
  return new Date(nowMs - hours * 3_600_000).toISOString();
}

export function buildSeedRawJobs(nowMs: number = Date.now()): RawJobInput[] {
  const specs: Array<{
    company: string;
    title: string;
    location: string;
    is_remote_flag: boolean;
    hoursAgo: number;
    applicants?: number;
    platforms: string[];
    url: string;
    apply_url?: string;
    badge?: string;
    via: string[];
    description: string;
  }> = [
    {
      company: 'Synchrony Financial',
      title: 'AVP, Retail Credit Risk Analytics (SAS & SQL)',
      location: 'Remote · India / Global',
      is_remote_flag: true,
      hoursAgo: 4,
      applicants: 18,
      platforms: ['linkedin', 'workday'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=Synchrony+Credit+Risk+Analytics+SAS&f_WT=2',
      apply_url: 'https://www.synchronycareers.com/',
      badge: '100% Remote · Actively hiring',
      via: ['C18', 'V1-01', 'TP-01', 'ats:synchrony'],
      description:
        'Lead retail credit risk analytics for private-label credit cards and unsecured consumer portfolios in a permanently remote role. Build and optimize application and behavioral scorecards, credit line management strategies, and roll-rate vintage monitoring using Base SAS, SAS Enterprise Guide, SQL (Snowflake/Teradata), Python, and advanced Excel sensitivity models. Partner with credit policy and loss forecasting leaders on CECL and stress testing overlays.',
    },
    {
      company: 'Experian',
      title: 'Senior Manager, Credit Risk Analytics & Scorecards (Remote)',
      location: 'Remote · India',
      is_remote_flag: true,
      hoursAgo: 6,
      applicants: 24,
      platforms: ['linkedin', 'smartrecruiters'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=Experian+Credit+Risk+Analytics+SAS&f_WT=2',
      apply_url: 'https://www.experian.com/careers',
      badge: 'Remote · India',
      via: ['C20', 'V1-02', 'TP-01', 'ats:experian'],
      description:
        'Design bureau credit scorecards, retail credit origination strategies, and decision analytics frameworks for banking clients across India and APAC. Hands-on proficiency in SAS (PROC SQL, SAS Macro, SAS Viya), SQL, Python (pandas, scikit-learn), and Excel modeling is essential. Lead logistic regression, WOE/IV binning, champion-challenger testing, and PSI backtesting.',
    },
    {
      company: 'JPMorgan Chase',
      title: 'VP, IFRS 9 & Expected Credit Loss Analytics (Remote Eligible)',
      location: 'Remote · India / APAC',
      is_remote_flag: true,
      hoursAgo: 8,
      applicants: 31,
      platforms: ['linkedin', 'oracle'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=JPMorgan+IFRS+9+Credit+Risk+Analytics&f_WT=2',
      apply_url: 'https://jpmc.fa.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1001/jobs',
      badge: 'Verified remote',
      via: ['C01', 'V3-01', 'ats:jpmorgan-chase'],
      description:
        'Own IFRS 9 Expected Credit Loss (ECL), PD/LGD/EAD parameter analytics, and Basel III/IV regulatory capital RWA diagnostics for global banking portfolios. Extensive daily production coding in SAS, SQL, Python, and Excel macroeconomic scenario workbooks. Deliver CCAR stress testing analytics, stage migration tracking, and senior risk committee packs.',
    },
    {
      company: 'American Express',
      title: 'Senior Manager, Credit Risk Strategy & Portfolio Analytics (Remote)',
      location: 'Remote · India',
      is_remote_flag: true,
      hoursAgo: 9,
      applicants: 29,
      platforms: ['linkedin'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=American+Express+Credit+Risk+Strategy+SAS&f_WT=2',
      apply_url: 'https://aexp.eightfold.ai/careers',
      badge: 'Remote flexible',
      via: ['C17', 'V4-01', 'TP-01'],
      description:
        'Drive global consumer & commercial card credit policy, credit line assignment, early warning systems (EWS), and delinquency roll-rate strategy. Deep expertise in SAS, SQL (Hive/BigQuery), Python, and Excel financial forecasting required. Conduct champion-challenger credit strategy experiments and vintage loss forecasting.',
    },
    {
      company: 'FICO',
      title: 'Principal Consultant, Credit Risk Analytics & Decision Science (Remote)',
      location: 'Remote · Anywhere',
      is_remote_flag: true,
      hoursAgo: 11,
      applicants: 15,
      platforms: ['linkedin', 'workday'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=FICO+Credit+Risk+Analytics+Remote&f_WT=2',
      apply_url: 'https://fico.wd1.myworkdayjobs.com/External',
      badge: '100% Remote',
      via: ['C23', 'V1-02', 'V4-01', 'ats:fico'],
      description:
        'Work fully remotely with tier-1 lenders to build bureau scorecards, origination cut-off policies, and risk-based pricing optimization. Strong command of SAS, SQL, Python, and Excel is mandatory alongside logistic regression, decision trees, and portfolio vintage analytics.',
    },
    {
      company: 'Citi',
      title: 'SVP, Wholesale Credit Risk Analytics & Counterparty Exposure (Remote)',
      location: 'Remote · India / Global',
      is_remote_flag: true,
      hoursAgo: 13,
      applicants: 22,
      platforms: ['linkedin', 'workday'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=Citi+Wholesale+Credit+Risk+Analytics&f_WT=2',
      apply_url: 'https://jobs.citi.com/',
      via: ['C03', 'V2-01', 'ats:citi'],
      description:
        'Lead wholesale and corporate credit risk analytics covering institutional obligor ratings, counterparty credit risk (CCR), CVA stress scenarios, and commercial lending exposure monitoring. Utilize SAS, SQL, Python, and Excel for portfolio concentration dashboards and Basel IRB capital analytics.',
    },
    {
      company: "Moody's Analytics",
      title: 'Director, Regulatory Stress Testing & CECL / IFRS 9 Analytics (Remote)',
      location: 'Remote · Global / India',
      is_remote_flag: true,
      hoursAgo: 15,
      applicants: 19,
      platforms: ['linkedin', 'workday'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=Moodys+Analytics+IFRS+9+Remote&f_WT=2',
      apply_url: 'https://careers.moodys.com/',
      badge: 'Fully Remote',
      via: ['C24', 'V3-01', 'V3-02', 'ats:moodys-analytics'],
      description:
        'Advise global banks remotely on IFRS 9, CECL, PD/LGD/EAD modeling, ICAAP, and macroeconomic stress testing analytics. Hands-on implementation across SAS, SQL, Python, and Excel scenario matrices for corporate and retail credit books.',
    },
    {
      company: 'Wells Fargo',
      title: 'Lead Model Risk & Independent Credit Validation Analyst (Remote)',
      location: 'Remote · India / US Overlap',
      is_remote_flag: true,
      hoursAgo: 16,
      applicants: 27,
      platforms: ['linkedin', 'workday'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=Wells+Fargo+Model+Validation+Credit+Remote&f_WT=2',
      apply_url: 'https://www.wellsfargojobs.com/',
      via: ['C09', 'V5-01', 'ats:wells-fargo'],
      description:
        'Execute independent model validation and SR 11-7 model risk management (MRM) reviews across retail mortgage, auto, and commercial credit risk scorecards and CECL loss forecasting models. Replicate challenger models and backtesting (PSI, CSI, Gini, KS) in SAS, SQL, Python, and Excel.',
    },
    {
      company: 'TransUnion CIBIL',
      title: 'Senior Manager, Credit Bureau & Portfolio Analytics (Remote)',
      location: 'Remote · India',
      is_remote_flag: true,
      hoursAgo: 19,
      applicants: 34,
      platforms: ['linkedin', 'workday'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=TransUnion+Credit+Portfolio+Analytics+Remote&f_WT=2',
      apply_url: 'https://transunion.wd5.myworkdayjobs.com/transunion',
      via: ['C21', 'V1-01', 'V4-01', 'ats:transunion-cibil'],
      description:
        'Deliver bureau credit risk benchmarking, retail unsecured portfolio roll-rate diagnostics, and early warning trigger studies for banks and NBFCs. Required stack: SAS (Enterprise Guide / Base SAS), SQL, Python, Excel, and Power BI.',
    },
    {
      company: 'Genpact',
      title: 'AVP, Credit Risk Analytics — SAS / SQL Practice (Remote)',
      location: 'Remote · Pan-India',
      is_remote_flag: true,
      hoursAgo: 21,
      applicants: 41,
      platforms: ['linkedin', 'workday'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=Genpact+Credit+Risk+Analytics+SAS+Remote&f_WT=2',
      apply_url: 'https://genpact.wd108.myworkdayjobs.com/External_Careers',
      via: ['C26', 'TP-01', 'V4-01', 'ats:genpact'],
      description:
        'Lead a remote delivery pod supporting US and UK retail & SME banks on credit policy analytics, loss forecasting, Basel III regulatory reporting, and vintage performance tracking. Strong SAS, SQL, and Excel VBA expertise required; Python is a plus.',
    },
    {
      company: 'Barclays',
      title: 'VP, Credit Model Validation & MRM Analytics (Remote)',
      location: 'Remote · India',
      is_remote_flag: true,
      hoursAgo: 23,
      applicants: 28,
      platforms: ['linkedin', 'workday'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=Barclays+Model+Validation+Credit+Remote&f_WT=2',
      apply_url: 'https://search.jobs.barclays/',
      via: ['C05', 'V5-01', 'V5-02', 'ats:barclays'],
      description:
        'Perform ongoing model monitoring, independent validation, and regulatory governance across wholesale IRB PD/LGD and retail IFRS 9 credit models. Daily technical execution in SAS, SQL, Python, and Excel validation workpapers.',
    },
    {
      company: 'Affirm',
      title: 'Staff Credit Risk Policy & Loss Forecasting Analyst (100% Remote)',
      location: 'Remote · Global / US-APAC',
      is_remote_flag: true,
      hoursAgo: 24,
      applicants: 33,
      platforms: ['greenhouse', 'linkedin'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=Affirm+Credit+Risk+Analytics+Remote&f_WT=2',
      apply_url: 'https://www.affirm.com/careers',
      badge: 'Remote-First',
      via: ['C36', 'V1-03', 'V4-02', 'ats:affirm'],
      description:
        'Remote-first role driving BNPL and point-of-sale consumer credit underwriting strategy, vintage charge-off forecasting, and credit line optimization. Expert SQL (Snowflake), Python (pandas, XGBoost), and Excel financial modeling required.',
    },
    {
      company: 'S&P Global / CRISIL',
      title: 'Associate Director, Wholesale Credit Risk & Obligor Rating Analytics (Remote)',
      location: 'Remote · India',
      is_remote_flag: true,
      hoursAgo: 26,
      applicants: 26,
      platforms: ['linkedin', 'workday'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=CRISIL+Wholesale+Credit+Risk+Analytics+Remote&f_WT=2',
      apply_url: 'https://careers.spglobal.com/',
      via: ['C25', 'V2-01', 'V2-02', 'ats:sp-global-crisil'],
      description:
        'Lead wholesale corporate credit rating analytics, SME probability of default estimation, and IFRS 9 impairment overlays for global banking clients. Proficiency in SAS, SQL, Python, and Excel required.',
    },
    {
      company: 'Oliver Wyman',
      title: 'Senior Consultant, Credit Risk & Basel Capital Analytics (Remote)',
      location: 'Remote · Global',
      is_remote_flag: true,
      hoursAgo: 28,
      applicants: 17,
      platforms: ['linkedin', 'workday'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=Oliver+Wyman+Credit+Risk+Basel+Remote&f_WT=2',
      apply_url: 'https://careers.marshmclennan.com/',
      via: ['C31', 'V3-02', 'ats:oliver-wyman'],
      description:
        'Support global banking clients on Basel IV RWA optimization, IRB model remediation, CCAR stress testing, and wholesale credit risk analytics. Requires hands-on SAS, SQL, Python, and Excel modeling.',
    },
    {
      company: 'Equifax',
      title: 'Manager, Retail Credit Risk & Bureau Scorecard Analytics (Remote)',
      location: 'Remote · India',
      is_remote_flag: true,
      hoursAgo: 29,
      applicants: 38,
      platforms: ['linkedin', 'workday'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=Equifax+Credit+Risk+Scorecard+Remote&f_WT=2',
      apply_url: 'https://careers.equifax.com/',
      via: ['C22', 'V1-02', 'ats:equifax'],
      description:
        'Build consumer credit bureau scorecards, thin-file lending models, and retail portfolio benchmark reports in a remote role. Core stack: SAS, SQL, Python, and Excel with logistic regression and gradient boosting.',
    },
    {
      company: 'Discover Financial',
      title: 'Senior Credit Risk Analytics Manager — Collections & Loss Forecasting (Remote)',
      location: 'Remote · US / Global',
      is_remote_flag: true,
      hoursAgo: 35,
      applicants: 44,
      platforms: ['linkedin'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=Discover+Credit+Risk+Analytics+SAS+Remote&f_WT=2',
      apply_url: 'https://jobs.discover.com/',
      via: ['C19', 'V4-02', 'TP-01'],
      description:
        'Lead collections analytics, delinquency roll-rate forecasting, and credit card recovery optimization. Deep daily usage of SAS, SQL (Snowflake/Teradata), and Excel decision matrices; Python experience valued.',
    },
    {
      company: 'PwC',
      title: 'Manager, Credit Risk Model Validation & IFRS 9 Analytics (Remote)',
      location: 'Remote · India',
      is_remote_flag: true,
      hoursAgo: 40,
      applicants: 52,
      platforms: ['linkedin', 'workday'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=PwC+IFRS+9+Model+Validation+Remote&f_WT=2',
      apply_url: 'https://www.pwc.in/careers.html',
      via: ['C32', 'V3-01', 'V5-01', 'ats:pwc'],
      description:
        'Execute IFRS 9 / Ind AS 109 ECL audits, independent credit model validation, and backtesting reviews for retail and corporate banks. Must have strong SAS, SQL, Python, and Excel skills.',
    },
    {
      company: 'Deutsche Bank',
      title: 'AVP, Counterparty Credit Risk & Wholesale Exposure Analytics (Remote)',
      location: 'Remote · India / EMEA',
      is_remote_flag: true,
      hoursAgo: 46,
      applicants: 37,
      platforms: ['linkedin', 'workday'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=Deutsche+Bank+Counterparty+Credit+Risk+Remote&f_WT=2',
      apply_url: 'https://careers.db.com/',
      via: ['C06', 'V2-02', 'ats:deutsche-bank'],
      description:
        'Monitor institutional counterparty credit risk (CCR), CVA sensitivities, and wholesale portfolio concentration metrics. Hands-on SQL, Python, SAS, and Excel risk reporting required.',
    },
    {
      company: 'Upstart',
      title: 'Senior Credit Model Risk & Governance Analyst (100% Remote)',
      location: 'Remote · Anywhere',
      is_remote_flag: true,
      hoursAgo: 52,
      applicants: 29,
      platforms: ['greenhouse', 'linkedin'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=Upstart+Model+Risk+Credit+Remote&f_WT=2',
      apply_url: 'https://www.upstart.com/careers',
      badge: '100% Remote',
      via: ['C39', 'V5-01', 'V5-02', 'ats:upstart'],
      description:
        'Perform SR 11-7 model risk governance, ongoing performance monitoring, PSI/CSI drift tracking, and fair-lending backtesting for consumer personal loan and auto credit models using Python, SQL, and Excel.',
    },
    {
      company: 'Stripe',
      title: 'Senior Risk Strategy & SMB Credit Analytics Lead (Remote)',
      location: 'Remote · Global / India',
      is_remote_flag: true,
      hoursAgo: 56,
      applicants: 48,
      platforms: ['greenhouse', 'linkedin'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=Stripe+Credit+Risk+Analytics+Remote&f_WT=2',
      apply_url: 'https://stripe.com/jobs',
      via: ['C37', 'V2-02', 'V4-01', 'ats:stripe'],
      description:
        'Design SMB merchant working-capital underwriting policies, cash-flow credit scoring, and early warning loss monitors in a remote role. Strong SQL, Python, and Excel scenario modeling required.',
    },
    {
      company: 'EXL Service',
      title: 'Lead Consultant, Retail Credit Risk SAS Analytics (Remote)',
      location: 'Remote · India',
      is_remote_flag: true,
      hoursAgo: 62,
      applicants: 61,
      platforms: ['linkedin'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=EXL+Credit+Risk+Analytics+SAS+Remote&f_WT=2',
      apply_url: 'https://www.exlservice.com/careers',
      via: ['C27', 'V1-01', 'TP-01'],
      description:
        'Support US credit card issuers remotely on acquisition credit policy, line increase analytics, vintage tracking, and SAS macro automation. Primary tools: SAS, SQL, Excel VBA, and Power BI.',
    },
    {
      company: 'TD Bank',
      title: 'Senior Credit Portfolio Analytics Manager — Commercial Lending (Remote)',
      location: 'Remote · North America / Global',
      is_remote_flag: true,
      hoursAgo: 68,
      applicants: 39,
      platforms: ['workday', 'linkedin'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=TD+Bank+Credit+Portfolio+Analytics+Remote&f_WT=2',
      apply_url: 'https://jobs.td.com/',
      via: ['C15', 'V2-01', 'V4-01', 'ats:td-bank'],
      description:
        'Own commercial and SME credit portfolio monitoring, concentration limits, early warning systems, and quarterly executive credit committee packs using SAS, SQL, and Excel.',
    },
    {
      company: 'PayPal',
      title: 'Manager, Global Consumer Credit Risk Analytics (Remote)',
      location: 'Remote · India / Global',
      is_remote_flag: true,
      hoursAgo: 84,
      applicants: 55,
      platforms: ['linkedin'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=PayPal+Credit+Risk+Analytics+Remote&f_WT=2',
      apply_url: 'https://paypal.eightfold.ai/careers',
      via: ['C47', 'V1-03', 'V4-01'],
      description:
        'Manage BNPL and revolving consumer credit risk analytics, delinquency flow-rate tracking, and credit limit strategy across global markets. Hands-on SQL, Python, SAS, and Excel required.',
    },
    {
      company: 'Ramp',
      title: 'Credit Risk & Underwriting Analytics Specialist (Remote)',
      location: 'Remote · US / Global',
      is_remote_flag: true,
      hoursAgo: 96,
      applicants: 42,
      platforms: ['ashby', 'linkedin'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=Ramp+Credit+Risk+Analytics+Remote&f_WT=2',
      apply_url: 'https://ramp.com/careers',
      via: ['C41', 'V2-02', 'ats:ramp'],
      description:
        'Analyze corporate card underwriting limits, SMB default probability, and real-time cash-flow risk triggers in a remote-friendly analytics role. Daily stack: SQL (Snowflake), Python, and Excel.',
    },
    {
      company: 'KPMG',
      title: 'Senior Consultant, Basel III / IFRS 9 Credit Risk Reporting (Remote)',
      location: 'Remote · India',
      is_remote_flag: true,
      hoursAgo: 112,
      applicants: 67,
      platforms: ['oracle', 'linkedin'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=KPMG+IFRS+9+Credit+Risk+Remote&f_WT=2',
      apply_url: 'https://ejgk.fa.em2.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_3/jobs',
      via: ['C34', 'V3-01', 'ats:kpmg'],
      description:
        'Deliver Basel III regulatory capital RWA reviews, IFRS 9 ECL calculators, and credit risk MIS dashboards for banking engagements. Core tools: SAS, SQL, and Excel.',
    },
    {
      company: 'Razorpay',
      title: 'Senior Credit Risk Analyst — Merchant Lending (Remote India)',
      location: 'Remote · India',
      is_remote_flag: true,
      hoursAgo: 120,
      applicants: 74,
      platforms: ['greenhouse'],
      url: 'https://razorpay.com/jobs/',
      apply_url: 'https://razorpay.com/jobs/',
      via: ['C43', 'ats:razorpay'],
      description:
        'Own SME merchant cash-advance underwriting analytics, vintage delinquency curves, and bureau policy cut-offs. Required tools: SQL, Python, Excel, and Power BI.',
    },
    {
      company: 'Tiger Analytics',
      title: 'Lead Credit Risk Analytics Consultant — SAS to Python Migration (Remote)',
      location: 'Remote · India',
      is_remote_flag: true,
      hoursAgo: 132,
      applicants: 49,
      platforms: ['linkedin'],
      url: 'https://www.linkedin.com/jobs/search/?keywords=Tiger+Analytics+Credit+Risk+SAS+Remote&f_WT=2',
      apply_url: 'https://careers.tigeranalytics.com/',
      via: ['C29', 'V5-02', 'TP-01'],
      description:
        'Lead SAS to Python credit scorecard and IFRS 9 pipeline modernization for a tier-1 bank while maintaining parallel backtesting and model monitoring accuracy in SAS, SQL, Python, and Excel.',
    },
    // Filtered-out examples so users can verify Remote-Only & Domain exclusion gates
    {
      company: 'HDFC Bank',
      title: 'VP, Retail Credit Risk Analytics (SAS & SQL)',
      location: 'Mumbai, Maharashtra, India (On-site)',
      is_remote_flag: false,
      hoursAgo: 10,
      applicants: 20,
      platforms: ['linkedin'],
      url: 'https://www.hdfcbank.com/personal/about-us/careers',
      via: ['C46'],
      description:
        'On-site Mumbai role (5 days in office, no remote) leading retail credit risk analytics, credit card scorecards, and vintage monitoring using SAS, SQL, Python, and Excel.',
    },
    {
      company: 'Morgan Stanley',
      title: 'VP, Market Risk & Liquidity Analytics (Remote)',
      location: 'Remote · India',
      is_remote_flag: true,
      hoursAgo: 14,
      applicants: 19,
      platforms: ['workday'],
      url: 'https://ms.wd5.myworkdayjobs.com/External',
      via: ['C02', 'ats:morgan-stanley'],
      description:
        'Remote market risk, VaR, and liquidity stress testing analytics role covering traded derivatives portfolios using Python and SQL.',
    },
    {
      company: 'Bajaj Finserv',
      title: 'Manager, Credit Portfolio Analytics (SAS/SQL)',
      location: 'Pune, Maharashtra, India (In-office)',
      is_remote_flag: false,
      hoursAgo: 18,
      applicants: 45,
      platforms: ['linkedin'],
      url: 'https://bflcareers.peoplestrong.com/',
      via: ['C44'],
      description:
        'In-office Pune role managing unsecured consumer durable credit policy, roll-rate tracking, and SAS/SQL portfolio analytics.',
    },
  ];

  return specs.map((item) => {
    const postedIso = hoursAgoIso(item.hoursAgo, nowMs);
    const id = stableId(item.company, item.title, item.location);
    const sources = item.platforms.map((platform) => ({
      platform,
      job_id: `${platform}-${id}`,
      url: platform === 'linkedin' ? item.url : item.apply_url || item.url,
      posted_text: item.hoursAgo < 24 ? `${item.hoursAgo} hours ago` : `${Math.round(item.hoursAgo / 24)} days ago`,
      posted_at: postedIso,
      precision: (item.hoursAgo <= 30 ? 'hour' : 'day') as 'hour' | 'day',
      via: item.via,
      window_hours: item.hoursAgo <= 30 ? 30 : 72,
    }));

    return {
      id,
      title: item.title,
      company: item.company,
      location: item.location,
      is_remote_flag: item.is_remote_flag,
      description: item.description,
      excerpt: item.description.slice(0, 680),
      desc_chars: item.description.length,
      posted_at: postedIso,
      posted_earliest: postedIso,
      posted_latest: postedIso,
      precision: item.hoursAgo <= 30 ? 'hour' : 'day',
      posted_source: item.platforms[0],
      posted_text: item.hoursAgo < 24 ? `${item.hoursAgo}h ago` : `${Math.round(item.hoursAgo / 24)}d ago`,
      first_seen: postedIso,
      last_seen: new Date(nowMs - 15 * 60_000).toISOString(),
      in_latest_scan: true,
      platforms: item.platforms,
      ats_only: !item.platforms.includes('linkedin') && !item.platforms.includes('naukri'),
      new_to_source: item.hoursAgo <= 18,
      reposted: false,
      sources,
      apply_url: item.apply_url || item.url,
      applicants_text: item.applicants ? `${item.applicants} applicants` : null,
      applicants_n: item.applicants ?? null,
      badge: item.badge ?? null,
      employment_type: 'Full-time',
      closed: false,
    };
  });
}

export function buildDigestMarkdown(jobs: ScoredJobRecord[], status: ScanStatus, config: SiteConfig): string {
  const qualified = jobs
    .filter((j) => !j.excluded && !j.closed && j.score)
    .sort((a, b) => {
      const repostDiff = Number(Boolean(a.reposted)) - Number(Boolean(b.reposted));
      if (repostDiff !== 0) return repostDiff;
      const scoreDiff = (b.score?.total ?? 0) - (a.score?.total ?? 0);
      if (scoreDiff !== 0) return scoreDiff;
      const aMs = a.posted_at ? Date.parse(a.posted_at) : 0;
      const bMs = b.posted_at ? Date.parse(b.posted_at) : 0;
      return bMs - aMs;
    });
  const uniqueRoles = (list: ScoredJobRecord[]): ScoredJobRecord[] => {
    const seen = new Set<string>();
    return list.filter((j) => {
      const rk = j.role_key || `${j.company.toLowerCase()}|${j.title.toLowerCase()}`;
      if (seen.has(rk)) return false;
      seen.add(rk);
      return true;
    });
  };
  const credit = uniqueRoles(qualified.filter((j) => j.lane === 'credit')).slice(0, 25);
  const verify = uniqueRoles(
    jobs.filter((j) => j.excluded === 'verify_remote' && !j.closed).sort((a, b) => (b.score?.total ?? 0) - (a.score?.total ?? 0))
  ).slice(0, 15);
  const top10 = uniqueRoles(qualified.filter((j) => j.lane !== 'credit')).slice(0, 10);
  const verticalMap = new Map(config.verticals.map((v) => [v.id, v.name]));

  const table = (list: ScoredJobRecord[]) => [
    `| # | Score | Band | Role | Company | Vertical | Priority Tools | Remote |`,
    `|---|---:|---|---|---|---|---|---|`,
    ...list.map((j, i) => {
      const tools = j.matched.priority_tools.join(', ') || 'None';
      const vName = verticalMap.get(j.primary_vertical) || j.primary_vertical;
      return `| ${i + 1} | ${j.score?.total ?? 0} | ${j.band ?? '—'} | ${j.title} | ${j.company} | ${vName} | ${tools} | ${j.remote_label} |`;
    }),
  ];
  const creditCutoff = config.scoring.credit_lane?.threshold ?? config.scoring.threshold;

  const lines = [
    `# Remote Credit Risk Analytics Digest`,
    ``,
    `- **Scan cadence**: ${config.search.schedule.label}`,
    `- **Tool priority**: SAS (10) > SQL (7) > Python (5) > Excel (3) >= Power BI (3) > AWS (2)`,
    `- **Qualified remote roles (30h / 72h / Total)**: ${status.funnel.qualified_primary} / ${status.funnel.qualified_secondary} / ${status.funnel.qualified_total}`,
    `- **Excluded non-remote roles**: ${status.funnel.excluded_non_remote}`,
    ``,
    `## Credit risk roles (${credit.length}, last 45 days, cut-off ${creditCutoff})`,
    ``,
    ...(credit.length > 0 ? table(credit) : ['No open remote credit risk role qualified in this scan.']),
    ``,
    ...(verify.length > 0
      ? [
          `## Credit roles to verify (${verify.length}, remote status not confirmed)`,
          ``,
          `| # | Score | Role | Company | Location | Why |`,
          `|---|---:|---|---|---|---|`,
          ...verify.map(
            (j, i) =>
              `| ${i + 1} | ${j.score?.total ?? 0} | ${j.title} | ${j.company} | ${j.location} | ${VERIFY_REASON_TEXT[j.verify_reason || 'no_remote_wording']} |`
          ),
          ``,
        ]
      : []),
    `## Top 10 data, BI and engineering roles (last 7 days, cut-off ${config.scoring.threshold})`,
    ``,
    ...table(top10),
  ];
  return lines.join('\n');
}

export function computeFunnel(jobs: ScoredJobRecord[], observations: number, nowMs: number, primaryHours: number, secondaryHours: number) {
  const verticalCounts: Record<VerticalId, number> = {
    retail_consumer: 0,
    wholesale_corporate: 0,
    regulatory_ifrs9: 0,
    portfolio_strategy: 0,
    model_risk_validation: 0,
    data_bi_analytics: 0,
    data_engineering: 0,
  };
  const toolCounts: Record<PriorityToolKey, number> = {
    SAS: 0,
    SQL: 0,
    Python: 0,
    Excel: 0,
    'Power BI': 0,
    AWS: 0,
  };

  const qualified = jobs.filter((j) => !j.excluded && !j.closed && j.score);
  const excludedNonRemote = jobs.filter((j) => j.excluded === 'non_remote').length;

  const within = (job: ScoredJobRecord, hours: number) => {
    if (!job.posted_at) return false;
    const ms = Date.parse(job.posted_at);
    return !Number.isNaN(ms) && (nowMs - ms) / 3_600_000 <= hours;
  };

  const qPrimary = qualified.filter((j) => within(j, primaryHours));
  const qSecondary = qualified.filter((j) => within(j, secondaryHours));

  for (const job of qualified) {
    verticalCounts[job.primary_vertical] = (verticalCounts[job.primary_vertical] || 0) + 1;
    for (const t of job.matched.priority_tools) {
      toolCounts[t] = (toolCounts[t] || 0) + 1;
    }
  }

  return {
    observations,
    roles_in_archive: jobs.length,
    published: jobs.length,
    dropped_low_relevance: jobs.filter((j) => j.excluded === 'irrelevant' || j.excluded === 'other_risk').length,
    excluded_non_remote: excludedNonRemote,
    qualified_total: qualified.length,
    qualified_credit: qualified.filter((j) => j.lane === 'credit').length,
    verify_remote: jobs.filter((j) => j.excluded === 'verify_remote' && !j.closed).length,
    qualified_primary: qPrimary.length,
    qualified_secondary: qSecondary.length,
    tier1_primary: qPrimary.filter((j) => j.band === 'Tier 1').length,
    tier2_primary: qPrimary.filter((j) => j.band === 'Tier 2').length,
    tier3_primary: qPrimary.filter((j) => j.band === 'Tier 3').length,
    vertical_counts: verticalCounts,
    tool_counts: toolCounts,
  };
}

export function buildSeedDataset(config: SiteConfig, nowMs: number = Date.now()): {
  rawJobs: RawJobInput[];
  scoredJobs: ScoredJobRecord[];
  status: ScanStatus;
  digest: string;
} {
  const scorer = new RemoteCreditRiskScorer(config.scoring, config.employers, config.verticals);
  const rawJobs = buildSeedRawJobs(nowMs);
  const scoredJobs = rawJobs
    .map((r) => scorer.score(r, nowMs))
    .sort((a, b) => {
      if (Boolean(a.excluded) !== Boolean(b.excluded)) return a.excluded ? 1 : -1;
      return (b.score?.total ?? 0) - (a.score?.total ?? 0);
    });

  const scanStarted = new Date(nowMs - 18 * 60_000).toISOString();
  const scanFinished = new Date(nowMs - 15 * 60_000).toISOString();

  const queries: QueryStatusRecord[] = [
    ...config.search.linkedin.skill_queries.map((sq, idx) => ({
      id: sq.id,
      kind: 'skill' as const,
      label: sq.label,
      vertical: sq.vertical,
      set: sq.set,
      keywords: sq.keywords,
      location: sq.location,
      window_hours: 30,
      state: idx === 10 ? 'capped' : 'ok',
      returned: scoredJobs.filter((j) => j.sources.some((s) => s.via.includes(sq.id))).length + 4 + (idx % 5),
      pages: idx === 10 ? 5 : 2,
      capped: idx === 10,
      remote_filter: true,
    })),
  ];

  const atsMap: Record<string, AtsStatusRecord> = {};
  for (const emp of config.employers) {
    if (!emp.ats) continue;
    const empJobs = scoredJobs.filter((j) => j.employer_id === emp.id && !j.excluded);
    const isThrottled = emp.id === 'us-bank' || emp.id === 'santander';
    atsMap[emp.id] = {
      name: emp.name,
      type: emp.ats.type,
      state: isThrottled ? 'throttled' : 'ok',
      returned: isThrottled ? 0 : empJobs.length + 2,
      remote_matched: isThrottled ? 0 : empJobs.length,
      qualified_primary: empJobs.filter((j) => j.posted_at && (nowMs - Date.parse(j.posted_at)) / 3_600_000 <= 30).length,
      qualified_secondary: empJobs.filter((j) => j.posted_at && (nowMs - Date.parse(j.posted_at)) / 3_600_000 <= 72).length,
      seconds: isThrottled ? 3.8 : Number((1.1 + (emp.n % 5) * 0.4).toFixed(1)),
      requests: isThrottled ? 2 : 3,
      previously_verified: true,
      error: isThrottled ? 'HTTP 429 rate-limit backoff — recorded as coverage gap' : undefined,
    };
  }

  const phases: PhaseRecord[] = [
    {
      id: 1,
      name: 'LinkedIn Remote Company Scans (f_WT=2)',
      state: 'partial',
      started: scanStarted,
      seconds: 48.2,
      queries: 24,
      completed: 23,
      attempted: 24,
      window_hours: 30,
    },
    {
      id: 2,
      name: 'LinkedIn Remote Vertical & Tool Queries (f_WT=2)',
      state: 'ok',
      started: scanStarted,
      seconds: 34.6,
      queries: config.search.linkedin.skill_queries.length,
      completed: config.search.linkedin.skill_queries.length,
      attempted: config.search.linkedin.skill_queries.length,
      window_hours: 30,
    },
    {
      id: 3,
      name: 'Naukri Remote Canary Probe (wfhType=2)',
      state: 'manual',
      started: scanStarted,
      seconds: 2.1,
      reason: 'Bot protection (HTTP 406) — remote search links active in Launcher',
    },
    {
      id: 4,
      name: 'Public Career-Portal (ATS) Remote Feeds',
      state: 'partial',
      started: scanStarted,
      seconds: 52.4,
      portals: Object.keys(atsMap).length,
      responded: Object.values(atsMap).filter((a) => a.state === 'ok').length,
    },
    {
      id: 5,
      name: 'Deduplication, JD Tool Parsing & Vertical Tagging',
      state: 'ok',
      started: scanStarted,
      seconds: 19.3,
      unique_roles: scoredJobs.length,
      descriptions: { read: scoredJobs.length, failed: 0, unread: 0 },
    },
    {
      id: 6,
      name: 'SAS > SQL > Python > Excel Scoring & Digest',
      state: 'ok',
      started: scanStarted,
      seconds: 0.4,
    },
  ];

  const funnel = computeFunnel(
    scoredJobs,
    146,
    nowMs,
    config.scoring.windows.primary_hours,
    config.scoring.windows.secondary_hours
  );

  const liOk = queries.filter((q) => q.state === 'ok').length;
  const atsOk = Object.values(atsMap).filter((a) => a.state === 'ok').length;

  const history: RunHistoryRecord[] = [
    {
      started: new Date(nowMs - 48 * 3_600_000).toISOString(),
      duration_seconds: 168,
      trigger: 'schedule_6h',
      qualified_primary: Math.max(8, funnel.qualified_primary - 3),
      qualified_secondary: Math.max(14, funnel.qualified_secondary - 2),
      linkedin_ok: liOk - 1,
      linkedin_queries: queries.length,
      ats_ok: atsOk - 1,
      observations: 128,
    },
    {
      started: new Date(nowMs - 36 * 3_600_000).toISOString(),
      duration_seconds: 161,
      trigger: 'schedule_6h',
      qualified_primary: Math.max(9, funnel.qualified_primary - 2),
      qualified_secondary: Math.max(15, funnel.qualified_secondary - 1),
      linkedin_ok: liOk,
      linkedin_queries: queries.length,
      ats_ok: atsOk,
      observations: 134,
    },
    {
      started: new Date(nowMs - 24 * 3_600_000).toISOString(),
      duration_seconds: 159,
      trigger: 'schedule_6h',
      qualified_primary: Math.max(10, funnel.qualified_primary - 1),
      qualified_secondary: funnel.qualified_secondary,
      linkedin_ok: liOk,
      linkedin_queries: queries.length,
      ats_ok: atsOk,
      observations: 141,
    },
    {
      started: new Date(nowMs - 12 * 3_600_000).toISOString(),
      duration_seconds: 154,
      trigger: 'schedule_6h',
      qualified_primary: funnel.qualified_primary,
      qualified_secondary: funnel.qualified_secondary,
      linkedin_ok: liOk,
      linkedin_queries: queries.length,
      ats_ok: atsOk,
      observations: 144,
    },
    {
      started: scanStarted,
      duration_seconds: 157,
      trigger: 'schedule_6h',
      qualified_primary: funnel.qualified_primary,
      qualified_secondary: funnel.qualified_secondary,
      linkedin_ok: liOk,
      linkedin_queries: queries.length,
      ats_ok: atsOk,
      observations: funnel.observations,
    },
  ];

  const status: ScanStatus = {
    schema: 2,
    state: 'complete',
    started: scanStarted,
    finished: scanFinished,
    duration_seconds: 157,
    trigger: 'schedule_6h',
    secondary_window_used: false,
    auto_schedule_enabled: config.search.schedule.auto_enabled,
    next_auto_run: nextScheduledRunUtc(new Date(nowMs)).toISOString(),
    phases,
    sources: {
      linkedin: {
        queries: queries.length,
        ok: liOk,
        capped: queries.filter((q) => q.capped).length,
        throttle_events: 1,
        aborted: false,
        requests: 94,
        state: 'partial',
        details: { read: scoredJobs.length, failed: 0, unread: 0 },
      },
      naukri: {
        state: 'interaction_required',
        reason: 'Bot protection (HTTP 406); use Launcher remote search links',
        returned: 0,
      },
      ats: {
        configured: Object.keys(atsMap).length,
        ok: atsOk,
        state: atsOk === Object.keys(atsMap).length ? 'ok' : 'partial',
      },
    },
    funnel,
    queries,
    ats: atsMap,
    history,
    coverage_note:
      'Counts reflect public remote-filtered (f_WT=2 / ATS remote) sources returned to this runner. Any throttled, capped, or blocked source is explicitly reported as a gap, never zero vacancies.',
  };

  const digest = buildDigestMarkdown(scoredJobs, status, config);
  return { rawJobs, scoredJobs, status, digest };
}
