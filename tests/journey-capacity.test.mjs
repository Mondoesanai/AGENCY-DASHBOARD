// "Call request" is not "booked", and a guess is not a measurement.
//
// R25.4. Two claims the dashboard must never make:
//
//   1. That a time is BOOKED when free/busy could not be read. Without that
//      grant no offered time is known to be free, so what the form takes is a
//      request — and calling it booked is how the owner finds out on the day
//      that two people were promised the same hour.
//
//   2. That a planning rate is measured when somebody typed it in. Three of
//      the four rates behind the whole funnel are guesses, and which is which
//      has to survive being edited.

import { check, section, done } from './world.mjs';
import { store } from '../lib/store.js';
import { bookingLanguage, customerJourney, capacityExplainer, STAGE_STATE } from '../lib/journey.js';
import {
  ASSUMED_RATES, resolveRate, setRateOverride, clearRateOverride, getRateOverrides,
} from '../lib/funnel-math.js';

// ---------------------------------------------------------------------------
section('K1  the booking wording is DERIVED from the capability, never configured');
const full = bookingLanguage({ canReadFreeBusy: true, canCreateEvent: true });
check('with both capabilities it is "booked"', full.noun === 'booked', full.noun);
check('and the state is working', full.state === STAGE_STATE.WORKING, full.state);

const noFreeBusy = bookingLanguage({ canReadFreeBusy: false, canCreateEvent: true });
check('WITHOUT free/busy it is a "call request"', noFreeBusy.noun === 'call request', noFreeBusy.noun);
check('the public heading does not say confirmed',
  !/confirm/i.test(noFreeBusy.heading), noFreeBusy.heading);
check('and the dashboard label says so in capitals',
  /NOT a confirmed booking/.test(noFreeBusy.dashboard), noFreeBusy.dashboard,
  'this is the line that stops two people being promised the same hour');
check('it is degraded, not blocked — a request is still worth taking',
  noFreeBusy.state === STAGE_STATE.DEGRADED, noFreeBusy.state);

const nothing = bookingLanguage({ canReadFreeBusy: false, canCreateEvent: false });
check('with neither capability it is still only a request', nothing.noun === 'call request', nothing.noun);

// ---------------------------------------------------------------------------
section('K2  the journey reports what is really true today');
const j = await customerJourney({ env: {} });
check('it has the seven stages', j.stages.length === 7, String(j.stages.length));
check('every stage names its production trigger',
  j.stages.every((s) => !!s.trigger && s.trigger.length > 5),
  j.stages.map((s) => s.trigger).join(' | ').slice(0, 120));
check('every stage says what its number MEANS',
  j.stages.every((s) => !!s.countMeans), 'a bare number nobody can interpret is not information');

const time = j.stages.find((s) => s.id === 'time');
check('with no Google grant, picking a real time is BLOCKED',
  time.state === STAGE_STATE.BLOCKED, time.state);
check('and it names what blocks it', /freebusy/i.test(time.blockedBy || ''), String(time.blockedBy));

const confirmed = j.stages.find((s) => s.id === 'confirmed');
check('and the result stage is named "call request", not "booked"',
  /call request/.test(confirmed.name) && !/^The result: booked/.test(confirmed.name), confirmed.name);
check('its count is labelled as NOT confirmed bookings',
  /NOT confirmed bookings/.test(confirmed.countMeans), confirmed.countMeans);
check('the headline says booking is degraded', /degraded/.test(j.headline), j.headline.slice(0, 90));

section('K2b  a counter that cannot be read is not zero');
const realGet = store.get;
store.get = async (k) => { if (String(k).startsWith('funnel:')) throw new Error('KV down'); return realGet.call(store, k); };
const blind = await customerJourney({ env: {} });
store.get = realGet;
check('unreadable counters come back as null, not 0',
  blind.stages.filter((s) => s.id !== 'preview').every((s) => s.count === null),
  JSON.stringify(blind.stages.map((s) => s.count)),
  '"I could not count" and "none" lead to opposite decisions');

// ---------------------------------------------------------------------------
section('K3  precedence: measured beats owner-set beats my default');
const base = ASSUMED_RATES.close.value;
const mine = resolveRate('close', {});
check('with nothing set, my documented default is used', mine.value === base, String(mine.value));
check('and it is labelled an estimate', mine.label === 'ESTIMATE', mine.label);

const owned = resolveRate('close', { override: { value: 0.5, by: 'mondo' } });
check('an owner override beats my default', owned.value === 0.5, String(owned.value));
check('and is labelled as HIS estimate, not measured',
  owned.label === 'YOUR ESTIMATE', owned.label,
  'a number somebody typed must never render as a measurement');

const measured = resolveRate('close', {
  override: { value: 0.5, by: 'mondo' },
  measured: { enoughToTrust: true, observed: 0.2, numerator: 4, denominator: 20, definition: 'x' },
});
check('a MEASURED rate with enough sample beats both', measured.value === 0.2, String(measured.value));
check('and is labelled measured', measured.label === 'MEASURED', measured.label);
check('with its denominator stated', /4 of 20/.test(measured.source), measured.source);

const thin = resolveRate('close', {
  override: { value: 0.5, by: 'mondo' },
  measured: { enoughToTrust: false, observed: 1.0, numerator: 1, denominator: 1, definition: 'x', note: '1 of 1' },
});
check('one observation out of one does NOT become the rate',
  thin.value === 0.5 && thin.label === 'YOUR ESTIMATE',
  `${thin.value} / ${thin.label}`,
  'a 100% close rate from a single call would divide the whole funnel by one');

// ---------------------------------------------------------------------------
section('K4  setting a rate is bounded, and it moves the verdict');
check('a rate of 0 is refused', (await setRateOverride('close', 0)).ok === false,
  'a zero rate makes the required volume infinite');
check('a rate above 1 is refused', (await setRateOverride('close', 1.4)).ok === false);
check('a non-number is refused', (await setRateOverride('close', 'lots')).ok === false);
check('an unknown rate is refused', (await setRateOverride('invented', 0.5)).ok === false);

const before = await capacityExplainer();
const beforeBookings = before.floor.confirmedBookings;
check('the show rate starts at my default',
  before.rates.find((r) => r.key === 'show').label === 'ESTIMATE');

await setRateOverride('show', 0.5, { by: 'mondo' });
const after = await capacityExplainer();
const showRow = after.rates.find((r) => r.key === 'show');
check('the table shows the rate IN USE, not the default',
  showRow.inUsePercent === '50%', showRow.inUsePercent);
check('labelled as the owner\'s estimate', showRow.label === 'YOUR ESTIMATE', showRow.label);
check('while still showing what it would fall back to',
  showRow.defaultPercent === '70%', showRow.defaultPercent);
check('AND the verdict above the table moved with it',
  after.floor.confirmedBookings > beforeBookings,
  `${beforeBookings} → ${after.floor.confirmedBookings} bookings`,
  'a table that changes while the verdict above it does not reads as the screen ignoring you');

await clearRateOverride('show');
const reset = await capacityExplainer();
check('resetting returns to the documented default',
  reset.rates.find((r) => r.key === 'show').inUsePercent === '70%'
  && reset.floor.confirmedBookings === beforeBookings,
  JSON.stringify({ pct: reset.rates.find((r) => r.key === 'show').inUsePercent, b: reset.floor.confirmedBookings }));
check('and no override remains', !(await getRateOverrides()).show, JSON.stringify(await getRateOverrides()));

// ---------------------------------------------------------------------------
section('K5  the capacity verdict still states the real conflict');
const cap = await capacityExplainer();
check('four calls needs six bookings and 24h', cap.floor.confirmedBookings === 6 && cap.floor.previewHours === 24,
  JSON.stringify(cap.floor));
check('six calls needs nine and 36h', cap.target.confirmedBookings === 9 && cap.target.previewHours === 36,
  JSON.stringify(cap.target));
check('against 20 hours', cap.capacity.hoursPerWeek === 20, String(cap.capacity.hoursPerWeek));
check('and it says the FLOOR is already over capacity',
  /FLOOR is already over capacity/.test(cap.verdict), cap.verdict.slice(0, 100));
check('with three options, each carrying a number',
  cap.options.length === 3 && cap.options.every((o) => /\d/.test(o.requires)),
  cap.options.map((o) => o.requires).join(' | ').slice(0, 140));
check('and the lower-target option reads as English',
  / 1 sale$/.test(cap.options[2].unlocks), cap.options[2].unlocks,
  '"about 1 sales" is the kind of thing that makes an owner distrust the rest of the number');

section('K5b  every rate says plainly whether it is editable');
check('estimates are editable', cap.rates.every((r) => r.editable === true),
  'nothing is measured yet, so all four are still guesses the owner may correct');
check('and each states its own denominator',
  cap.rates.every((r) => /÷/.test(r.definition)),
  cap.rates.map((r) => r.definition).join(' | ').slice(0, 120));



// ---------------------------------------------------------------------------
section('K6  every counter on the screen is one something really writes');
// R25.6 — the first version of this screen invented six key names
// ('funnel:provider-accepted' and friends) that nothing anywhere writes. Every
// one would have read 0 for ever: correct today, because nothing has sent, and
// silently wrong the moment anything did.
import { COUNTERS, sendCounts } from '../lib/acquisition-setup.js';
import { FUNNEL } from '../lib/funnel.js';
import { DELIVERY_EVENTS } from '../lib/outreach-email.js';

const srcFiles = ['lib/outreach-email.js', 'lib/campaign-runner.js', 'lib/bookings.js',
  'lib/preview-request.js', 'lib/funnel.js', 'lib/previews.js'];
const { readFile } = await import('node:fs/promises');
const allSrc = (await Promise.all(srcFiles.map((f) =>
  readFile(new URL(`../${f}`, import.meta.url), 'utf8').catch(() => '')))).join('\n');

for (const [name, def] of Object.entries(COUNTERS)) {
  if (!def.key) {
    check(`${name} is honestly declared as NOT counted`,
      def.writtenBy === null || def.alwaysZero === true,
      'a counter with no writer must say so, not show 0');
    continue;
  }
  // The funnel keys are written as `funnel:${event}` from the FUNNEL vocabulary,
  // so the event name is what appears in source, not the full key.
  const bare = def.key.replace(/^funnel:/, '');
  const isFunnelEvent = Object.values(FUNNEL).includes(bare);
  // delivery counters are written as `delivery:count:${type}`, so the literal
  // key never appears -- match the family plus a real event name instead.
  const dm = def.key.match(/^delivery:count:(.+)$/);
  const isDelivery = !!dm && allSrc.includes('delivery:count:')
    && (Object.values(DELIVERY_EVENTS).includes(dm[1]) || allSrc.includes(def.key));
  check(`${name} (${def.key}) is really written somewhere`,
    isFunnelEvent || isDelivery || allSrc.includes(def.key),
    isFunnelEvent ? `FUNNEL event "${bare}"` : isDelivery ? `delivery event "${dm[1]}"` : def.key);
  check(`and ${name} names what writes it`, !!def.writtenBy, String(def.writtenBy));
}

section('K6b  an uncounted thing renders as "not counted", never as zero');
const c = await sendCounts();
check('replies are marked uncounted', c.replied.counted === false && c.replied.value === null,
  JSON.stringify(c.replied));
check('and accepted IS counted', c.accepted.counted === true, JSON.stringify(c.accepted));
check('simulated is always zero and says why',
  c.simulated.value === 0 && /[Nn]ever counted as sent/.test(c.simulated.means), c.simulated.means);
check('no two counters share a key',
  new Set(Object.values(COUNTERS).filter((d) => d.key).map((d) => d.key)).size
    === Object.values(COUNTERS).filter((d) => d.key).length,
  'two names over one number is how a figure gets double-counted');

done();
