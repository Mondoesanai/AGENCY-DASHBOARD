// The customer journey, stage by stage, with what is really true of each.
//
// R25.4. The pieces of this existed in six places and the owner could not see
// the shape of it anywhere: which stage a person is at, which stage is
// degraded, and what the system is honestly able to promise today.
//
// THE LABEL THAT MATTERS MOST. Without the `calendar.freebusy` grant the
// system cannot read the owner's real availability, so it cannot offer a time
// it knows is free and cannot create a confirmed event. What the form takes in
// that state is a CALL REQUEST — somebody asking for a time — and calling that
// "booked" on a screen is how the owner finds out on the day that two people
// were promised the same hour. The wording is derived from the capability, not
// configured, so it cannot drift out of step with what the grant allows.

import { CHANNEL } from './acquisition-readiness.js';

export const STAGE_STATE = Object.freeze({
  WORKING: 'working',
  DEGRADED: 'degraded',
  BLOCKED: 'blocked',
  IDLE: 'idle',
});

/**
 * What the booking step can honestly call its own output.
 *
 * `booked` requires reading free/busy AND writing an event. Anything less is a
 * request, and says so.
 */
export function bookingLanguage({ canReadFreeBusy, canCreateEvent }) {
  if (canReadFreeBusy && canCreateEvent) {
    return {
      noun: 'booked',
      heading: 'Your call is confirmed.',
      dashboard: 'Confirmed booking',
      state: STAGE_STATE.WORKING,
      why: 'Real availability is read before a time is offered, and the event is created on the calendar.',
    };
  }
  return {
    noun: 'call request',
    heading: 'We have your request.',
    dashboard: 'Call request — NOT a confirmed booking',
    state: STAGE_STATE.DEGRADED,
    why: canCreateEvent
      ? 'Free/busy cannot be read, so no offered time is known to be free. The form takes a request and a person confirms it.'
      : 'The calendar cannot be read or written, so nothing can be confirmed automatically.',
  };
}

/**
 * The seven stages, with the real production trigger for each.
 *
 * `counts` come from the funnel counters. A counter that cannot be read is
 * null and renders as "—", never as 0.
 */
export async function customerJourney({ env = process.env } = {}) {
  const { store } = await import('./store.js');
  const num = async (k) => {
    try { const v = await store.get(k); return v == null ? 0 : (Number(v) || 0); } catch { return null; }
  };

  // What the Google grant actually permits, read rather than assumed.
  const { grantedScopes, missingCapabilities } = await import('./google.js');
  const g = await grantedScopes({ env });
  const missing = g.granted != null ? missingCapabilities(g.granted) : null;
  const canReadFreeBusy = missing != null && !missing.some((m) => /freebusy/i.test(m.calls || m.add || ''));
  const canCreateEvent = missing != null && !missing.some((m) => /events\.insert|create/i.test(m.calls || ''));
  const lang = bookingLanguage({ canReadFreeBusy, canCreateEvent });

  // The REAL keys, from lib/funnel.js:FUNNEL. The first version of this read
  // 'funnel:provider-accepted' and 'funnel:reply-received', which nothing
  // writes -- they would have shown 0 for ever.
  const [invited, visited, submitted, booked, attended, won] = await Promise.all([
    num('funnel:invitation-sent'),
    num('funnel:form-visit'),
    num('funnel:request-submitted'),
    num('funnel:booking-confirmed'),
    num('funnel:call-attended'),
    num('funnel:sale-won'),
  ]);
  // Replies have no running total: they are stored individually by
  // lib/replies.js. Reported as uncounted rather than as zero.
  const replied = null;

  const stages = [
    {
      id: 'contacted',
      name: 'A business is contacted',
      what: 'One cold email, to a business in the confirmed target segment with a measured finding worth opening on.',
      trigger: 'POST /api/admin?do=campaign-run',
      count: invited,
      countMeans: 'accepted by the sending provider',
      state: invited === 0 ? STAGE_STATE.IDLE : STAGE_STATE.WORKING,
    },
    {
      id: 'replied',
      name: 'They reply',
      what: 'The reply lands in the inbox and is classified. An opt-out is honoured here and never reaches a human queue.',
      trigger: 'POST /api/collect?hook=delivery, then lib/replies.js',
      count: replied,
      countMeans: 'replies received',
      state: replied === 0 ? STAGE_STATE.IDLE : STAGE_STATE.WORKING,
    },
    {
      id: 'form',
      name: 'They open one branded form',
      what: 'A single page, pre-filled with what we already know, so nobody is asked twice for their own business name.',
      trigger: 'public/request.html, served at /request.html',
      count: visited,
      countMeans: 'form visits',
      state: visited === 0 ? STAGE_STATE.IDLE : STAGE_STATE.WORKING,
    },
    {
      id: 'time',
      name: 'They pick a time that is really free',
      what: canReadFreeBusy
        ? 'Candidate times come from the owner\'s rules, minus everything busy on the real calendar, minus the weekly preview cap.'
        : 'NOT AVAILABLE. Free/busy cannot be read, so no time can be offered as known-free. The form falls back to taking a request.',
      trigger: 'GET /api/collect?hook=slots → lib/scheduling-google.js',
      count: submitted,
      countMeans: 'requests submitted',
      state: canReadFreeBusy ? STAGE_STATE.WORKING : STAGE_STATE.BLOCKED,
      blockedBy: canReadFreeBusy ? null : 'the calendar.freebusy scope',
    },
    {
      id: 'confirmed',
      name: `The result: ${lang.noun}`,
      what: lang.why,
      trigger: 'POST /api/collect?hook=booking → lib/bookings.js',
      count: booked,
      countMeans: canReadFreeBusy ? 'provider-confirmed bookings' : 'call requests taken (NOT confirmed bookings)',
      state: lang.state,
      language: lang,
    },
    {
      id: 'preview',
      name: 'The owner builds the preview',
      what: 'Every confirmed slot owes somebody a custom preview. This is the step the whole funnel is capped by.',
      trigger: 'lib/previews.js — the preview queue',
      count: null,
      countMeans: 'previews owed',
      state: STAGE_STATE.IDLE,
    },
    {
      id: 'call',
      name: 'The call happens, and has an outcome',
      what: 'Attended or not, won or not. A verbal yes is not a sale and is not counted as one.',
      trigger: 'lib/bookings.js — attendance and outcome recorded by the owner',
      count: attended,
      countMeans: 'calls attended',
      state: attended === 0 ? STAGE_STATE.IDLE : STAGE_STATE.WORKING,
      won,
    },
  ];

  return {
    stages,
    booking: lang,
    google: { configured: g.configured, readable: g.granted != null, missing, error: g.error || null },
    // The one sentence the owner needs if booking is degraded.
    headline: lang.state === STAGE_STATE.WORKING
      ? 'The journey is complete end to end.'
      : `Booking is degraded: the form can only take a ${lang.noun}. ${lang.why}`,
  };
}

/**
 * Why the stated target does not fit the available hours.
 *
 * Reuses the funnel arithmetic rather than restating it, and keeps the
 * assumed rates visibly separate from anything measured — the whole point is
 * that the owner can see which numbers are guesses and change them.
 */
export async function capacityExplainer() {
  const {
    targetVsCapacity, previewCapacity, ASSUMED_RATES, measuredRates,
    getRateOverrides, resolveRate,
  } = await import('./funnel-math.js');
  const overrides = await getRateOverrides();
  const measured = await measuredRates();
  // The capacity arithmetic uses the resolved show rate, not the default —
  // otherwise an owner who corrects the show rate sees the table change and
  // the verdict above it stay the same, which reads as the screen ignoring him.
  const showResolved = resolveRate('show', {
    measured: measured.readable ? measured.rates.show : null,
    override: overrides.show,
  });
  const tc = targetVsCapacity({ showRate: showResolved.value });
  const cap = previewCapacity();

  return {
    capacity: cap,
    verdict: tc.verdict,
    floor: tc.floor,
    target: tc.target,
    options: tc.options,
    // Every rate, with whether it is an estimate or something observed. The
    // editable ones are the estimates; a measured rate is not a setting.
    rates: Object.entries(ASSUMED_RATES).map(([k, a]) => {
      const obs = measured.readable ? measured.rates[k] : null;
      const r = resolveRate(k, { measured: obs, override: overrides[k] });
      return {
        key: k,
        // The label of the rate ACTUALLY IN USE — MEASURED, YOUR ESTIMATE, or
        // my default. Printing a.label here would show ESTIMATE even after the
        // owner had corrected it, which is the screen lying about its own input.
        label: r.label,
        definition: a.definition,
        inUse: r.value,
        inUsePercent: `${Math.round(r.value * 1000) / 10}%`,
        // What it would fall back to if the override were removed.
        defaultValue: a.value,
        defaultPercent: `${Math.round(a.value * 1000) / 10}%`,
        overridden: !!overrides[k],
        overriddenBy: overrides[k]?.by || null,
        source: r.source,
        replacedBy: a.replacedBy,
        editable: r.label !== 'MEASURED',
        observed: obs && obs.denominator > 0 ? obs.observed : null,
        observedNote: obs ? obs.note : 'nothing observed yet',
        enoughToTrust: obs ? obs.enoughToTrust : false,
      };
    }),
    measuredReadable: measured.readable,
    note: 'Everything labelled ESTIMATE is a guess and is editable. A measured rate is not a setting — '
      + 'it is what happened, and it only replaces the estimate once there is enough of it.',
  };
}
