import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseSiteList,
  parseUrlList,
  checkUrl,
  safeName,
  looksLikePdf,
  downloadOne,
  run,
  MAX_BYTES,
  MAX_URLS,
} from '../scripts/download/fetch-files.mjs';

const SITES = parseSiteList('# note\nwww.isbe.net\nopi.mt.gov # inline note\n');
const PDF = Buffer.from('%PDF-1.7\nFICTIONAL SAMPLE\n%%EOF\n');

// A pretend web: maps an address to a Response, so no real network is used.
function fakeWeb(routes) {
  const seen = [];
  const impl = async (href, init) => {
    seen.push(href);
    assert.equal(init.redirect, 'manual', 'redirects must be followed by hand');
    const route = routes[href];
    if (!route) return new Response('not found', { status: 404 });
    return route();
  };
  impl.seen = seen;
  return impl;
}

test('the real trusted-site list reads cleanly', async () => {
  const text = await readFile(new URL('../config/trusted-sites.txt', import.meta.url), 'utf8');
  const sites = parseSiteList(text);
  assert.ok(sites.size >= 1);
  assert.ok(sites.has('www.isbe.net'));
});

test('site list rejects anything but plain site names', () => {
  assert.deepEqual([...SITES], ['www.isbe.net', 'opi.mt.gov']);
  for (const bad of ['*.isbe.net', 'https://www.isbe.net', 'www.isbe.net/Documents', 'localhost', 'a b.com']) {
    assert.throws(() => parseSiteList(bad), /not a plain site name/, bad);
  }
});

test('address list splits on spaces, commas and new lines', () => {
  assert.deepEqual(parseUrlList(' a\nb, c  '), ['a', 'b', 'c']);
  assert.deepEqual(parseUrlList(undefined), []);
});

test('only https addresses on listed sites pass', () => {
  assert.equal(checkUrl('https://www.isbe.net/Documents/x.pdf', SITES).ok, true);
  assert.equal(checkUrl('https://WWW.ISBE.NET/x.pdf', SITES).ok, true);
  const refused = {
    'http://www.isbe.net/x.pdf': /https/,
    'https://isbe.net/x.pdf': /not in config/,
    'https://files.www.isbe.net/x.pdf': /not in config/,
    'https://www.isbe.net.evil.example/x.pdf': /not in config/,
    'https://user:pw@www.isbe.net/x.pdf': /user name/,
    'https://www.isbe.net:8443/x.pdf': /port/,
    'file:///etc/passwd': /https/,
    'not a url': /valid/,
  };
  for (const [url, why] of Object.entries(refused)) {
    const r = checkUrl(url, SITES);
    assert.equal(r.ok, false, url);
    assert.match(r.reason, why, url);
  }
});

test('file names are safe and end in .pdf', () => {
  assert.equal(safeName(new URL('https://www.isbe.net/Documents/34-54M-iep-goals-obj.pdf'), 0), '01_www.isbe.net_34-54M-iep-goals-obj.pdf');
  assert.equal(safeName(new URL('https://opi.mt.gov/Page%20Files/IEP%20Example.pdf'), 1), '02_opi.mt.gov_IEP_Example.pdf');
  assert.equal(safeName(new URL('https://www.isbe.net/media/10655/open'), 2), '03_www.isbe.net_open.pdf');
  const tricky = safeName(new URL('https://www.isbe.net/..%2F..%2Fetc'), 3);
  assert.equal(tricky, '04_www.isbe.net__.._etc.pdf');
  assert.ok(!tricky.includes('/'));
});

test('PDF check looks for the PDF header', () => {
  assert.equal(looksLikePdf(PDF), true);
  assert.equal(looksLikePdf(Buffer.from('<html>login</html>')), false);
});

test('follows a redirect that stays on listed sites', async () => {
  const web = fakeWeb({
    'https://www.isbe.net/a.pdf': () => new Response(null, { status: 302, headers: { location: 'https://opi.mt.gov/b.pdf' } }),
    'https://opi.mt.gov/b.pdf': () => new Response(PDF),
  });
  const { buffer, finalUrl } = await downloadOne(new URL('https://www.isbe.net/a.pdf'), SITES, web);
  assert.equal(finalUrl, 'https://opi.mt.gov/b.pdf');
  assert.deepEqual(buffer, PDF);
});

test('refuses a redirect to a site that is not listed', async () => {
  const web = fakeWeb({
    'https://www.isbe.net/a.pdf': () => new Response(null, { status: 302, headers: { location: 'https://evil.example/steal?x=1' } }),
  });
  await assert.rejects(downloadOne(new URL('https://www.isbe.net/a.pdf'), SITES, web), /not allowed/);
  assert.deepEqual(web.seen, ['https://www.isbe.net/a.pdf']);
});

test('refuses files that are too big or not PDFs', async () => {
  const big = fakeWeb({
    'https://www.isbe.net/a.pdf': () => new Response(PDF, { headers: { 'content-length': String(MAX_BYTES + 1) } }),
  });
  await assert.rejects(downloadOne(new URL('https://www.isbe.net/a.pdf'), SITES, big), /limit/);

  const html = fakeWeb({ 'https://www.isbe.net/a.pdf': () => new Response('<html>sign in</html>') });
  await assert.rejects(downloadOne(new URL('https://www.isbe.net/a.pdf'), SITES, html), /not a PDF/);
});

test('run downloads nothing when any address is refused', async () => {
  const out = await mkdtemp(join(tmpdir(), 'dl-'));
  try {
    const web = fakeWeb({ 'https://www.isbe.net/a.pdf': () => new Response(PDF) });
    const outcome = await run({
      urlsText: 'https://www.isbe.net/a.pdf https://evil.example/b.pdf',
      sitesText: 'www.isbe.net',
      outDir: out,
      fetchImpl: web,
      log: () => {},
    });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.refused.length, 1);
    assert.deepEqual(web.seen, []);
    assert.deepEqual(await readdir(out), []);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test('run saves files and a manifest', async () => {
  const out = await mkdtemp(join(tmpdir(), 'dl-'));
  try {
    const web = fakeWeb({ 'https://www.isbe.net/a.pdf': () => new Response(PDF) });
    const outcome = await run({ urlsText: 'https://www.isbe.net/a.pdf', sitesText: 'www.isbe.net', outDir: out, fetchImpl: web, log: () => {} });
    assert.equal(outcome.ok, true);
    assert.deepEqual((await readdir(out)).sort(), ['01_www.isbe.net_a.pdf', 'manifest.json']);
    const manifest = JSON.parse(await readFile(join(out, 'manifest.json'), 'utf8'));
    assert.equal(manifest[0].sha256.length, 64);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test('run refuses too many addresses', async () => {
  const urls = Array.from({ length: MAX_URLS + 1 }, (_, i) => `https://www.isbe.net/${i}.pdf`).join(' ');
  await assert.rejects(run({ urlsText: urls, sitesText: 'www.isbe.net', outDir: tmpdir(), log: () => {} }), /limit/);
});
