/** Alert email parsing. Every name, employer and link below is made up; only the layout follows real alerts. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import type tls from 'node:tls';

import { alertRolesToJobs, cleanJobLink, collectEmailAlerts, decodeEmail, emailAlertPhase, fetchAlertEmails, isAlertSender, parseAlertEmail } from './emailAlerts';
import { RemoteCreditRiskScorer } from '../scanner/scoring';
import { DEFAULT_SCORING_CONFIG, EMPLOYERS, VERTICALS } from '../scanner/config';

const now = new Date();
const dayMonth = (daysAgo: number) => {
  const d = new Date(now.getTime() - daysAgo * 86_400_000);
  return `${d.getUTCDate()}/${d.getUTCMonth() + 1}`;
};
const SECRET = 'SECRETTOKEN';
const listLink = (site: string, slug: string) =>
  `https://postoffice.${site}.com/CL0/https:%2F%2Fwww.${site}.com%2Fj%2F${slug}%3Fref=ep_weekly%26jsAuth=${SECRET}/1/abc-000000/x=452`;
const cardLink = (path: string) =>
  `https://dl.naukri.com?data=%7B%22encEmail%22%3A%22${SECRET}%22%7D&amp;redirect=https%3A%2F%2Fwww.naukri.com%2F${path}%3Fsrc%3Dmailer%26utm_source%3Dmail`;

const digest = `<html><head><style>p{}</style></head><body><p>Hello Asha Example,</p><p>Below are the top Matching jobs.</p><ul>
  <li>${dayMonth(3)} - <a href="${listLink('iimjobs', 'acme-bank-manager-credit-risk-1500001')}">Acme Bank - Manager - Credit Risk Analytics (8-12 yrs)</a> - Mumbai/Bangalore</li><br/>
  <li><a href="https://postoffice.iimjobs.com/CL0/https:%2F%2Fwww.iimjobs.com%2Fcourse%2FCertificate-943.html/1/x">Certificate in Risk</a></li>
  <li>${dayMonth(1)} - <a href="${listLink('iimjobs', 'lead-data-scientist-1500002')}">[PREMIUM]: Lead Data Scientist - Lending (7-10 yrs)</a> - Remote</li>
  <li>${dayMonth(1)} - <a href="${listLink('iimjobs', 'data-engineer-1500003')}">Data Engineer (5-9 yrs)</a> - Pune</li></ul>
  <a href="https://www.iimjobs.com/jobfeed/?jsAuth=${SECRET}">More jobs</a></body></html>`;

const card = (company: string, title: string, place: string, id: string) => `<table><tr><td>${company}</td><td>3.6</td></tr>
  <tr><td>${title}</td></tr><tr><td>${place}</td></tr><tr><td>Not Disclosed</td></tr><tr><td>5-10 Yrs</td></tr>
  <tr><td><a href="${cardLink(`aurus/job-listings-${id}`)}">View &amp; apply</a></td></tr></table>`;
const cards = `<body><table><tr><td>Hi Asha Example, </td></tr><tr><td>We've curated a list of jobs that match your profile, take a look</td></tr></table>
  ${card('Beta Finance', 'Senior Manager - Credit Policy', 'Remote - Bengaluru, Hyderabad', '251226000001')}
  ${card('Gamma Capital', 'Credit Risk Lead', 'Hybrid - Mumbai', '251226000002')}
  ${card('Delta NBFC', 'Collections Analytics Manager', 'Gurugram', '251226000003').replace('5-10 Yrs', '6 - 11 years')}
  <a href="https://dl.naukri.com?redirect=https%3A%2F%2Fwww.naukri.com%2Faurus%2Fearly-jobs%3FjobId%3D111226901829">View opportunity</a></body>`;

describe('Alert email parsing', () => {
  it('returns clean posting links only', () => {
    assert.deepEqual(cleanJobLink(cardLink('job-listings-credit-manager-acme-mumbai-5-to-10-years-251226000009').replace('&amp;', '&')), {
      site: 'naukri', jobId: '251226000009', url: 'https://www.naukri.com/job-listings-credit-manager-acme-mumbai-5-to-10-years-251226000009',
    });
    assert.equal(cleanJobLink('https://evil.example/?u=https://www.naukri.com.evil.example/job-listings-251226000009'), null);
    assert.equal(cleanJobLink('https://www.naukri.com/mnjuser/profile'), null);
  });

  it('accepts digest senders and rejects recruiter mails and lookalikes', () => {
    for (const ok of ['Naukri <naukrialerts@naukri.com>', 'jobalert@naukri.com', '"hirist.com" <info@hirist.com>', 'iimjobs <info@mail.iimjobs.com>']) assert.equal(isAlertSender(ok), true, ok);
    for (const no of ['Acme HR <hrjobsabc==@naukri.com>', 'jobalert@naukri.com.evil.example', 'naukrialerts@naukri.com <x@evil.example>']) assert.equal(isAlertSender(no), false, no);
  });

  it('reads list digests: employer, title, place, date and work mode', () => {
    const roles = parseAlertEmail(digest, now);
    assert.deepEqual(roles.map((r) => [r.company, r.title, r.location, r.experience, r.workMode]), [
      ['Acme Bank', 'Manager - Credit Risk Analytics', 'Mumbai/Bangalore', '8-12 years', 'unknown'],
      ['Undisclosed employer (iimjobs 1500002)', 'Lead Data Scientist - Lending', '', '7-10 years', 'remote'],
      ['Undisclosed employer (iimjobs 1500003)', 'Data Engineer', 'Pune', '5-9 years', 'unknown'],
    ]);
    assert.equal(roles[0].postedAt.slice(0, 10), new Date(now.getTime() - 3 * 86_400_000).toISOString().slice(0, 10));
  });

  it('reads cards, and keeps remote roles plus credit roles without a stated work mode', () => {
    const roles = parseAlertEmail(cards, now);
    assert.deepEqual(roles.map((r) => [r.company, r.title, r.location, r.workMode]), [
      ['Beta Finance', 'Senior Manager - Credit Policy', 'Bengaluru, Hyderabad', 'remote'],
      ['Gamma Capital', 'Credit Risk Lead', 'Mumbai', 'office'],
      ['Delta NBFC', 'Collections Analytics Manager', 'Gurugram', 'unknown'],
    ]);
    const jobs = alertRolesToJobs([...roles, ...parseAlertEmail(digest, now)]);
    assert.deepEqual(jobs.map((j) => j.title), ['Senior Manager - Credit Policy', 'Collections Analytics Manager', 'Manager - Credit Risk Analytics', 'Lead Data Scientist - Lending']);
    const scorer = new RemoteCreditRiskScorer(DEFAULT_SCORING_CONFIG, EMPLOYERS, VERTICALS);
    const verdict = Object.fromEntries(jobs.map((j) => scorer.score(j)).map((s) => [s.title, s.verify_reason ?? s.excluded]));
    assert.equal(verdict['Collections Analytics Manager'], 'email_alert');
    assert.equal(verdict['Manager - Credit Risk Analytics'], 'email_alert');
    assert.equal(verdict['Senior Manager - Credit Policy'], null);
    const stored = JSON.stringify(jobs);
    assert.doesNotMatch(stored, /Asha|SECRETTOKEN|utm_|jsAuth|dl\.naukri|postoffice/);
  });

  it('decodes multipart quoted-printable and base64 mails', () => {
    const body = '<body><p>Risk =E2=82=B9 a=\r\nb</p></body>';
    const mail = (part: string) => `From: Naukri\r\n <jobalert@naukri.com>\r\nDate: Fri, 25 Dec 2026 02:31:59 +0000\r\nContent-Type: multipart/alternative; boundary="b1"\r\n\r\n--b1\r\nContent-Type: text/plain\r\n\r\nplain\r\n--b1\r\n${part}\r\n--b1--\r\n`;
    const qp = decodeEmail(mail(`Content-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${body}`));
    assert.match(qp.html, /Risk ₹ ab/);
    assert.equal(isAlertSender(qp.from), true);
    assert.equal(qp.date.toISOString(), '2026-12-25T02:31:59.000Z');
    const b64 = decodeEmail(mail(`Content-Type: text/html\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from('<p>₹</p>').toString('base64')}`));
    assert.match(b64.html, /₹/);
  });
});

describe('Alert mailbox', () => {
  const mail = `From: iimjobs <info@iimjobs.com>\r\nDate: ${now.toUTCString()}\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${digest}`;
  const withServer = async <T>(login: 'OK' | 'NO', run: (connect: () => tls.TLSSocket, seen: string[]) => Promise<T>): Promise<T> => {
    const seen: string[] = [];
    const server = net.createServer((sock) => {
      sock.on('error', () => undefined);
      sock.write('* OK ready\r\n');
      sock.on('data', (d) => {
        const [tag, ...rest] = d.toString().trim().split(' ');
        const cmd = rest.join(' ');
        seen.push(cmd);
        if (cmd.startsWith('LOGIN')) sock.write(`${tag} ${login} someone@example.com\r\n`);
        else if (cmd.startsWith('UID SEARCH')) sock.write(`* SEARCH 7\r\n${tag} OK done\r\n`);
        else if (cmd.startsWith('UID FETCH')) {
          // Split mid-message, as a real connection would.
          const out = Buffer.from(`* 1 FETCH (UID 7 BODY[] {${Buffer.byteLength(mail)}}\r\n${mail})\r\n${tag} OK done\r\n`);
          sock.write(out.subarray(0, 300));
          setTimeout(() => sock.write(out.subarray(300)), 10);
        } else sock.write(`${tag} OK done\r\n`);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      return await run(() => net.connect((server.address() as net.AddressInfo).port, '127.0.0.1') as unknown as tls.TLSSocket, seen);
    } finally {
      server.close();
    }
  };
  const env = { GMAIL_ALERTS_USER: 'someone@example.com', GMAIL_ALERTS_APP_PASSWORD: 'abcd efgh ijkl mnop' } as NodeJS.ProcessEnv;

  it('opens the inbox read-only and turns alerts into jobs', async () => {
    const { res, seen } = await withServer('OK', async (connect, log) => ({ res: await collectEmailAlerts(env, (o) => fetchAlertEmails({ ...o, connect })), seen: log }));
    assert.deepEqual(res.status, { state: 'ok', emails: 1, roles: 3, kept: 2 });
    assert.equal(seen[0], 'LOGIN "someone@example.com" "abcdefghijklmnop"');
    assert.equal(seen[1], 'EXAMINE INBOX');
    assert.ok(seen.some((c) => c.includes('BODY.PEEK[]')));
    assert.equal(emailAlertPhase(res.status).state, 'ok');
  });

  it('reports a refused sign-in without quoting the server, and does nothing without the secrets', async () => {
    const bad = await withServer('NO', (connect) => collectEmailAlerts(env, (o) => fetchAlertEmails({ ...o, connect })));
    assert.deepEqual([bad.status.state, bad.status.error, bad.rows], ['error', 'Gmail refused the sign-in', []]);
    const none = await collectEmailAlerts({} as NodeJS.ProcessEnv, () => assert.fail('must not connect'));
    assert.equal(none.status.state, 'not_configured');
    assert.equal(emailAlertPhase(none.status).state, 'manual');
  });

  it('recognizes expanded digest senders and extracts clean direct links for 7 new sites', () => {
    for (const ok of [
      'LinkedIn Job Alerts <jobalerts-noreply@linkedin.com>',
      'Indeed <alert@indeed.com>',
      'Foundit <jobalert@foundit.in>',
      'Cutshort <alerts@cutshort.io>',
      'Instahyre <alerts@instahyre.com>',
      'Wellfound <noreply@wellfound.com>',
      'eFinancialCareers <jobalerts@efinancialcareers.com>',
    ]) {
      assert.equal(isAlertSender(ok), true, `Expected valid alert sender: ${ok}`);
    }
    assert.equal(isAlertSender('spoof <jobalerts-noreply@linkedin.com.evil.example>'), false);

    assert.deepEqual(
      cleanJobLink('https://www.linkedin.com/comm/jobs/view/4486916599/?trackingId=abc&refId=xyz'),
      { site: 'linkedin', jobId: '4486916599', url: 'https://www.linkedin.com/jobs/view/4486916599' }
    );
    assert.deepEqual(
      cleanJobLink('https://in.indeed.com/rc/clk?jk=1234abcd5678&utm_source=email'),
      { site: 'indeed', jobId: '1234abcd5678', url: 'https://in.indeed.com/viewjob?jk=1234abcd5678' }
    );
    assert.deepEqual(
      cleanJobLink('https://www.foundit.in/job/credit-risk-manager-2512260001?utm_medium=email'),
      { site: 'foundit', jobId: '2512260001', url: 'https://www.foundit.in/job/credit-risk-manager-2512260001' }
    );
    assert.deepEqual(
      cleanJobLink('https://cutshort.io/job/senior-data-analyst-remote?utm=1'),
      { site: 'cutshort', jobId: 'senior-data-analyst-remote', url: 'https://cutshort.io/job/senior-data-analyst-remote' }
    );
    assert.deepEqual(
      cleanJobLink('https://www.instahyre.com/job-32145-credit-risk-lead/?utm=x'),
      { site: 'instahyre', jobId: '32145', url: 'https://www.instahyre.com/job-32145-credit-risk-lead/' }
    );
    assert.deepEqual(
      cleanJobLink('https://wellfound.com/jobs/987654-senior-risk-analyst?utm_campaign=alert'),
      { site: 'wellfound', jobId: '987654', url: 'https://wellfound.com/jobs/987654-senior-risk-analyst' }
    );
    assert.deepEqual(
      cleanJobLink('https://www.efinancialcareers.com/jobs-credit-risk-vp.id22334455?trk=email'),
      { site: 'efinancialcareers', jobId: '22334455', url: 'https://www.efinancialcareers.com/jobs-credit-risk-vp.id22334455' }
    );
  });
});
