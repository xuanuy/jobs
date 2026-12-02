# jobs - daily AEM / CMS job scan (Singapore)

@progress.md

## What runs
- `.github/workflows/scan-aem-jobs.yml`: daily 01:00 UTC (9AM SGT) -> `node scripts/scan-aem-jobs.mjs`,
  commits `aem_jobs_YYYYMMDD.md`, `.aem_job_history.json`, `.mcf_checked.json`.
- `.github/workflows/send-to-telegram.yml`: on scan completion, sends the newest report via `send_telegram.py`
  (secrets `TELEGRAM_TOKEN`, `TELEGRAM_CHAT_ID`). Report is plain text (no Telegram parse_mode).

## Scanner design
- MyCareersFuture public API (`api.mycareersfuture.gov.sg/v2`): `POST /search` matches mostly on title, so it
  searches many generic titles, then fetches `GET /jobs/{uuid}` and keeps jobs whose description mentions
  AEM / enterprise CMS keywords. Salary vs `MIN_SALARY` (default 8000): min >= floor or no salary shown -> listed;
  range only reaches the floor -> short "negotiable" list; below -> counted only. Age <= `MAX_AGE_DAYS` (30).
- Target roles = developer up to tech lead (`ROLE_TITLE` / `EXCLUDED_TITLE`, applied to titles before fetching
  descriptions); architect, PM, marketing, intern roles are excluded by owner choice (2026-12-02).
- Agencies flagged by SSIC 78xxx, name pattern, or `isPostedOnBehalf`.
- LinkedIn guest search via Playwright + guest description endpoint `/jobs-guest/jobs/api/jobPosting/{id}`.
- Both APIs rate-limit (HTTP 429): keep concurrency low; `.mcf_checked.json` caches non-matching MCF postings so
  daily runs only fetch new ones. Indeed / JobsDB were dropped (blocked the scraper).
- "AEM SINGAPORE" / "AEM HOLDINGS" is a semiconductor company: excluded.

## Context
Owner is a foreigner on S Pass in Singapore: MCF "apply" needs citizen/PR Singpass, so MCF is used as a lead list
and applications go via LinkedIn / company site / recruiter. Employers need S Pass quota (10% of workforce in
services), so large direct employers are preferred.

## Conventions
- Code comments and docs in English. Commits: one line, no AI attribution. Commit locally; owner pushes.
- Local test: run from a scratch copy (the script writes report/history files to the cwd).
