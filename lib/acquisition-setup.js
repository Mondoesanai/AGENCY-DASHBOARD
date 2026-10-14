// One call that answers the six questions, for all three channels.
//
// R25.3. The owner's questions are: What is running? What is blocked? What
// happened to the last lead? How many real messages went out? Did someone
// reply? What is mine to do? None of those should require reading a log, and
// none of them should require four round trips to render.
//
// THE COUNTING RULE THIS FILE ENFORCES
// ------------------------------------
// "Sent" means a provider accepted it. Not queued, not composed, not
// simulated, not attempted. Those are counted too, and separately, because a
// dashboard that adds them together is how "we contacted 400 businesses"
// comes to mean "we wrote 400 drafts". Zero accepted sends must read as zero
// however much machinery ran.

import { store } from './store.js';
import {
  CHANNEL, STAGE, STAGE_LABEL, STAGE_MEANING, stageFor, annotate, verificationEvidence,
} from './acquisition-readiness.js';
import { getControl, controlAudit, liveBlockers, MODE, MODE_LABEL, MODE_MEANING, SENDING_MODES } from './outreach-control.js';

/**
 * Real provider-accepted sends, counted apart from everything else.
 *
 * Each number has one meaning and they are never added together. A value that
 * cannot be read comes back null, not zero — "I could not count" and "none"
 * lead to opposite decisions.
 */
/**
 * Each count, the key it really lives under, and WHAT WRITES IT.
 *
 * R25.6 — the first version of this invented six key names
 * (`funnel:provider-accepted` and friends) that nothing anywhere writes. Every
 * one would have read 0 for ever: correct today, because nothing has sent, and
 * silently wrong the moment anything did. A dashboard that cannot distinguish
 * "none happened" from "nobody counts this" is worse than one that shows
 * nothing at all, because it looks like an answer.
 *
 * `writtenBy: null` means exactly that — not counted yet — and renders as "not
 * counted", never as a number.
 */
export const COUNTERS = Object.freeze({
  accepted: {
    key: 'funnel:invitation-sent',
    writtenBy: 'lib/outreach-email.js:sendProspectEmail, after the provider accepts',
    means: 'the provider accepted it. This is the only number that means a message really went out.',
  },
  bounced: {
    key: 'delivery:count:bounced',
    writtenBy: 'lib/outreach-email.js:applyDeliveryEvent, from the provider webhook',
    means: 'accepted by the provider, then rejected by the recipient\'s server.',
  },
  softBounced: {
    key: 'delivery:count:soft-bounce',
    writtenBy: 'lib/outreach-email.js:applyDeliveryEvent, from the provider webhook',
    means: 'a temporary rejection. Not a permanent failure, and not a delivery.',
  },
  complained: {
    key: 'delivery:count:complained',
    writtenBy: 'lib/outreach-email.js:applyDeliveryEvent, from the provider webhook',
    means: 'somebody marked it as spam. The most expensive number on this screen.',
  },
  formVisits: {
    key: 'funnel:form-visit',
    writtenBy: 'lib/preview-request.js, when the request page is opened',
    means: 'the request page was opened.',
  },
  submitted: {
    key: 'funnel:request-submitted',
    writtenBy: 'lib/preview-request.js, on submission',
    means: 'the form was filled in. NOT a booking.',
  },
  booked: {
    key: 'funnel:booking-confirmed',
    writtenBy: 'lib/bookings.js, only on a provider confirmation',
    means: 'a time the calendar provider confirmed.',
  },
  refused: {
    key: 'outreach:count:refused',
    writtenBy: 'lib/campaign-runner.js, when a gate declines a send',
    means: 'a gate said no — consent, suppression, segment, readiness. Not sent, and correctly so.',
  },
  suppressed: {
    key: 'outreach:count:suppressed',
    writtenBy: 'lib/campaign-runner.js, when the recipient is on the do-not-contact list',
    means: 'on the do-not-contact list. Never attempted.',
  },
  replied: {
    key: null,
    writtenBy: null,
    means: 'a human answered. Replies are stored individually in lib/replies.js and shown on the Replies tab; there is no running total yet.',
  },
  simulated: {
    key: null,
    writtenBy: null,
    means: 'messages produced by tests against a fake provider. Never counted as sent, and never stored anywhere.',
    alwaysZero: true,
  },
});

/**
 * Real counts, each with its own meaning. Never added together.
 *
 * A value that cannot be read comes back null, not zero — "I could not count"
 * and "none" lead to opposite decisions.
 */
export async function sendCounts() {
  const out = {};
  let unreadable = false;
  for (const [name, def] of Object.entries(COUNTERS)) {
    if (def.alwaysZero) { out[name] = { value: 0, counted: true, means: def.means }; continue; }
    if (!def.key) { out[name] = { value: null, counted: false, means: def.means }; continue; }
    try {
      const v = await store.get(def.key);
      out[name] = { value: v == null ? 0 : (Number(v) || 0), counted: true, means: def.means, writtenBy: def.writtenBy };
    } catch {
      out[name] = { value: null, counted: true, unreadable: true, means: def.means };
      unreadable = true;
    }
  }
  out.unreadable = unreadable;
  return out;
}

/** The most recent thing that happened to a lead, in one sentence. */
export async function lastLead() {
  try {
    const { recent } = await import('./funnel.js');
    const r = await recent(12);
    const events = (r && r.events) || [];
    if (!events.length) return { known: true, any: false, text: 'No lead events recorded yet.' };
    const e = events[0];
    return {
      known: true,
      any: true,
      at: e.at || null,
      kind: e.kind || e.type || 'event',
      text: `${e.kind || e.type || 'event'}${e.detail ? ` — ${String(e.detail).slice(0, 120)}` : ''}`,
      recent: events.slice(0, 6),
    };
  } catch (err) {
    return { known: false, why: 'the funnel events could not be read' };
  }
}

/** Is a channel's code actually wired to a production entry point? */
export const PRODUCTION_TRIGGER = Object.freeze({
  [CHANNEL.EMAIL]: {
    trigger: 'POST /api/admin?do=campaign-run',
    alsoReachedBy: 'the campaign runner is also callable per-campaign from the Campaigns tab',
    queue: 'POST /api/admin?do=campaign-enrol-queue → lib/jobs.js → drained by lib/tick.js',
    webhook: 'POST /api/collect?hook=delivery (bounces, complaints, replies)',
    unsubscribe: 'GET /api/collect?hook=optin and the signed one-click link in every message',
  },
  [CHANNEL.SMS]: {
    trigger: 'POST /api/admin?do=sms-send',
    webhook: 'POST /api/collect?hook=sms (inbound), POST /api/collect?hook=sms-status (delivery receipts)',
    stop: 'STOP/HELP handled in lib/sms-inbound.js, reached from the inbound hook',
  },
  [CHANNEL.BOOKING]: {
    trigger: 'GET /api/collect?hook=slots → POST /api/collect?hook=booking',
    form: 'public/request.html',
  },
});

/** Everything the setup screen needs, for one channel. */
async function channelSetup(channel, { env }) {
  const [control, live, evidence, audit] = await Promise.all([
    getControl(channel),
    liveBlockers(channel, { env }),
    verificationEvidence(channel),
    controlAudit(channel, { limit: 10 }),
  ]);
  const blockers = annotate(live.blockers);
  const stage = stageFor({
    blockers: live.blockers,
    mode: control.mode,
    evidence,
    engineering: true,
  });
  const yours = blockers.filter((b) => b.yours && !b.ownerDecision);
  const mine = blockers.filter((b) => !b.yours);

  return {
    channel,
    stage,
    stageLabel: STAGE_LABEL[stage],
    stageMeaning: STAGE_MEANING[stage],
    mode: control.mode,
    modeLabel: MODE_LABEL[control.mode] || control.mode,
    modeMeaning: MODE_MEANING[control.mode] || '',
    sending: SENDING_MODES.includes(control.mode),
    since: control.since || null,
    changedBy: control.by || null,
    reason: control.reason || '',
    designatedRecipients: control.designatedRecipients || [],
    pilot: control.pilot || null,
    blockers,
    yoursCount: yours.length,
    mineCount: mine.length,
    // The honest summary line for the top of the card.
    headline: blockers.filter((b) => b.code !== 'outreach-off').length === 0
      ? (SENDING_MODES.includes(control.mode)
        ? `Running — ${MODE_LABEL[control.mode]}`
        : 'Everything is in place. Starting it is yours.')
      : `${yours.length} thing${yours.length === 1 ? '' : 's'} for you, ${mine.length} for the system`,
    verification: {
      designated: evidence.designated || null,
      designatedComplete: evidence.designatedComplete,
      live: evidence.live || null,
      // Said plainly so a passing suite is never mistaken for a working channel.
      note: evidence.designatedComplete
        ? 'A real message reached a nominated recipient, and the reply and opt-out were handled.'
        : 'No real message has completed send → delivery → reply → opt-out. Local tests prove our side of the contract only.',
    },
    productionTrigger: PRODUCTION_TRIGGER[channel] || null,
    recentChanges: audit,
  };
}

export async function acquisitionSetup({ env = process.env } = {}) {
  const { customerJourney, capacityExplainer } = await import('./journey.js');
  const [email, sms, booking, counts, lead, journey, capacity] = await Promise.all([
    channelSetup(CHANNEL.EMAIL, { env }),
    channelSetup(CHANNEL.SMS, { env }),
    channelSetup(CHANNEL.BOOKING, { env }),
    sendCounts(),
    lastLead(),
    customerJourney({ env }),
    capacityExplainer(),
  ]);

  const channels = { email, sms, booking };
  const anySending = Object.values(channels).some((c) => c.sending);

  // Derived here, from the blockers the real checks just produced, so the
  // list and the cards can never disagree about what is outstanding.
  const setupList = buildSetupList(channels);

  return {
    at: Date.now(),
    channels,
    counts,
    lastLead: lead,
    journey,
    capacity,
    setupList,
    setupListSummary: setupListSummary(setupList, channels),
    // The six questions, answered at the top so nobody has to assemble them.
    answers: {
      whatIsRunning: anySending
        ? Object.values(channels).filter((c) => c.sending).map((c) => `${c.channel}: ${c.modeLabel}`).join(', ')
        : 'Nothing is sending. No outreach of any kind is switched on.',
      whatIsBlocked: Object.values(channels)
        .filter((c) => c.blockers.some((b) => b.code !== 'outreach-off'))
        .map((c) => `${c.channel}: ${c.headline}`)
        .join(' · ') || 'Nothing is blocked.',
      lastLead: lead.known ? lead.text : lead.why,
      realMessagesOut: counts.unreadable
        ? 'Some counters could not be read, so no total is shown.'
        : `${counts.accepted.value} accepted by a provider. ${counts.refused.value} refused and ${counts.suppressed.value} suppressed — neither of which were sent.`,
      anyReplies: 'Replies are listed individually on the Replies tab; there is no running total yet.',
      yourMove: Object.values(channels).flatMap((c) => c.blockers.filter((b) => b.yours).map((b) => ({ channel: c.channel, ...b }))),
    },
  };
}

/**
 * The owner's account-setup list, in the order worth doing it (R25.9).
 *
 * DERIVED, NEVER WRITTEN BY HAND. Every step comes from a blocker that
 * `sendReadiness`, `smsReadiness` or the Google capability check actually
 * emitted a moment ago. A hand-written list drifts from what the software
 * checks, and then sends the owner off to do something that was already done —
 * or worse, leaves out the one thing that is really stopping him.
 *
 * TWO RULES IT HAS TO KEEP:
 *
 *  1. NO DUPLICATES. Three missing Twilio variables are three blockers and ONE
 *     errand: open an account and set all three. They collapse into a single
 *     step that lists what it covers. A list that asks the owner to open the
 *     same account three times teaches him to skim it.
 *
 *  2. NO FICTION. A step exists only while its blocker does. When CRON_SECRET
 *     is set, the unsubscribe-signing step is simply absent — not greyed out,
 *     not "already done", absent — because the check it came from no longer
 *     fires.
 *
 * THE ORDER is the fastest honest route to the first real email: the channel
 * that can produce a paying client first, and within it the cheapest actions
 * first, so he can clear four things in the dashboard before deciding whether
 * to pay for anything. Ordering is from the explicit EFFORT field, never
 * guessed from the wording.
 */
const CHANNEL_ORDER = Object.freeze({ email: 0, booking: 1, sms: 2 });

export const EFFORT_LABEL = Object.freeze({
  0: 'in this dashboard',
  1: 'a value in Vercel',
  2: 'an account, probably paid',
  3: 'somebody else decides',
  4: 'your decision — nothing to do',
});

export function buildSetupList(channels) {
  const steps = new Map(); // keyed on the errand, not the blocker

  for (const [name, c] of Object.entries(channels)) {
    const order = CHANNEL_ORDER[name] ?? 9;
    for (const b of c.blockers || []) {
      // The switch is not an errand. It is the thing the list leads TO, and it
      // is reported separately so it never reads as another chore.
      if (b.code === 'outreach-off') continue;
      // One errand per distinct action, per channel. The same words in two
      // channels are still two errands — a Twilio number is not an email key.
      const key = `${name}::${b.youDo}`;
      const prev = steps.get(key);
      if (prev) {
        prev.covers.push(b.text);
        continue;
      }
      steps.set(key, {
        channel: name,
        channelOrder: order,
        effort: b.effort ?? 3,
        effortLabel: EFFORT_LABEL[b.effort ?? 3],
        youDo: b.youDo,
        where: b.where,
        howChecked: b.howChecked,
        unlocks: b.unlocks,
        cost: b.cost || null,
        ownerDecision: b.ownerDecision === true,
        yours: b.yours !== false,
        covers: [b.text],
      });
    }
  }

  const ordered = [...steps.values()].sort((a, b) => {
    // A standing decision is never a next action, wherever it sits.
    if (a.ownerDecision !== b.ownerDecision) return a.ownerDecision ? 1 : -1;
    if (a.channelOrder !== b.channelOrder) return a.channelOrder - b.channelOrder;
    if (a.effort !== b.effort) return a.effort - b.effort;
    return a.youDo.localeCompare(b.youDo);
  });

  return ordered.map((s, i) => ({ ...s, n: i + 1, blockerCount: s.covers.length }));
}

/** The list, plus the one sentence that says where it ends. */
export function setupListSummary(list, channels) {
  const actionable = list.filter((s) => !s.ownerDecision);
  const free = actionable.filter((s) => s.effort <= 1).length;
  const paid = actionable.filter((s) => s.cost).length;
  const emailLeft = actionable.filter((s) => s.channel === 'email').length;

  return {
    total: actionable.length,
    free,
    paid,
    emailLeft,
    // The switch, named as the destination rather than as another chore.
    endsWith: emailLeft === 0
      ? 'Everything for cold email is done. The last step is yours: press Start on the email card.'
      : `${emailLeft} step${emailLeft === 1 ? '' : 's'} stand between you and the first cold email. `
        + `${free} of them ${free === 1 ? 'is' : 'are'} free and take${free === 1 ? 's' : ''} a minute.`,
    note: 'This list is generated from the checks the send path itself runs. '
      + 'A step disappears the moment its check stops failing — nothing here is a reminder somebody typed in.',
  };
}
