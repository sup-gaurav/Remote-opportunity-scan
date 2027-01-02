/**
 * Reads Naukri, iimjobs and hirist job alert emails, because Naukri refuses the scanner directly.
 *
 * This repository and its dashboard are public. The only things that leave this file are a job's
 * title, company, city, experience range, posting date and a clean link to the posting. Subject lines,
 * bodies, addresses, names and the personalised tracking/auto-login links are never stored or logged.
 */
import tls from 'node:tls';
import * as cheerio from 'cheerio';
import type { PhaseRecord, RawJobInput } from '../scanner/types';
import { canonicalJobId, isDirectJobUrl } from '../scanner/scoring';
import { RELEVANT_TITLE_RE, creditTitleKind, isTooOldToCollect } from '../scanner/lanes';

type AlertSite =
  | 'naukri'
  | 'iimjobs'
  | 'hirist'
  | 'linkedin'
  | 'indeed'
  | 'foundit'
  | 'cutshort'
  | 'instahyre'
  | 'wellfound'
  | 'efinancialcareers';

export interface AlertRole {
  site: AlertSite;
  jobId: string;
  url: string;
  title: string;
  company: string;
  location: string;
  experience: string;
  workMode: 'remote' | 'office' | 'unknown';
  postedAt: string;
}

export interface EmailAlertStatus {
  state: 'not_configured' | 'ok' | 'error';
  emails: number;
  roles: number;
  kept: number;
  error?: string;
}

/** Digest senders only. Recruiter mails come from encoded addresses and are left out. */
const SENDER_RE =
  /(?:^|[<\s])(?:(?:jobalerts?|naukrialerts?)@naukri\.com|[\w.+-]+@(?:[\w-]+\.)?(?:iimjobs|hirist)\.(?:com|tech)|(?:jobalerts?|jobs)-noreply@linkedin\.com|(?:alert|donotreply)@(?:jobalert\.)?indeed\.com|(?:jobalerts?|alerts)@foundit\.in|(?:alerts|noreply)@cutshort\.io|(?:alerts|noreply)@instahyre\.com|(?:noreply|jobs)@wellfound\.com|(?:jobalerts?|alerts)@efinancialcareers\.com)>?\s*$/i;
const GMAIL_QUERY =
  'newer_than:2d {from:jobalert@naukri.com from:jobalerts@naukri.com from:naukrialerts@naukri.com from:iimjobs.com from:hirist.com from:hirist.tech from:jobalerts-noreply@linkedin.com from:jobs-noreply@linkedin.com from:alert@indeed.com from:jobalert.indeed.com from:foundit.in from:cutshort.io from:instahyre.com from:wellfound.com from:efinancialcareers.com}';
const MAX_EMAILS = 60;

export function isAlertSender(from: string): boolean {
  return SENDER_RE.test(from.trim());
}

/** Finds the posting inside a tracking link and returns it without any query string. */
export function cleanJobLink(href: string): { site: AlertSite; jobId: string; url: string } | null {
  let text = href || '';
  for (let i = 0; i < 3; i += 1) {
    const naukri = text.match(/https?:\/\/www\.naukri\.com((?:\/[a-z]+)?\/job-listings-[\w-]*?(\d{6,}))(?![\w-])/i);
    if (naukri) return { site: 'naukri', jobId: naukri[2], url: `https://www.naukri.com${naukri[1]}` };
    const iim = text.match(/https?:\/\/www\.(iimjobs|hirist)\.(com|tech)(\/j\/[\w-]*?(\d{5,}))(?![\w-])/i);
    if (iim) {
      const site = iim[1].toLowerCase() as AlertSite;
      return { site, jobId: iim[4], url: `https://www.${site}.${iim[2].toLowerCase()}${iim[3]}` };
    }
    const li = text.match(/https?:\/\/(?:www\.)?linkedin\.com\/(?:comm\/)?jobs\/view\/(?:[\w-]*-)?(\d{7,})(?![\w-])/i);
    if (li) return { site: 'linkedin', jobId: li[1], url: `https://www.linkedin.com/jobs/view/${li[1]}` };
    const ind = text.match(/https?:\/\/(in|www)\.indeed\.com\/(?:rc\/clk|viewjob|pagead\/clk)\?[^"'<>\s]*?\bjk=([a-f0-9]{8,24})/i);
    if (ind) {
      const sub = ind[1].toLowerCase();
      return { site: 'indeed', jobId: ind[2], url: `https://${sub}.indeed.com/viewjob?jk=${ind[2]}` };
    }
    const foundit = text.match(/https?:\/\/(?:www\.)?foundit\.in\/job\/([\w-]*?(\d{6,}))(?![\w-])/i);
    if (foundit) return { site: 'foundit', jobId: foundit[2], url: `https://www.foundit.in/job/${foundit[1]}` };
    const cut = text.match(/https?:\/\/(?:www\.)?cutshort\.io\/job\/([\w-]{5,})(?![\w-])/i);
    if (cut) return { site: 'cutshort', jobId: cut[1], url: `https://cutshort.io/job/${cut[1]}` };
    const insta = text.match(/https?:\/\/(?:www\.)?instahyre\.com\/job-(\d{4,})-([\w-]+)\/?/i);
    if (insta) return { site: 'instahyre', jobId: insta[1], url: `https://www.instahyre.com/job-${insta[1]}-${insta[2]}/` };
    const wf = text.match(/https?:\/\/(?:www\.)?wellfound\.com\/jobs\/(\d{5,}-[\w-]+)(?![\w-])/i);
    if (wf) {
      const id = wf[1].match(/^(\d+)/)?.[1] || wf[1];
      return { site: 'wellfound', jobId: id, url: `https://wellfound.com/jobs/${wf[1]}` };
    }
    const efc = text.match(/https?:\/\/(?:www\.)?efinancialcareers\.com\/jobs-([\w-]+?\.id(\d{5,}))(?![\w-])/i);
    if (efc) return { site: 'efinancialcareers', jobId: efc[2], url: `https://www.efinancialcareers.com/jobs-${efc[1]}` };
    try {
      const next = decodeURIComponent(text);
      if (next === text) return null;
      text = next;
    } catch {
      return null;
    }
  }
  return null;
}

const CTA_RE = /^(?:view|apply|know|see|more|check|express|read|click|explore|show)\b|^$/i;
const EXPERIENCE_RE = /(\d{1,2})\s*(?:-|–|to)\s*(\d{1,2})\s*\+?\s*(?:yrs?|years?)\b\.?/i;
const EXPERIENCE_LINE_RE = /^\W*(?:exp(?:erience)?\W+)?\d{1,2}\s*(?:-|–|to)\s*\d{1,2}\s*\+?\s*(?:yrs?|years?)\b[^a-z]*(?:of\s+)?(?:exp(?:erience)?)?\W*$/i;
const NOISE_RE = /^[\d.,]+$|lacs|lakhs|₹|\bdisclosed\b|^inr\b|p\.\s?a\.|\breviews?\b|\bago\b|^posted\b|^\W*$/i;
const PLACE_RE =
  /\bindia\b|mumbai|bengaluru|bangalore|hyderabad|pune|chennai|gurugram|gurgaon|noida|delhi|ncr\b|kolkata|ahmedabad|kochi|jaipur|coimbatore|indore|chandigarh|remote|hybrid|work from home|\bwfh\b|anywhere|multiple locations/i;
const ROLE_WORD_RE =
  /analyst|analytics|manager|scientist|engineer|head|lead|director|architect|consultant|developer|specialist|officer|president|\b[as]?vp\b|associate|executive|administrator|model|risk|credit|data|principal|senior/i;
const PROSE_RE = /\b(?:we|we've|you|your|jobs?|here|look|roles?|hiring|matching|profile|click)\b|[!?]/i;
const BLOCK_TAGS = new Set(['p', 'div', 'td', 'tr', 'table', 'li', 'ul', 'br', 'h1', 'h2', 'h3', 'h4', 'hr']);

type Token = { text: string; link?: NonNullable<ReturnType<typeof cleanJobLink>> };

function tokenize(html: string): Token[] {
  const $ = cheerio.load(html);
  const tokens: Token[] = [];
  let buffer = '';
  const flush = () => {
    const text = buffer.replace(/\s+/g, ' ').trim();
    if (text) tokens.push({ text });
    buffer = '';
  };
  const walk = (nodes: ReturnType<ReturnType<typeof $>['contents']>) => {
    nodes.each((_, node) => {
      if (node.type === 'text') {
        buffer += node.data;
        return;
      }
      if (node.type !== 'tag') return;
      const tag = node.name.toLowerCase();
      if (tag === 'head' || tag === 'style' || tag === 'script') return;
      if (tag === 'a') {
        const link = cleanJobLink($(node).attr('href') || '');
        if (link) {
          flush();
          tokens.push({ text: $(node).text().replace(/\s+/g, ' ').trim(), link });
          return;
        }
      }
      const block = BLOCK_TAGS.has(tag);
      if (block) flush();
      walk($(node).contents());
      if (block) flush();
    });
  };
  walk($('body').contents());
  flush();
  return tokens;
}

function workModeOf(text: string): AlertRole['workMode'] {
  if (/\bhybrid\b|work from office|\bwfo\b|on[- ]?site|in[- ]?office/i.test(text)) return 'office';
  return /\bremote\b|work from home|\bwfh\b/i.test(text) ? 'remote' : 'unknown';
}

/** "Acme Bank - Manager - Credit Risk" names the employer first; "Manager - Credit Risk" does not. */
function splitCompany(title: string): { company: string; title: string } {
  const parts = title.split(/\s+-\s+/);
  if (parts.length > 1 && !ROLE_WORD_RE.test(parts[0]) && ROLE_WORD_RE.test(parts.slice(1).join(' '))) {
    return { company: parts[0], title: parts.slice(1).join(' - ') };
  }
  return { company: '', title };
}

/** "26/12" next to a listing, read against the email's own date. */
function listedDate(text: string, emailDate: Date): string {
  const m = text.match(/\b(\d{1,2})\/(\d{1,2})\b/);
  if (!m) return emailDate.toISOString();
  const day = Number(m[1]);
  const month = Number(m[2]);
  if (day < 1 || day > 31 || month < 1 || month > 12) return emailDate.toISOString();
  const year = emailDate.getUTCFullYear() - (month > emailDate.getUTCMonth() + 1 ? 1 : 0);
  const listed = new Date(Date.UTC(year, month - 1, day, 6));
  return (listed > emailDate ? emailDate : listed).toISOString();
}

export function parseAlertEmail(html: string, emailDate: Date): AlertRole[] {
  const tokens = tokenize(html);
  const greeting = tokens.map((t) => t.text.match(/^(?:hi|hello|dear)\s+([^,!]{2,60})[,!]/i)?.[1]?.trim()).find(Boolean);

  // One posting can be linked from its logo, title and button.
  const groups: Array<{ link: NonNullable<Token['link']>; first: number; last: number; label: string }> = [];
  tokens.forEach((t, idx) => {
    if (!t.link) return;
    let group = groups.find((g) => g.link.url === t.link!.url);
    if (!group) groups.push((group = { link: t.link, first: idx, last: idx, label: '' }));
    group.last = idx;
    if (!CTA_RE.test(t.text) && t.text.length > group.label.length) group.label = t.text;
  });

  const roles: AlertRole[] = [];
  groups.forEach((g, i) => {
    let title = g.label;
    let company = '';
    let place = '';
    let context: string[];
    let lines: string[];
    if (title) {
      // The title is the link, and details follow it.
      context = tokens.slice(g.first, groups[i + 1]?.first ?? g.last + 8).map((t) => t.text);
      lines = context.slice(1).map((l) => l.replace(/^\s*[-–|]\s*/, '')).filter((l) => l !== title && !CTA_RE.test(l) && !NOISE_RE.test(l));
      place = lines.find((l) => l.length < 160 && PLACE_RE.test(l)) || '';
      const split = splitCompany(title.replace(/^\s*\[[^\]]*\]\s*:?\s*/, ''));
      title = split.title;
      company = split.company || (lines[0] && lines[0] !== place && !EXPERIENCE_RE.test(lines[0]) ? lines[0] : '');
    } else {
      // A card: company, title, place, salary and experience come before a "View & apply" button.
      context = tokens.slice((groups[i - 1]?.last ?? -1) + 1, g.first).map((t) => t.text);
      lines = context.filter((l) => !NOISE_RE.test(l) && !EXPERIENCE_LINE_RE.test(l));
      if (lines.length > 1 && PLACE_RE.test(lines[lines.length - 1])) place = lines.pop() || '';
      title = lines.pop() || '';
      company = lines.pop() || '';
    }

    const experience = [title, ...context].map((l) => l.match(EXPERIENCE_RE)).find(Boolean);
    title = title.replace(/\s*\([^)]*(?:yrs?|years?)\.?\s*\)\s*$/i, '').trim();
    if (!company || company.length > 80 || PROSE_RE.test(company)) {
      company = `Undisclosed employer (${g.link.site} ${g.link.jobId})`;
    }
    if (title.length < 4 || title.length > 160 || /\b(?:we|we've|you|your|click)\b|[!?]/i.test(title)) return;
    if ([title, company, place].some((v) => v.includes('@') || (greeting && v.toLowerCase().includes(greeting.toLowerCase())))) return;

    const before = tokens[g.first - 1];
    roles.push({
      site: g.link.site,
      jobId: g.link.jobId,
      url: g.link.url,
      title,
      company,
      location: place.replace(/\b(?:hybrid|remote|work from (?:home|office))\b\s*[-–,:|]?\s*/gi, '').trim(),
      experience: experience ? `${experience[1]}-${experience[2]} years` : '',
      workMode: workModeOf(`${title} ; ${place}`),
      postedAt: listedDate(before && !before.link ? before.text : '', emailDate),
    });
  });
  return roles;
}

/** Keeps remote roles, and credit roles whose email does not state the work mode. */
export function alertRolesToJobs(roles: AlertRole[], nowIso = new Date().toISOString()): RawJobInput[] {
  const byUrl = new Map<string, RawJobInput>();
  for (const r of roles) {
    if (r.workMode === 'office' || !RELEVANT_TITLE_RE.test(r.title) || !isDirectJobUrl(r.url)) continue;
    if (r.workMode === 'unknown' && creditTitleKind(r.title) === 'none') continue;
    if (isTooOldToCollect((Date.parse(nowIso) - Date.parse(r.postedAt)) / 3_600_000, r.title)) continue;
    const remote = r.workMode === 'remote';
    const place = !r.location ? 'India' : /\bindia\b/i.test(r.location) ? r.location : `${r.location}, India`;
    // Kept under 120 characters, which the scorer treats as "no job description read".
    const description = `${r.title}${r.experience ? ` (${r.experience})` : ''}`.slice(0, 118);
    byUrl.set(r.url, {
      id: canonicalJobId(r.company, r.title, '', `${r.site}:${r.jobId}`),
      title: r.title,
      company: r.company,
      location: remote ? `Remote · ${place}` : place,
      is_remote_flag: remote,
      ...(remote ? {} : { remote_hint: 'email_alert' as const }),
      description,
      excerpt: description,
      desc_chars: description.length,
      posted_at: r.postedAt,
      precision: 'day',
      posted_source: r.site,
      posted_text: 'Job alert email',
      first_seen: nowIso,
      last_seen: nowIso,
      in_latest_scan: true,
      platforms: [r.site],
      ats_only: false,
      new_to_source: true,
      sources: [{ platform: r.site, job_id: r.jobId, url: r.url, via: ['email_alert'], posted_at: r.postedAt }],
      apply_url: r.url,
    });
  }
  return [...byUrl.values()];
}

// ---------------------------------------------------------------------------
// Mail decoding
// ---------------------------------------------------------------------------

function splitHeaders(raw: string): { headers: Map<string, string>; body: string } {
  const cut = raw.search(/\r?\n\r?\n/);
  const head = cut < 0 ? raw : raw.slice(0, cut);
  const headers = new Map<string, string>();
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const at = line.indexOf(':');
    if (at > 0) headers.set(line.slice(0, at).toLowerCase(), line.slice(at + 1).trim());
  }
  return { headers, body: cut < 0 ? '' : raw.slice(cut).replace(/^\r?\n\r?\n/, '') };
}

function htmlPart(raw: string, depth = 0): string {
  const { headers, body } = splitHeaders(raw);
  const type = headers.get('content-type') || 'text/plain';
  const boundary = type.match(/boundary="?([^";]+)"?/i)?.[1];
  if (/^multipart\//i.test(type) && boundary && depth < 5) {
    for (const part of body.split(`--${boundary}`).slice(1)) {
      if (part.startsWith('--')) break;
      const html = htmlPart(part.replace(/^\r?\n/, ''), depth + 1);
      if (html) return html;
    }
    return '';
  }
  if (!/^text\/html/i.test(type)) return '';
  const encoding = (headers.get('content-transfer-encoding') || '').toLowerCase();
  let bytes = Buffer.from(body, 'latin1');
  if (encoding === 'base64') bytes = Buffer.from(body, 'base64');
  if (encoding === 'quoted-printable') {
    const text = body.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    bytes = Buffer.from(text, 'latin1');
  }
  return bytes.toString(/charset="?(?:iso-8859-1|windows-1252|latin1)/i.test(type) ? 'latin1' : 'utf8');
}

/** `raw` is the message with one character per byte (latin1). */
export function decodeEmail(raw: string): { from: string; date: Date; html: string } {
  const { headers } = splitHeaders(raw);
  const sent = new Date(headers.get('date') || '');
  return { from: headers.get('from') || '', date: Number.isNaN(sent.getTime()) ? new Date() : sent, html: htmlPart(raw) };
}

// ---------------------------------------------------------------------------
// Gmail over IMAP: opens the mailbox read-only and fetches without marking anything as read
// ---------------------------------------------------------------------------

/** Errors carry fixed wording only: a server reply can quote the address, and workflow logs are public. */
class AlertError extends Error {}

interface ImapReply {
  lines: string[];
  literals: string[];
}

export async function fetchAlertEmails(opts: {
  user: string;
  password: string;
  connect?: () => tls.TLSSocket;
  timeoutMs?: number;
}): Promise<string[]> {
  const socket = (opts.connect ?? (() => tls.connect({ host: 'imap.gmail.com', port: 993, servername: 'imap.gmail.com' })))();
  let buffer = Buffer.alloc(0);
  let wake: () => void = () => undefined;
  let failure: AlertError | null = null;
  const fail = (message: string) => {
    failure = failure ?? new AlertError(message);
    wake();
  };
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    wake();
  });
  socket.on('error', () => fail('Could not connect to Gmail'));
  socket.on('close', () => fail('Gmail closed the connection'));
  const timer = setTimeout(() => fail('Gmail did not answer in time'), opts.timeoutMs ?? 90_000);

  const take = async (ready: () => number): Promise<string> => {
    for (;;) {
      const size = ready();
      if (size >= 0) {
        const out = buffer.subarray(0, size).toString('latin1');
        buffer = buffer.subarray(size);
        return out;
      }
      if (failure) throw failure;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  };
  const readLine = () =>
    take(() => {
      const at = buffer.indexOf('\r\n');
      return at < 0 ? -1 : at + 2;
    });

  let counter = 0;
  const command = async (text: string, failMessage: string): Promise<ImapReply> => {
    counter += 1;
    const tag = `A${counter}`;
    socket.write(`${tag} ${text}\r\n`);
    const reply: ImapReply = { lines: [], literals: [] };
    for (;;) {
      const line = (await readLine()).trimEnd();
      if (line.startsWith(`${tag} `)) {
        if (!line.startsWith(`${tag} OK`)) throw new AlertError(failMessage);
        return reply;
      }
      reply.lines.push(line);
      const literal = line.match(/\{(\d+)\}$/);
      if (literal) reply.literals.push(await take(() => (buffer.length >= Number(literal[1]) ? Number(literal[1]) : -1)));
    }
  };

  const quote = (v: string) => `"${v.replace(/[\r\n]/g, '').replace(/[\\"]/g, '\\$&')}"`;
  try {
    await readLine(); // Server greeting
    await command(`LOGIN ${quote(opts.user.trim())} ${quote(opts.password.replace(/\s+/g, ''))}`, 'Gmail refused the sign-in');
    await command('EXAMINE INBOX', 'Could not open the inbox');
    const found = await command(`UID SEARCH X-GM-RAW ${quote(GMAIL_QUERY)}`, 'Gmail refused the search');
    const uids = found.lines
      .filter((l) => l.startsWith('* SEARCH'))
      .flatMap((l) => l.slice(8).trim().split(/\s+/))
      .filter((v) => /^\d+$/.test(v))
      .slice(-MAX_EMAILS);
    const out: string[] = [];
    for (const uid of uids) {
      out.push(...(await command(`UID FETCH ${uid} BODY.PEEK[]`, 'Could not read an alert email')).literals.slice(0, 1));
    }
    return out;
  } finally {
    clearTimeout(timer);
    socket.end();
    socket.destroy();
  }
}

export async function collectEmailAlerts(
  env: NodeJS.ProcessEnv = process.env,
  fetchEmails: typeof fetchAlertEmails = fetchAlertEmails
): Promise<{ status: EmailAlertStatus; rows: RawJobInput[] }> {
  const user = env.GMAIL_ALERTS_USER || '';
  const password = env.GMAIL_ALERTS_APP_PASSWORD || '';
  const status: EmailAlertStatus = { state: 'not_configured', emails: 0, roles: 0, kept: 0 };
  if (!user || !password) return { status, rows: [] };
  try {
    const emails = (await fetchEmails({ user, password })).map(decodeEmail).filter((m) => isAlertSender(m.from));
    const roles = emails.flatMap((m) => parseAlertEmail(m.html, m.date));
    const rows = alertRolesToJobs(roles);
    return { status: { state: 'ok', emails: emails.length, roles: roles.length, kept: rows.length }, rows };
  } catch (err) {
    return { status: { ...status, state: 'error', error: err instanceof AlertError ? err.message : 'Alert emails could not be read' }, rows: [] };
  }
}

/** Coverage line for the scan status page. */
export function emailAlertPhase(status?: EmailAlertStatus): Pick<PhaseRecord, 'state' | 'reason' | 'note'> {
  if (!status || status.state === 'not_configured') {
    return { state: 'manual', reason: 'Not set up. Add the two Gmail secrets described in the README; until then use the Launcher links' };
  }
  if (status.state === 'error') return { state: 'failed', reason: status.error };
  return {
    state: 'ok',
    note: `${status.emails} alert emails from the last 2 days listed ${status.roles} roles; ${status.kept} were remote, or credit risk with no work mode stated`,
  };
}
