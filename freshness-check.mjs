// Compares the newest pollen report the city has published with what the app
// and website show, and opens, updates or closes an issue here. Without
// GITHUB_TOKEN it only prints the result. Node 20+, no dependencies.

export const COH_INDEX = 'https://www.houstonhealth.org/services/pollen-mold';
const API = (process.env.DATA_API_URL || '').trim().replace(/\/+$/, '');
export const DATA_META = API && `${API}/v1/current.json`;
export const SITE_BUILD = 'https://houstonpollen.com/build.json';
export const TITLE_PREFIX = '[Data watch]';

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/**
 * Dated report links on the city's page, newest first. Projected counts are left
 * out, and a wrong year is corrected by the weekday.
 */
export function cityReports(html, now = Date.now()) {
  const decode = (s) => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  const date = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?[\s,]*(\d{1,2})\s*,?\s*(\d{4})\b/i;
  const out = [];
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const text = decode(m[2].replace(/<[^>]*>/g, ''));
    if (!/pollen/i.test(text) || /projected/i.test(text)) continue;
    const d = text.match(date);
    if (!d) continue;
    const month = MONTHS[d[1].toLowerCase().slice(0, 3)];
    const day = Number(d[2]);
    if (day < 1 || day > 31) continue;
    let year = Number(d[3]);
    const wd = text.match(/sunday|monday|tuesday|wednesday|thursday|friday|saturday/i);
    if (wd) {
      const named = WEEKDAYS.indexOf(wd[0].toLowerCase());
      const at = (y) => new Date(Date.UTC(y, month - 1, day, 12));
      if (at(year).getUTCDay() !== named && at(year + 1).getUTCDay() === named &&
          at(year + 1).getTime() <= now + 864e5) {
        year += 1;
      }
    }
    const href = (m[1].match(/\bhref="([^"]*)"/i) || [])[1] || null;
    out.push({ date: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`, href });
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/** The newest report date listed, optionally the newest one earlier than [before]. */
export function newestCityDate(html, before = null, now = Date.now()) {
  const r = cityReports(html, now).find((x) => !before || x.date < before);
  return r ? r.date : null;
}

/** A page with projected levels only, no counts. */
export function isProjectedPage(html) {
  return /(TREE|WEED|GRASS) POLLEN[\s\S]{0,200}?projected/i.test(html);
}

/** What's wrong, if anything (empty = all caught up). */
export function findProblems({ city, cityLatest = city, data, site, errors = [] }) {
  const problems = [...errors];
  if (!errors.some((e) => e.startsWith('City'))) {
    if (!cityLatest) {
      problems.push('Couldn\'t find any dated report on the city\'s page; it may have changed.');
    } else if (data && city && city > data) {
      problems.push(`The city has published ${city}, but the app and website still show ${data}.`);
    }
  }
  if (data && site && site < data) {
    problems.push(`The app has ${data}, but the website still shows ${site}.`);
  }
  return problems;
}

/** The next step for the watch issue: 'open' | 'comment' | 'close' | 'none'. */
export function planIssue(problems, openIssue) {
  if (problems.length) return openIssue ? 'comment' : 'open';
  return openIssue ? 'close' : 'none';
}

/** Houston's calendar date now. */
export function houstonToday(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

/** [text] without the app data's address. */
export function redact(text, api = API) {
  if (!api) return text;
  const host = api.replace(/^https?:\/\//, '').split('/')[0];
  return text.replaceAll(api, '(app data)').replaceAll(host, '(app data)');
}

async function fetchWithRetry(url, as, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(`${url}${url.includes('?') ? '&' : '?'}t=${Date.now()}`, {
        headers: { 'User-Agent': 'pollenwatch' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return as === 'json' ? await res.json() : await res.text();
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 5000 * (i + 1)));
    }
  }
  throw last;
}

/** Reads the dates; a source that can't be read becomes a problem, not a crash. */
export async function readDates(fetcher = fetchWithRetry, today = houstonToday()) {
  const errors = [];
  let city = null, cityLatest = null, data = null, site = null;
  if (!DATA_META) {
    errors.push('App: the DATA_API_URL secret isn\'t set.');
  } else {
    try {
      data = (await fetcher(DATA_META, 'json')).updated || null;
      if (!data) errors.push('App: no date found.');
    } catch (e) {
      errors.push(`App: couldn't load its data (${redact(e.message)}).`);
    }
  }
  try {
    site = (await fetcher(SITE_BUILD, 'json')).dataDate || null;
    if (!site) errors.push(`Website: no date found.`);
  } catch (e) {
    errors.push(`Website: couldn't load it (${e.message}).`);
  }
  try {
    const html = await fetcher(COH_INDEX, 'text');
    const reports = cityReports(html);
    cityLatest = reports.length ? reports[0].date : null;
    // Newest report from before today, skipping projected ones.
    for (const r of reports.filter((x) => x.date < today)) {
      city = r.date;
      if (!data || r.date <= data || !r.href) break;
      const page = await fetcher(new URL(r.href, COH_INDEX).href, 'text').catch(() => '');
      if (!isProjectedPage(page)) break;
      city = null;
    }
  } catch (e) {
    errors.push(`City: couldn't load its page (${e.message}).`);
  }
  return { city, cityLatest, data, site, errors };
}

function summary({ cityLatest, data, site }) {
  return `Newest report — city: ${cityLatest ?? 'unknown'} · ` +
    `app: ${data ?? 'unknown'} · website: ${site ?? 'unknown'}`;
}

async function github(path, { method = 'GET', body } = {}) {
  const res = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`GitHub ${method} ${path}: HTTP ${res.status} ${await res.text()}`);
  return res.json();
}

async function findOpenIssue() {
  const issues = await github('/issues?state=open&per_page=100');
  return pickWatchIssue(issues);
}

/** The watch's own open issue. Anyone can open an issue here, so only the bot's count. */
export function pickWatchIssue(issues) {
  return issues.find((i) => !i.pull_request && i.user?.login === 'github-actions[bot]' &&
    i.title.startsWith(TITLE_PREFIX) && !i.title.includes('Test alert')) || null;
}

async function main() {
  const owner = process.env.GITHUB_REPOSITORY_OWNER || (process.env.GITHUB_REPOSITORY || '').split('/')[0];
  const live = Boolean(process.env.GITHUB_TOKEN && process.env.GITHUB_REPOSITORY);

  if (process.argv.includes('--test-alert')) {
    if (!live) throw new Error('--test-alert needs GITHUB_TOKEN and GITHUB_REPOSITORY');
    const issue = await github('/issues', { method: 'POST', body: {
      title: `${TITLE_PREFIX} Test alert`,
      body: `@${owner} This is a test of the daily data watch. If this reached you by email, ` +
        'alerts work. Closed automatically — nothing to do.',
    } });
    await github(`/issues/${issue.number}`, { method: 'PATCH', body: { state: 'closed' } });
    console.log(`Test alert: opened and closed issue #${issue.number}`);
    return;
  }

  const dates = await readDates();
  const problems = findProblems(dates);
  console.log(summary(dates));
  console.log(problems.length ? `Problems:\n- ${problems.join('\n- ')}` : 'All caught up.');
  if (!live) return console.log('(dry run: no GITHUB_TOKEN, no issue changes)');

  const open = await findOpenIssue();
  const step = planIssue(problems, open);
  if (step === 'open') {
    const title = `${TITLE_PREFIX} Pollen data is behind (${dates.data ?? 'unknown'} vs ${dates.city ?? 'unknown'})`;
    const issue = await github('/issues', { method: 'POST', body: {
      title,
      body: `@${owner} The daily check found a problem.\n\n- ${problems.join('\n- ')}\n\n` +
        `${summary(dates)}\n\nThis issue closes itself once everything has caught up.`,
    } });
    console.log(`Opened issue #${issue.number}`);
  } else if (step === 'comment') {
    await github(`/issues/${open.number}/comments`, { method: 'POST', body: {
      body: `@${owner} Still behind.\n\n- ${problems.join('\n- ')}\n\n${summary(dates)}`,
    } });
    console.log(`Commented on issue #${open.number}`);
  } else if (step === 'close') {
    await github(`/issues/${open.number}/comments`, { method: 'POST', body: {
      body: `Caught up — closing.\n\n${summary(dates)}`,
    } });
    await github(`/issues/${open.number}`, { method: 'PATCH', body: { state: 'closed' } });
    console.log(`Closed issue #${open.number}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(redact(String(e?.stack || e)));
    process.exit(1);
  });
}
