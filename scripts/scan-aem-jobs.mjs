#!/usr/bin/env node
// Daily AEM / CMS job scan for Singapore.
//
// Sources:
//  1. MyCareersFuture (MCF) public API: broad title searches, then each job's
//     description is checked for AEM / enterprise-CMS keywords. MCF is where
//     employers must advertise before an EP / S Pass application (Fair
//     Consideration Framework), and it exposes salary ranges.
//  2. LinkedIn public job search (Playwright), deduplicated by job id.
// Indeed / JobsDB were dropped: they block the scraper and always returned 0.

import fs from 'fs';

const TODAY = new Date().toISOString().split('T')[0].replace(/-/g, '');
const FILENAME = `aem_jobs_${TODAY}.md`;
const HISTORY_FILE = '.aem_job_history.json';
// MCF postings whose description was already checked and did not match, so
// daily runs only fetch details for new postings (MCF rate-limits with 429).
const CHECKED_FILE = '.mcf_checked.json';

// Salary floor: jobs whose minimum is at least this are listed in full; jobs
// whose range only reaches it (min below, max at or above) are listed briefly as
// negotiable; jobs with no salary shown are kept; the rest are only counted.
const MIN_SALARY = Number(process.env.MIN_SALARY || 8000);
// Ignore MCF postings older than this many days.
const MAX_AGE_DAYS = Number(process.env.MAX_AGE_DAYS || 30);

const MCF_API = 'https://api.mycareersfuture.gov.sg/v2';
// MCF search matches mostly on job title, and AEM roles are often titled
// generically, so search wide and filter on the description instead.
const MCF_QUERIES = [
  'AEM', 'Adobe', 'Sitecore', 'Sitefinity', 'Optimizely', 'Drupal',
  'CMS developer', 'web developer', 'web engineer', 'web lead',
  'digital platform', 'web platform', 'digital experience', 'content platform',
  'java developer', 'senior java', 'java engineer', 'technical lead', 'tech lead',
  'lead developer', 'lead engineer', 'frontend lead', 'full stack lead',
];

// Target roles: hands-on developer up to tech lead. Applied to titles before
// descriptions are fetched. Architect / PM / marketing roles are out of scope.
const ROLE_TITLE = /\b(developers?|engineers?|programmers?|tech(nical)? lead|lead|full[- ]?stack|back[- ]?end|front[- ]?end|java|AEM|software|application development)\b/i;
const EXCLUDED_TITLE = /\b(marketing|sales|account manager|project manager|programme manager|program manager|product manager|product owner|architect|business analyst|recruiter|designer|writer|QA|quality|tester|test engineer|support|intern|internship|graduate|trainee|electrical|mechanical|civil|process engineer|hardware|embedded)\b/i;
const isTargetRole = title => ROLE_TITLE.test(title || '') && !EXCLUDED_TITLE.test(title || '');
const MCF_PAGES = 3;
const MCF_PAGE_SIZE = 20;

// Strong signals only: a bare "CMS" also matches manufacturing / finance roles.
const KEYWORDS = /\b(AEM|Adobe Experience (?:Manager|Cloud|Platform)|AEMaaCS|Sling|Apache Sling|OSGi|JCR|Sitecore|Sitefinity|Optimizely|Episerver|Kentico|Umbraco|Contentful|Contentstack|Directus|Strapi|Drupal|headless CMS|Adobe Target|Adobe Analytics)\b/gi;
const CORE_KEYWORDS = /^(AEM|ADOBE EXPERIENCE MANAGER|AEMAACS|SLING|APACHE SLING|OSGI|JCR)$/;
// "AEM Singapore" is a semiconductor company, not Adobe Experience Manager.
const EXCLUDED_POSTERS = /AEM (SINGAPORE|HOLDINGS)/i;
// SSIC 78xxx = employment / recruitment activities. Many IT body shops are
// registered as IT consultancies, so also match on common name patterns.
const AGENCY_NAME = /recruit|staffing|manpower|personnel|talent|resources|search|headhunt|persol|lyneer|adecco|randstad|kelly|hays|robert walters|michael page|morgan mckinley/i;

const LINKEDIN_SEARCHES = [
  'https://www.linkedin.com/jobs/search/?keywords=AEM%20developer&location=Singapore&geoId=102454443&f_TPR=r604800',
  'https://www.linkedin.com/jobs/search/?keywords=%22Adobe%20Experience%20Manager%22&location=Singapore&geoId=102454443&f_TPR=r604800',
];

// LinkedIn search is loose: drop student roles, and when a description cannot
// be fetched keep only titles that look related.
const LI_NOISE = /\b(intern|internship|summer analyst|graduate|trainee|apprentice)\b/i;
const LI_RELEVANT_TITLE = /\b(AEM|Adobe|CMS|Sitecore|Sitefinity|Drupal|Optimizely|web|digital|content)\b/i;

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- history ----------

// Keys are "mcf:<uuid>" / "li:<jobId>". Older history stored raw LinkedIn URLs
// with tracking params; convert those so the same job is not re-sent.
function toKey(entry) {
  if (entry.startsWith('mcf:') || entry.startsWith('li:')) return entry;
  const m = entry.match(/linkedin\.com\/jobs\/view\/[^?]*?-?(\d{6,})(?:[/?]|$)/);
  return m ? `li:${m[1]}` : entry;
}

function loadHistory() {
  try {
    if (fs.existsSync(HISTORY_FILE)) {
      return new Set(JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf-8')).map(toKey));
    }
  } catch (e) {
    console.warn('Could not load history:', e.message);
  }
  return new Set();
}

function saveHistory(history) {
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(Array.from(history)), 'utf-8');
}

// ---------- MyCareersFuture ----------

async function mcfFetch(url, options = {}, attempts = 4) {
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url, {
        ...options,
        headers: { 'User-Agent': 'Mozilla/5.0 (job-scan)', 'Content-Type': 'application/json', ...options.headers },
        signal: AbortSignal.timeout(40000),
      });
      if (res.status === 429) {
        if (i === attempts) throw new Error('HTTP 429 (rate limited)');
        await sleep(15000 * i);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      if (body.message && !body.results && !body.uuid) throw new Error(body.message);
      return body;
    } catch (e) {
      if (i === attempts) throw e;
      await sleep(2000 * i);
    }
  }
}

async function mcfSearchAll() {
  const found = new Map();
  const cutoff = Date.now() - MAX_AGE_DAYS * 86400000;
  let errors = 0;
  for (const q of MCF_QUERIES) {
    for (let page = 0; page < MCF_PAGES; page++) {
      try {
        const body = await mcfFetch(`${MCF_API}/search?limit=${MCF_PAGE_SIZE}&page=${page}`, {
          method: 'POST',
          body: JSON.stringify({ search: q, sortBy: ['new_posting_date'] }),
        });
        const results = body.results || [];
        let fresh = 0;
        for (const j of results) {
          const posted = Date.parse(j.metadata?.newPostingDate || '');
          if (posted && posted < cutoff) continue;
          fresh++;
          found.set(j.uuid, j);
        }
        // Results are newest first: stop paging once a page has nothing fresh.
        if (results.length < MCF_PAGE_SIZE || fresh === 0) break;
      } catch (e) {
        errors++;
        console.warn(`  MCF search "${q}" p${page}: ${e.message}`);
        break;
      }
      await sleep(500);
    }
  }
  return { found: [...found.values()], errors };
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]).catch(() => null);
    }
  }));
  return out;
}

function stripHtml(html) {
  return (html || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

function loadChecked() {
  try {
    if (fs.existsSync(CHECKED_FILE)) return JSON.parse(fs.readFileSync(CHECKED_FILE, 'utf-8'));
  } catch (e) {
    console.warn('Could not load MCF cache:', e.message);
  }
  return {};
}

function saveChecked(checked) {
  // Drop entries older than the scan window plus a margin.
  const cutoff = new Date(Date.now() - (MAX_AGE_DAYS + 15) * 86400000).toISOString().slice(0, 10);
  const kept = Object.fromEntries(Object.entries(checked).filter(([, d]) => d >= cutoff));
  fs.writeFileSync(CHECKED_FILE, JSON.stringify(kept), 'utf-8');
}

async function scanMcf(history) {
  console.log('Searching: MyCareersFuture');
  const { found, errors } = await mcfSearchAll();
  const checked = loadChecked();
  const candidates = found.filter(j =>
    !EXCLUDED_POSTERS.test(j.postedCompany?.name || '') && isTargetRole(j.title) &&
    !checked[j.uuid] && !history.has(`mcf:${j.uuid}`));
  console.log(`  ${found.length} recent postings, ${candidates.length} not checked before`);

  const details = await mapLimit(candidates, 2, j => mcfFetch(`${MCF_API}/jobs/${j.uuid}`));
  const failed = details.filter(d => !d).length;
  const matches = [];
  const today = new Date().toISOString().slice(0, 10);
  for (const d of details) {
    if (!d) continue;
    const text = `${d.title} ${stripHtml(d.description)} ${(d.skills || []).map(s => s.skill).join(' ')}`;
    const hits = [...new Set([...text.matchAll(KEYWORDS)].map(m => m[0].toUpperCase()))];
    if (hits.length === 0) {
      checked[d.uuid] = today;
      continue;
    }
    const poster = d.postedCompany || {};
    const hirer = d.hiringCompany?.name && d.hiringCompany.name !== poster.name ? d.hiringCompany : null;
    const isAgency = /^78/.test(poster.ssicCode2020 || poster.ssicCode || '') ||
      AGENCY_NAME.test(poster.name || '') || Boolean(d.metadata?.isPostedOnBehalf);
    matches.push({
      key: `mcf:${d.uuid}`,
      source: 'MCF',
      title: d.title,
      company: hirer?.name || (isAgency ? 'Client not disclosed' : poster.name),
      via: hirer || isAgency ? poster.name : null,
      agency: isAgency,
      min: d.salary?.minimum ?? null,
      max: d.salary?.maximum ?? null,
      posted: d.metadata?.newPostingDate,
      core: hits.some(h => CORE_KEYWORDS.test(h)),
      hits,
      link: d.metadata?.jobDetailsUrl || `https://www.mycareersfuture.gov.sg/job/${d.uuid}`,
    });
  }
  saveChecked(checked);
  return {
    jobs: matches,
    summary: { search: 'MyCareersFuture', found: matches.length, new: matches.length, scanned: candidates.length - failed, errors: errors + failed },
  };
}

// ---------- LinkedIn ----------

async function scanLinkedIn(history) {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    return { jobs: [], summary: { search: 'LinkedIn', found: 0, new: 0, error: 'playwright not installed' } };
  }
  console.log('Searching: LinkedIn');
  const browser = await chromium.launch({ headless: true });
  const all = new Map();
  let error = null;
  try {
    for (const url of LINKEDIN_SEARCHES) {
      const page = await browser.newPage();
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await page.waitForSelector('div.base-search-card', { timeout: 8000 }).catch(() => {});
        const cards = await page.evaluate(() => [...document.querySelectorAll('div.base-search-card')].map(card => ({
          title: card.querySelector('h3')?.textContent?.trim(),
          company: card.querySelector('.base-search-card__subtitle')?.textContent?.trim(),
          link: card.querySelector('a')?.href,
          posted: card.querySelector('time')?.getAttribute('datetime'),
        })));
        for (const c of cards) {
          const id = c.link?.match(/(\d{6,})(?:[/?]|$)/)?.[1];
          if (!c.title || !id) continue;
          all.set(id, {
            key: `li:${id}`, source: 'LinkedIn', title: c.title, company: c.company,
            posted: c.posted, link: `https://sg.linkedin.com/jobs/view/${id}`,
          });
        }
      } catch (e) {
        error = e.message;
      } finally {
        await page.close();
      }
      await sleep(1500);
    }
  } finally {
    await browser.close();
  }
  const fresh = [...all.values()].filter(j => !history.has(j.key) && !LI_NOISE.test(j.title) && isTargetRole(j.title));
  const jobs = [];
  const processed = [];
  let unchecked = 0;
  for (const j of fresh) {
    const html = await linkedInDescription(j.key.slice(3));
    if (html == null) {
      // Not fetched: keep plausible titles, retry the rest tomorrow.
      if (LI_RELEVANT_TITLE.test(j.title)) {
        jobs.push({ ...j, hits: [], unchecked: true });
        unchecked++;
      }
      continue;
    }
    processed.push(j.key);
    const hits = [...new Set([...stripHtml(html).matchAll(KEYWORDS)].map(m => m[0].toUpperCase()))];
    if (hits.length) jobs.push({ ...j, hits });
    await sleep(3000);
  }
  return {
    jobs,
    processed,
    summary: { search: 'LinkedIn', found: all.size, new: jobs.length, scanned: processed.length, error: error || (unchecked ? `${unchecked} descriptions not fetched (rate limited)` : null) },
  };
}

// Public (guest) job description endpoint; returns null when rate limited.
async function linkedInDescription(id) {
  for (let i = 1; i <= 2; i++) {
    try {
      const res = await fetch(`https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${id}`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
        signal: AbortSignal.timeout(30000),
      });
      if (res.ok) {
        const html = await res.text();
        const m = html.match(/<div class="show-more-less-html__markup[^"]*">([\s\S]*?)<\/div>/);
        return m ? m[1] : html;
      }
    } catch {
      // fall through to retry
    }
    await sleep(10000 * i);
  }
  return null;
}

// ---------- report ----------

function fmtSalary(j) {
  if (j.min == null && j.max == null) return 'salary not shown';
  const k = v => `${Math.round(v / 100) / 10}k`;
  return j.min === j.max ? `$${k(j.max)}` : `$${k(j.min)}-${k(j.max)}`;
}

function fmtMcf(j) {
  const via = j.via ? ` (via ${j.via})` : '';
  return [
    `• ${j.title}`,
    `  ${j.company}${via}`,
    `  ${fmtSalary(j)} | ${j.posted} | ${j.hits.join(', ')}`,
    `  ${j.link}`,
  ].join('\n');
}

function salaryTier(j) {
  if (j.min == null && j.max == null) return 'unknown';
  const min = j.min ?? j.max;
  const max = j.max ?? j.min;
  if (min >= MIN_SALARY) return 'yes';
  if (max >= MIN_SALARY) return 'negotiable';
  return 'no';
}

function buildReport(mcf, linkedin) {
  const byPay = (a, b) => (b.core - a.core) || ((b.min ?? 0) - (a.min ?? 0)) || ((b.max ?? 0) - (a.max ?? 0));
  const tiered = mcf.jobs.map(j => ({ ...j, tier: salaryTier(j) }));
  const listed = tiered.filter(j => j.tier === 'yes' || j.tier === 'unknown').sort(byPay);
  const negotiable = tiered.filter(j => j.tier === 'negotiable').sort(byPay);
  const below = tiered.filter(j => j.tier === 'no').length;
  const direct = listed.filter(j => !j.agency);
  const agency = listed.filter(j => j.agency);

  let out = `AEM / CMS jobs - Singapore (${new Date().toISOString().slice(0, 10)})\n`;
  out += `Filter: developer / tech lead roles, salary from $${MIN_SALARY} (or not shown), posted in last ${MAX_AGE_DAYS} days, AEM/CMS in job description\n\n`;

  if (listed.length === 0 && negotiable.length === 0 && linkedin.jobs.length === 0) {
    out += 'No new matching jobs today.\n';
  }
  if (direct.length) {
    out += `== MCF - direct employers (${direct.length}) ==\n`;
    out += 'Large employers are more likely to have S Pass / EP quota.\n\n';
    out += direct.map(fmtMcf).join('\n\n') + '\n\n';
  }
  if (agency.length) {
    out += `== MCF - via recruitment agencies (${agency.length}) ==\n`;
    out += 'Ask the recruiter first: is the client open to S Pass / EP?\n\n';
    out += agency.map(fmtMcf).join('\n\n') + '\n\n';
  }
  if (negotiable.length) {
    out += `== MCF - range reaches $${MIN_SALARY}, negotiable (${negotiable.length}) ==\n\n`;
    out += negotiable.map(j => `• ${j.title} - ${j.company}${j.via ? ` (via ${j.via})` : ''} | ${fmtSalary(j)}\n  ${j.link}`).join('\n\n') + '\n\n';
  }
  if (below) out += `(${below} more new MCF match(es) paying under $${MIN_SALARY} not listed)\n\n`;
  if (linkedin.jobs.length) {
    out += `== LinkedIn (${linkedin.jobs.length}) - no salary info ==\n\n`;
    out += linkedin.jobs.map(j => {
      const tags = j.unchecked ? 'description not checked' : j.hits.join(', ');
      return `• ${j.title}\n  ${j.company}${j.posted ? ` | ${j.posted}` : ''} | ${tags}\n  ${j.link}`;
    }).join('\n\n') + '\n\n';
  }

  out += '-- Scan summary --\n';
  for (const s of [mcf.summary, linkedin.summary]) {
    const extra = s.scanned != null ? `, ${s.scanned} new postings checked` : '';
    const err = s.error ? `, error: ${s.error}` : s.errors ? `, ${s.errors} request errors` : '';
    out += `${s.search}: ${s.found} matching, ${s.new} new${extra}${err}\n`;
  }
  // Below-threshold MCF matches are recorded too, so they are not re-fetched daily.
  // LinkedIn jobs whose description was checked are recorded whether or not
  // they matched, plus unchecked ones already shown; the rest retry next run.
  const shownUnchecked = linkedin.jobs.filter(j => j.unchecked).map(j => j.key);
  const sentKeys = [...mcf.jobs.map(j => j.key), ...(linkedin.processed || []), ...shownUnchecked];
  return { text: out, sentKeys };
}

async function main() {
  console.log('Starting AEM / CMS job scan for Singapore...\n');
  const history = loadHistory();
  console.log(`Known jobs (from history): ${history.size}`);

  const mcf = await scanMcf(history).catch(e => ({ jobs: [], summary: { search: 'MyCareersFuture', found: 0, new: 0, error: e.message } }));
  const linkedin = await scanLinkedIn(history).catch(e => ({ jobs: [], summary: { search: 'LinkedIn', found: 0, new: 0, error: e.message } }));

  const { text, sentKeys } = buildReport(mcf, linkedin);
  fs.writeFileSync(FILENAME, text, 'utf-8');
  sentKeys.forEach(k => history.add(k));
  saveHistory(history);

  console.log(`\n${text}`);
  console.log(`Results written to ${FILENAME}; history size ${history.size}`);
  if (mcf.summary.error && linkedin.summary.error) process.exit(1);
}

main();
