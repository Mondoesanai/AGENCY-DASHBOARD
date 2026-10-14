// What a single mobile Lighthouse run entitles us to say, and nothing more.
//
// R25.5. The cold email's whole premise is one measured finding. Every audit
// this system has is LAB data from ONE mobile run — `runAudit` calls PageSpeed
// with `strategy: 'mobile'` and reads `lighthouseResult` only, never
// `loadingExperience`, which is the field data from real visitors.
//
// That makes two kinds of finding, and only one of them can open a message:
//
//   STABLE   — a binary fact about the markup. Re-running gives the same
//              answer, and the owner can verify it in ten seconds.
//   VOLATILE — anything from a score or a timing. Lighthouse LCP moves by
//              seconds between runs on the same URL. Opening with a number
//              that does not reproduce is how you get corrected in the reply.
//
// And three claims that must never appear, whatever the audit says: that they
// are losing sales, that their site is broken, or that fixing it will improve
// anything by a stated amount. We measured one thing.

import { check, section, done } from './world.mjs';
import { store } from '../lib/store.js';
import { measuredObservation, composeCold, AUDIT_MAX_AGE_MS } from '../lib/campaigns.js';
import { saveSender } from '../lib/settings.js';

const URL1 = 'https://reyesironworks.test';
const prospect = (url = URL1) => ({
  name: { value: 'Omar Reyes' }, businessName: { value: 'Reyes Ironworks' },
  email: { value: 'omar@reyesironworks.test' },
  website: { value: url },
  websiteCheck: { status: 'verified-present', url, attempted: url },
});

async function seed(url, { checks = {}, scores = {}, at = Date.now() } = {}) {
  await store.set(`audit:${url}`, JSON.stringify({
    url, ok: true, at,
    scores: { performance: 34, seo: 61, accessibility: 80, bestPractices: 70, ...scores },
    // every check passing unless the caller fails one
    checks: {
      metaDescription: true, title: true, httpStatusOk: true, crawlable: true,
      viewport: true, imageAlt: true, linkText: true, hreflang: true,
      structuredData: true, contrast: true, tapTargets: true, modernImages: true,
      imageSizing: true, textCompression: true, https: true, ...checks,
    },
    vitals: { lcp: 6400, cls: 0.34, tbt: 1200 },
  }));
}

// ---------------------------------------------------------------------------
section('M1  the evidence is recorded in full, not just the finding');
await seed(URL1, { checks: { metaDescription: false } });
const obs = await measuredObservation(prospect());
check('an observation was produced', obs.ok === true, JSON.stringify(obs).slice(0, 140));
const e = obs.evidence;
check('the measured URL is stored', e.url === URL1, e.url);
check('the date is stored', typeof e.measuredAt === 'number' && e.measuredAt > 0, String(e.measuredAt));
check('the DEVICE is stored', e.device === 'mobile', String(e.device),
  'a mobile finding quoted at a desktop user is a different claim');
check('whether it is lab or field data is stored', e.dataType === 'lab', String(e.dataType),
  'lab and field data support different claims, and this system only ever has lab');
check('and it says so in words a reader would understand',
  /not field data from real visitors/.test(e.dataTypeNote || ''), e.dataTypeNote);
check('the exact finding is stored', e.check === 'metaDescription' && !!e.finding, JSON.stringify({ c: e.check, f: e.finding }));
check('the source is named', /PageSpeed/.test(e.source), e.source);

// ---------------------------------------------------------------------------
section('M2  ONLY stable findings may open a message');
// A site whose scores are terrible but whose markup is fine gives us nothing.
// This is the case that most tempts an invented defect.
await seed('https://fast-markup.test', { scores: { performance: 11, seo: 40 } });
const scoresOnly = await measuredObservation(prospect('https://fast-markup.test'));
check('a dreadful performance score alone is NOT an opening',
  scoresOnly.ok === false, JSON.stringify(scoresOnly).slice(0, 160));
check('and the refusal says to leave them alone',
  /leave them alone/.test(scoresOnly.reason), scoresOnly.reason,
  'Lighthouse timings move by seconds between runs on the same URL');
check('while still recording that we did measure', scoresOnly.measured === true);

await seed('https://no-viewport.test', { checks: { viewport: false } });
const stable = await measuredObservation(prospect('https://no-viewport.test'));
check('a missing viewport IS an opening', stable.ok === true, JSON.stringify(stable).slice(0, 120));
check('and it is marked stable', stable.evidence.stability === 'stable', stable.evidence.stability);
check('with a reason it is reproducible',
  /same answer/.test(stable.evidence.stabilityNote || ''), stable.evidence.stabilityNote);

// ---------------------------------------------------------------------------
section('M3  the reader can check it themselves');
check('the hedge tells them how to verify it',
  /confirm it yourself/.test(obs.hedge) && /view source/.test(obs.hedge),
  obs.hedge.slice(0, 120),
  'a claim they cannot check is a claim they have to trust');
check('and offers them the exit', /already in hand/.test(obs.hedge), obs.hedge.slice(-80));

// ---------------------------------------------------------------------------
section('M4  THE THREE CLAIMS IT MAY NEVER MAKE');
await saveSender({
  name: 'Test Owner', business: 'Inspiring Websites LLC',
  postalAddress: '6504 Preston Meadow Dr, Plano, TX 75024', replyTo: 'o@e.test',
});
const owner = { name: 'Test Owner', business: 'Inspiring Websites LLC', postalAddress: '6504 Preston Meadow Dr, Plano, TX 75024' };
const msg = await composeCold(prospect(), { owner, observation: obs });
check('a message was composed', msg.ok !== false, JSON.stringify(msg).slice(0, 140));
const body = `${msg.subject || ''}\n${msg.body || ''}`;

check('it does NOT claim lost sales or lost customers',
  !/losing (you )?(sales|customers|money|business)|costing you|lost revenue/i.test(body),
  body.slice(0, 160));
check('it does NOT call their site broken',
  !/\b(broken|busted|a mess|terrible|awful)\b/i.test(body), body.slice(0, 160));
check('it does NOT promise an improvement',
  !/will (increase|improve|double|boost|guarantee)|guaranteed|\d+% more/i.test(body),
  body.slice(0, 200),
  'we measured one thing; an outcome is not something a score entitles us to promise');
check('it DOES state what was observed', /meta description/i.test(body), body.slice(0, 200));

// ---------------------------------------------------------------------------
section('M5  no credible observation means no message at all');
await seed('https://perfect.test', {});
const clean = await measuredObservation(prospect('https://perfect.test'));
check('a site with nothing stable wrong gets no opening', clean.ok === false, clean.reason);
check('and the evidence of having looked is still recorded',
  clean.evidence?.url === 'https://perfect.test' && clean.evidence?.dataType === 'lab',
  JSON.stringify(clean.evidence));

const never = await measuredObservation(prospect('https://never-measured.test'));
check('a site never measured gets no opening', never.ok === false, never.reason);
check('and it names what would need measuring', never.needsAudit === 'https://never-measured.test', String(never.needsAudit));

await seed('https://stale.test', { checks: { metaDescription: false }, at: Date.now() - (AUDIT_MAX_AGE_MS + 86400000) });
const old = await measuredObservation(prospect('https://stale.test'));
check('a measurement older than the window cannot be called "when I looked"',
  old.ok === false && /too old/.test(old.reason), old.reason);

const noUrl = await measuredObservation({ name: { value: 'X' } });
check('no URL at all means nothing could have been measured',
  noUrl.ok === false && /nothing could have been measured/.test(noUrl.reason), noUrl.reason);

// ---------------------------------------------------------------------------
section('M6  NEGATIVE CONTROL — the gate can say yes');
check('these refusals are not just a function that always refuses',
  obs.ok === true && stable.ok === true && clean.ok === false,
  'two different fixtures, two different answers');

done();
