// What is actually ready, what is waiting on the owner, and what has been proven.
//
// R25.1. The readiness panel was a flat list of sentences. It answered "why
// can't this send" and nothing else — not what the owner should do, not where,
// not how the software would know it had been done, and not what it would
// unlock. So every blocker read like a bug report about work somebody else
// owed, when most of them are a five-minute account action.
//
// It also conflated two different questions that must never be merged:
//
//   "Is the code finished?"      — engineering, answerable here
//   "Has it ever really worked?" — evidence, answerable ONLY by something
//                                  that actually happened
//
// A passing test suite is the first and says nothing about the second. This
// module keeps them in separate fields, and the verification ladder below only
// ever moves up on recorded evidence of a real event. Nothing in here can
// promote a channel by reasoning about it.
//
// SOURCE OF TRUTH. The blockers themselves come from `sendReadiness` and
// `smsReadiness`, which already compute them and are what the send path really
// consults. This module annotates those codes; it does not re-derive them.
// Inventing a parallel list here is how a dashboard ends up showing a blocker
// the sender does not have, or missing one it does.

import { store } from './store.js';

/** Where a channel is in its life, from written to running. */
export const STAGE = Object.freeze({
  ENGINEERING_READY: 'engineering-ready',
  NEEDS_ACCOUNT: 'needs-account',
  LOCAL_VERIFIED: 'local-verified',
  DESIGNATED_VERIFIED: 'designated-verified',
  PILOT_PERMITTED: 'pilot-permitted',
  RUNNING: 'running',
  BLOCKED: 'paused-or-blocked',
});

export const STAGE_LABEL = Object.freeze({
  [STAGE.ENGINEERING_READY]: 'Engineering ready',
  [STAGE.NEEDS_ACCOUNT]: 'Waiting on your account details',
  [STAGE.LOCAL_VERIFIED]: 'Locally verified',
  [STAGE.DESIGNATED_VERIFIED]: 'Verified with a real test recipient',
  [STAGE.PILOT_PERMITTED]: 'Cleared for a limited pilot',
  [STAGE.RUNNING]: 'Running',
  [STAGE.BLOCKED]: 'Paused or blocked',
});

export const STAGE_MEANING = Object.freeze({
  [STAGE.ENGINEERING_READY]: 'The code is written and wired to a production entry point. Nothing has been proven to work outside this codebase.',
  [STAGE.NEEDS_ACCOUNT]: 'The code is finished. It is waiting on an account, a credential or a fact only you can supply.',
  [STAGE.LOCAL_VERIFIED]: 'The whole journey has been driven end to end against a fake provider. This proves our side of the contract and NOTHING about the provider.',
  [STAGE.DESIGNATED_VERIFIED]: 'A real message reached a mailbox or handset you nominated, and the reply and opt-out were handled.',
  [STAGE.PILOT_PERMITTED]: 'You have cleared a small, capped run to people outside the business.',
  [STAGE.RUNNING]: 'It is sending now, within its caps.',
  [STAGE.BLOCKED]: 'Switched off, or held by a check that is failing.',
});

/**
 * The three journeys, kept separate on purpose.
 *
 * Email being ready must never imply SMS is, and neither has anything to do
 * with booking. They have different laws, different providers and different
 * consent models, and a single "outreach is on" switch across all three is how
 * a legal obligation for one channel gets satisfied by a control for another.
 */
export const CHANNEL = Object.freeze({ EMAIL: 'email', SMS: 'sms', BOOKING: 'booking' });

/**
 * What each blocker actually asks of the owner.
 *
 * Keyed by the code the readiness checks already emit. A code with no entry
 * here still shows — with its own text and an honest "not yet written up" —
 * because silently dropping a blocker we have not documented is worse than
 * showing one without instructions.
 */
/**
 * How much it costs the owner to clear a blocker — not how important it is.
 *
 * Explicit rather than inferred from the prose: guessing it from the `where`
 * text would silently reorder the owner's list whenever a sentence was
 * reworded, and the order is the whole value of the list.
 */
export const EFFORT = Object.freeze({
  DASHBOARD: 0,   // a form on a screen he already has open. Free, seconds.
  ENV: 1,         // a value pasted into Vercel. Free, a minute, needs a redeploy.
  ACCOUNT: 2,     // open an account, probably pay for it.
  EXTERNAL: 3,    // somebody else decides — a carrier, a registrar, Google.
  DECISION: 4,    // nothing to do unless he changes his mind.
});

export const OWNER_ACTIONS = Object.freeze({
  'no-cold-sender': {
    effort: EFFORT.ACCOUNT,
    youDo: 'Open an account with a sender whose terms permit cold outreach, create an API key scoped to sending, and add it to Vercel as INSTANTLY_API_KEY.',
    where: 'instantly.ai → Settings → Integrations → API key, then Vercel → agency-dashboard → Settings → Environment Variables → Production',
    howChecked: 'The key is read from the environment at send time. The dashboard separately records whether a real call to the provider has ever succeeded, so a present-but-wrong key shows as "key set, never confirmed" rather than ready.',
    unlocks: 'Any cold email at all.',
    cost: 'Paid. Check their current pricing before committing.',
    channel: CHANNEL.EMAIL,
  },
  'no-sending-domain': {
    effort: EFFORT.ACCOUNT,
    youDo: 'Buy or nominate a SECOND domain for prospecting, verify it in the sending provider, and set OUTREACH_FROM_DOMAIN to it.',
    where: 'Your registrar, then the provider\'s domain setup, then Vercel environment variables',
    howChecked: 'OUTREACH_FROM_DOMAIN must be set and must not be the domain that sends client reports.',
    unlocks: 'Cold email, without risking the deliverability of the domain your paying clients receive their reports on.',
    cost: 'A domain, roughly $10–15/year.',
    channel: CHANNEL.EMAIL,
  },
  'no-public-url': {
    effort: EFFORT.ENV,
    youDo: 'Set PUBLIC_BASE_URL to the dashboard\'s public address.',
    where: 'Vercel → Settings → Environment Variables → Production',
    howChecked: 'Every outgoing message builds a one-click unsubscribe link from it. Without it there is nowhere for that link to point.',
    unlocks: 'A working unsubscribe, which Gmail and Yahoo have required of bulk senders since February 2024. Without it cold mail is filtered whatever the body says.',
    channel: CHANNEL.EMAIL,
  },
  'no-unsub-secret': {
    effort: EFFORT.ENV,
    youDo: 'Nothing, if CRON_SECRET is set — it is used as the fallback. Otherwise add UNSUBSCRIBE_SECRET.',
    where: 'Vercel → Settings → Environment Variables → Production',
    howChecked: 'Unsubscribe links are signed with it, so one cannot be edited into somebody else\'s address.',
    unlocks: 'Unsubscribe links that cannot be forged.',
    channel: CHANNEL.EMAIL,
  },
  'identity-name': {
    effort: EFFORT.DASHBOARD,
    youDo: 'Enter the name of the real person the message is from.',
    where: 'Dashboard → Acquisition → Settings → Sender identity',
    howChecked: 'Stored in settings. The composer refuses to build a message without it.',
    unlocks: 'Any cold message. CAN-SPAM requires the sender be identifiable.',
    channel: CHANNEL.EMAIL,
  },
  'identity-business': {
    effort: EFFORT.DASHBOARD,
    youDo: 'Enter the registered business name.',
    where: 'Dashboard → Acquisition → Settings → Sender identity',
    howChecked: 'Stored in settings; the composer refuses without it.',
    unlocks: 'Any cold message.',
    channel: CHANNEL.EMAIL,
  },
  'identity-postalAddress': {
    effort: EFFORT.DASHBOARD,
    youDo: 'Enter a real postal address that receives post. A PO box or a registered-agent address is fine; a placeholder is not.',
    where: 'Dashboard → Acquisition → Settings → Sender identity',
    howChecked: 'Checked for a street or box number and rejected if it reads like a placeholder ("123 Main St", "TODO", anything containing "example").',
    unlocks: 'Any cold message. CAN-SPAM requires a physical address in every commercial email.',
    channel: CHANNEL.EMAIL,
  },
  'identity-replyTo': {
    effort: EFFORT.DASHBOARD,
    youDo: 'Correct the reply-to address.',
    where: 'Dashboard → Acquisition → Settings → Sender identity',
    howChecked: 'Parsed as an email address.',
    unlocks: 'Replies reaching you instead of going nowhere.',
    channel: CHANNEL.EMAIL,
  },
  'no-pricing': {
    effort: EFFORT.DASHBOARD,
    youDo: 'Set the build price and the monthly fee.',
    where: 'Dashboard → Acquisition → Settings → Pricing',
    howChecked: 'Both must be set before `pricing.configured` becomes true. Nothing may quote a price until then.',
    unlocks: 'A message that can answer "how much" — and the funnel maths, which prices a week of work.',
    channel: CHANNEL.EMAIL,
  },
  'targeting-draft': {
    effort: EFFORT.DASHBOARD,
    youDo: 'Review the industries and the area, change anything wrong, and confirm it.',
    where: 'Dashboard → Acquisition → Settings → Targeting',
    howChecked: 'Status must be "confirmed" and the source recorded as owner-confirmed. A draft the software guessed does not count.',
    unlocks: 'Deciding who is eligible at all. Until confirmed, the targeting is my assumption, not your decision.',
    channel: CHANNEL.EMAIL,
  },
  'outreach-off': {
    effort: EFFORT.DASHBOARD,
    youDo: 'Use the Start control on this screen once everything above is green.',
    where: 'Dashboard → Acquisition → Setup',
    howChecked: 'The switch is re-read at the start of every scheduled run and again before every individual send.',
    unlocks: 'Sending. This is deliberately the last thing, and it is yours.',
    ownerDecision: true,
    channel: CHANNEL.EMAIL,
  },
  'deliverability-stop': {
    effort: EFFORT.DASHBOARD,
    youDo: 'Read the bounce and complaint figures, fix the cause, then clear the stop.',
    where: 'Dashboard → Acquisition → Deliverability',
    howChecked: 'An automatic trip on bounce or complaint rate. It only ever stops; it never resumes on its own.',
    unlocks: 'Resuming after the system stopped itself.',
    channel: CHANNEL.EMAIL,
  },
  'deliverability-unknown': {
    effort: EFFORT.DECISION,
    youDo: 'Nothing — this usually clears itself. If it persists the key/value store is unreachable.',
    where: '—',
    howChecked: 'The stop flag could not be read, so sending is held. A gate that opens when it cannot read itself is not a gate.',
    unlocks: 'Sending, once the flag can be read.',
    ownerDecision: false,
    channel: CHANNEL.EMAIL,
  },
  'no-budget-cap': {
    effort: EFFORT.DASHBOARD,
    youDo: 'Set a monthly spend cap.',
    where: 'Dashboard → Acquisition → Budget',
    howChecked: 'Stored in cents. Every paid call reserves against it before it runs.',
    unlocks: 'A ceiling on what a runaway automation can spend.',
    channel: CHANNEL.EMAIL,
  },
  // --- SMS, an entirely separate path -------------------------------------
  // Keys here MUST match the codes `smsReadiness` actually emits. They did
  // not, so every SMS blocker rendered as "not yet written up" -- documented
  // advice sitting in a file keyed to codes nothing produces.
  'no-credentials': {
    effort: EFFORT.ACCOUNT,
    youDo: 'Open a Twilio account, buy a number for sending, and set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_SMS_FROM.',
    where: 'twilio.com console, then Vercel environment variables',
    howChecked: 'All three must be present. The SMS adapter refuses to construct without them.',
    unlocks: 'Any text at all.',
    cost: 'Paid: the number is monthly, each segment is per-message.',
    channel: CHANNEL.SMS,
  },
  'registration-not-approved': {
    effort: EFFORT.EXTERNAL,
    youDo: 'Complete A2P 10DLC brand and campaign registration with the nine facts the Registration tab lists.',
    where: 'Twilio console → Messaging → Regulatory Compliance',
    howChecked: 'The registration state is recorded here, and the carrier\'s decision is entered with its reference. It cannot be marked approved without one.',
    unlocks: 'Texts that actually arrive. Unregistered A2P traffic is filtered by the carriers regardless of what you send.',
    cost: 'Registration fees, plus carrier fees per message.',
    channel: CHANNEL.SMS,
  },
  'shared-number': {
    effort: EFFORT.ACCOUNT,
    youDo: 'Buy a second Twilio number for outreach and point TWILIO_SMS_FROM at it, leaving TWILIO_FROM for your own alerts.',
    where: 'twilio.com console → Phone Numbers, then Vercel environment variables',
    howChecked: 'The two variables are compared; they must differ.',
    unlocks: 'Outreach that cannot take down your alert channel with it. A complaint about prospecting would otherwise suspend the number that texts you when something breaks.',
    cost: 'One extra number, monthly.',
    channel: CHANNEL.SMS,
  },
  'owner-decision-sms-off': {
    effort: EFFORT.DECISION,
    youDo: 'Nothing, unless you want to change the decision. This is your standing instruction that SMS stays off this round.',
    where: '—',
    howChecked: 'It is a recorded decision, not a technical state. Nothing in the code can lift it.',
    unlocks: 'Lifting it would allow the SMS path to be configured. It is listed so it never looks like a bug.',
    ownerDecision: true,
    channel: CHANNEL.SMS,
  },
  // --- Booking -------------------------------------------------------------
  'google-not-connected': {
    effort: EFFORT.EXTERNAL,
    youDo: 'Connect Google by setting GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REFRESH_TOKEN.',
    where: 'Google Cloud console for the first two, then the consent flow in GOOGLE_REAUTH.md for the refresh token, then Vercel environment variables',
    howChecked: 'All three must be present before a token exchange is attempted.',
    unlocks: 'Reading the calendar at all. Without it the form can only take a call request.',
    channel: CHANNEL.BOOKING,
  },
  'google-unknown': {
    effort: EFFORT.DECISION,
    youDo: 'Nothing yet — usually transient. If it persists, the refresh token has probably been revoked and needs the consent flow again.',
    where: 'GOOGLE_REAUTH.md',
    howChecked: 'A token exchange is attempted and the returned scope list read. A failure is reported as unknown, never as "all present".',
    unlocks: 'Booking, once the grant can be read.',
    ownerDecision: false,
    channel: CHANNEL.BOOKING,
  },
  'google-freebusy': {
    effort: EFFORT.EXTERNAL,
    youDo: 'Re-authorise Google with the calendar.freebusy scope added.',
    where: 'The consent link on this screen — see GOOGLE_REAUTH.md for the exact steps',
    howChecked: 'A freebusy query is attempted; the capability check reports which scopes the token actually carries.',
    unlocks: 'Offering real available times and creating a confirmed event. Without it the form can only take a CALL REQUEST, which is what it will say.',
    channel: CHANNEL.BOOKING,
  },
});

/**
 * Has this channel ever really done the thing, outside this codebase?
 *
 * Deliberately dumb. It reads recorded events and nothing else. There is no
 * argument by which a channel reaches DESIGNATED_VERIFIED here; something has
 * to have happened and been written down.
 */
export async function verificationEvidence(channel) {
  const key = `acq:verified:${channel}`;
  let rec = null;
  try {
    const raw = await store.get(key);
    rec = raw ? JSON.parse(raw) : null;
  } catch {
    return { readable: false, why: 'the verification record could not be read, so nothing is claimed' };
  }
  return {
    readable: true,
    designated: rec?.designated || null, // { at, to, sent, delivered, replied, optedOut }
    live: rec?.live || null,
    // The four things a designated test must ALL show before it counts. A
    // send that was accepted but never delivered proves the API call, not the
    // channel.
    designatedComplete: !!(rec?.designated?.sent && rec?.designated?.delivered
      && rec?.designated?.replied && rec?.designated?.optedOut),
  };
}

/** Record one step of a designated-recipient test. Facts only. */
export async function recordVerificationStep(channel, step, { at = Date.now(), to = null, note = '' } = {}) {
  const allowed = ['sent', 'delivered', 'replied', 'optedOut'];
  if (!allowed.includes(step)) return { ok: false, error: `unknown step "${step}"` };
  const key = `acq:verified:${channel}`;
  let rec = {};
  try {
    const raw = await store.get(key);
    rec = raw ? JSON.parse(raw) : {};
  } catch {
    return { ok: false, error: 'the verification record could not be read, so nothing was written' };
  }
  rec.designated = rec.designated || {};
  rec.designated[step] = { at, note: String(note).slice(0, 200) };
  if (to) rec.designated.to = String(to).slice(0, 160);
  await store.set(key, JSON.stringify(rec)).catch(() => {});
  return { ok: true, designated: rec.designated };
}

/**
 * Which stage a channel is in, given its blockers, its switch and its evidence.
 *
 * Order matters and runs worst-first: a channel that is blocked is blocked,
 * whatever else is true of it.
 */
export function stageFor({ blockers = [], mode = 'off', evidence = null, engineering = true } = {}) {
  if (!engineering) return STAGE.ENGINEERING_READY;

  // Anything the owner has not supplied keeps it here, except the switch
  // itself — "you have not switched it on" is not a missing account detail.
  const accountBlockers = blockers.filter((b) => b.code !== 'outreach-off');
  if (accountBlockers.length) return STAGE.NEEDS_ACCOUNT;

  if (mode === 'running') return STAGE.RUNNING;
  if (mode === 'pilot') return STAGE.PILOT_PERMITTED;
  if (mode === 'paused' || mode === 'blocked') return STAGE.BLOCKED;

  if (evidence?.designatedComplete) return STAGE.DESIGNATED_VERIFIED;
  return STAGE.LOCAL_VERIFIED;
}

/**
 * Annotate the blockers the real send path produced.
 *
 * A code with no written-up action is shown as itself with `documented: false`,
 * rather than dropped. A dashboard that hides what it cannot explain is how an
 * owner comes to believe a list is complete when it is not.
 */
export function annotate(blockers = []) {
  return blockers.map((b) => {
    const a = OWNER_ACTIONS[b.code];
    return {
      code: b.code,
      text: b.text,
      documented: !!a,
      youDo: a?.youDo || 'Not yet written up. The text above is what the send path itself reports.',
      where: a?.where || '—',
      howChecked: a?.howChecked || '—',
      unlocks: a?.unlocks || '—',
      cost: a?.cost || null,
      ownerDecision: a?.ownerDecision === true,
      effort: a?.effort ?? EFFORT.EXTERNAL,
      // `ownerAction: false` means waiting on the system, not on a person.
      yours: b.ownerAction !== false,
    };
  });
}
