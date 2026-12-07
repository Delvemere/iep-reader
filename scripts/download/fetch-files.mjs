// Downloads public PDFs for the download-files workflow.
//
// Every address must be https and on a site listed in config/trusted-sites.txt.
// Redirects are followed by hand so each hop is checked against the same list.
// Files are saved as data only: never opened, run or committed.
//
// Usage: URLS="https://... https://..." node scripts/download/fetch-files.mjs --sites FILE --out DIR

import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MAX_BYTES = 50 * 1024 * 1024; // 50 MB per file
export const MAX_URLS = 20;
export const MAX_REDIRECTS = 5;
export const TIMEOUT_MS = 120_000;

const HOST_PATTERN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Reads the trusted-site list: one host per line, # starts a note. */
export function parseSiteList(text) {
  const sites = new Set();
  for (const [i, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.replace(/#.*$/, '').trim().toLowerCase();
    if (!line) continue;
    if (!HOST_PATTERN.test(line)) {
      throw new Error(`trusted-sites line ${i + 1} is not a plain site name: "${line}"`);
    }
    sites.add(line);
  }
  return sites;
}

/** Splits the workflow input into addresses (spaces, commas or new lines). */
export function parseUrlList(text) {
  return (text ?? '').split(/[\s,]+/).filter(Boolean);
}

/** Checks one address. Returns { ok: true, url } or { ok: false, reason }. */
export function checkUrl(raw, sites) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'not a valid address' };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'only https addresses are allowed' };
  if (url.username || url.password) return { ok: false, reason: 'addresses with a user name or password are not allowed' };
  if (url.port !== '') return { ok: false, reason: 'addresses with a port number are not allowed' };
  if (!sites.has(url.hostname)) {
    return { ok: false, reason: `${url.hostname} is not in config/trusted-sites.txt` };
  }
  return { ok: true, url };
}

/** A safe file name: number, site, and the last part of the path, ending in .pdf. */
export function safeName(url, index) {
  const last = url.pathname.split('/').filter(Boolean).pop() ?? 'file';
  let decoded;
  try {
    decoded = decodeURIComponent(last);
  } catch {
    decoded = last;
  }
  let base = decoded.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 80) || 'file';
  if (!base.toLowerCase().endsWith('.pdf')) base += '.pdf';
  return `${String(index + 1).padStart(2, '0')}_${url.hostname}_${base}`;
}

/** True when the first 1024 bytes hold a PDF header. */
export function looksLikePdf(buffer) {
  return buffer.subarray(0, 1024).includes('%PDF-');
}

/** Downloads one checked address, following only redirects to listed sites. */
export async function downloadOne(startUrl, sites, fetchImpl = fetch) {
  let current = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetchImpl(current.href, {
      redirect: 'manual',
      headers: { 'user-agent': 'iep-reader-download-job', accept: 'application/pdf,*/*;q=0.5' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) throw new Error(`redirect from ${current.hostname} had no destination`);
      const next = checkUrl(new URL(location, current).href, sites);
      if (!next.ok) throw new Error(`redirected to a site that is not allowed (${next.reason})`);
      await res.body?.cancel();
      current = next.url;
      continue;
    }

    if (!res.ok) throw new Error(`site answered ${res.status}`);

    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_BYTES) {
      await res.body?.cancel();
      throw new Error(`file is ${declared} bytes, over the ${MAX_BYTES} byte limit`);
    }

    const chunks = [];
    let total = 0;
    for await (const chunk of res.body ?? []) {
      total += chunk.length;
      if (total > MAX_BYTES) throw new Error(`file is over the ${MAX_BYTES} byte limit`);
      chunks.push(chunk);
    }
    const buffer = Buffer.concat(chunks.map((c) => Buffer.from(c)));
    if (!looksLikePdf(buffer)) throw new Error('downloaded file is not a PDF');
    return { buffer, finalUrl: current.href };
  }
  throw new Error(`more than ${MAX_REDIRECTS} redirects`);
}

/** Checks every address first; downloads nothing if any is refused. */
export async function run({ urlsText, sitesText, outDir, fetchImpl = fetch, log = console.log }) {
  const sites = parseSiteList(sitesText);
  const raw = parseUrlList(urlsText);
  if (raw.length === 0) throw new Error('no addresses given');
  if (raw.length > MAX_URLS) throw new Error(`${raw.length} addresses given; the limit is ${MAX_URLS} per run`);

  const checked = raw.map((r) => ({ raw: r, ...checkUrl(r, sites) }));
  const refused = checked.filter((c) => !c.ok);
  if (refused.length > 0) {
    for (const r of refused) log(`REFUSED ${r.raw}: ${r.reason}`);
    return { ok: false, refused, results: [] };
  }

  await mkdir(outDir, { recursive: true });
  const results = [];
  for (const [i, c] of checked.entries()) {
    const name = safeName(c.url, i);
    try {
      const { buffer, finalUrl } = await downloadOne(c.url, sites, fetchImpl);
      await writeFile(join(outDir, name), buffer, { mode: 0o644 });
      const sha256 = createHash('sha256').update(buffer).digest('hex');
      results.push({ url: c.url.href, finalUrl, file: name, bytes: buffer.length, sha256, ok: true });
      log(`OK ${c.url.href} -> ${name} (${buffer.length} bytes)`);
    } catch (err) {
      results.push({ url: c.url.href, ok: false, error: err.message });
      log(`FAILED ${c.url.href}: ${err.message}`);
    }
  }
  await writeFile(join(outDir, 'manifest.json'), JSON.stringify(results, null, 2) + '\n');
  return { ok: results.every((r) => r.ok), refused: [], results };
}

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

async function main() {
  const sitesPath = argValue('--sites') ?? 'config/trusted-sites.txt';
  const outDir = argValue('--out') ?? 'downloads';
  const outcome = await run({
    urlsText: process.env.URLS,
    sitesText: await readFile(sitesPath, 'utf8'),
    outDir,
  });

  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = ['## Downloads', ''];
    for (const r of outcome.refused) lines.push(`- Refused \`${r.raw}\`: ${r.reason}`);
    for (const r of outcome.results) {
      lines.push(r.ok ? `- OK \`${r.file}\` (${r.bytes} bytes) from ${r.url}` : `- Failed ${r.url}: ${r.error}`);
    }
    await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  }
  if (!outcome.ok) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => {
    console.error(`ERROR ${err.message}`);
    process.exitCode = 1;
  });
}
