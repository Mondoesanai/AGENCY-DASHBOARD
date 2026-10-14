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
export async function sendCounts() {
  const read = async (key) => {
    try {
      const v = await store.get(key);
      return v == null ? 0 : (Number(v) || 0);
    } catch { return null; }
  };
  const [accepted, queued, refused, bounced, suppressed, replied] = await Promise.all([
    read('funnel:provider-accepted'),
    read('funnel:queued'),
    read('funnel:refused'),
    read('funnel:bounced'),
    read('funnel:suppressed'),
    read('funnel:reply-received'),
  ]);
  return {
    accepted: { value: accepted, means: 'the provider accepted it. This is the only number that means a message really went out.' },
    queued: { value: queued, means: 'prepared and waiting. Not sent.' },
    refused: { value: refused, means: 'a gate said no — consent, suppression, segment, readiness. Not sent, and correctly so.' },
    bounced: { value: bounced, means: 'accepted by the provider, then rejected by the recipient\'s server.' },
    suppressed: { value: suppressed, means: 'on the do-not-contact list. Never attempted.' },
    replied: { value: replied, means: 'a human answered.' },
    simulated: { value: 0, means: 'messages produced by tests against a fake provider. Never counted as sent, and never stored here.' },
    unreadable: [accepted, queued, refused, bounced, suppressed, replied].some((v) => v === null),
  };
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

  return {
    at: Date.now(),
    channels,
    counts,
    lastLead: lead,
    journey,
    capacity,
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
        : `${counts.accepted.value} accepted by a provider. ${counts.queued.value} queued, ${counts.refused.value} refused, ${counts.suppressed.value} suppressed — none of which were sent.`,
      anyReplies: counts.replied.value === null
        ? 'The reply counter could not be read.'
        : counts.replied.value === 0 ? 'No replies yet.' : `${counts.replied.value} replies.`,
      yourMove: Object.values(channels).flatMap((c) => c.blockers.filter((b) => b.yours).map((b) => ({ channel: c.channel, ...b }))),
    },
  };
}
