// The switch. One per channel, audited, and never trusted from the browser.
//
// R25.2. Until now there was no supported way to turn outreach on at all:
// `saveSettings` has no `outreach` branch, so the only thing that could move
// the switch was editing the key/value store by hand. That is not a control,
// it is a workaround — unlogged, unvalidated, and impossible to do from a
// phone when something is going wrong.
//
// THE RULE THIS FILE EXISTS FOR
// -----------------------------
// A UI state change must never be able to make an unready send possible. So
// readiness is validated THREE times, by three different callers, and this
// module is only the first:
//
//   1. here, when the control is used      — refuses to enter a sending mode
//                                            while a blocker stands
//   2. in the runner, at the start of a run — the world changes between
//                                            flipping a switch and a cron
//                                            firing four hours later
//   3. in `maySend`, per message           — consent can be withdrawn between
//                                            composing and sending
//
// Removing any one of the three must leave the other two refusing. The state
// written here is an INTENT, not a permission.
//
// EMAIL AND SMS ARE SEPARATE. Different laws, different providers, different
// consent. One switch across both is how a legal obligation for one channel
// gets satisfied by a control for the other.

import { store } from './store.js';
import { CHANNEL } from './acquisition-readiness.js';

export const MODE = Object.freeze({
  OFF: 'off',
  DESIGNATED_TEST: 'designated-test',
  PILOT: 'pilot',
  RUNNING: 'running',
  PAUSED: 'paused',
});

export const MODE_LABEL = Object.freeze({
  [MODE.OFF]: 'Off',
  [MODE.DESIGNATED_TEST]: 'Test mode — nominated recipients only',
  [MODE.PILOT]: 'Limited pilot',
  [MODE.RUNNING]: 'Running',
  [MODE.PAUSED]: 'Paused',
});

export const MODE_MEANING = Object.freeze({
  [MODE.OFF]: 'Nothing is sent. No provider is contacted.',
  [MODE.DESIGNATED_TEST]: 'REAL messages, to addresses on your test list only. Anyone not on that list is refused, however eligible they look.',
  [MODE.PILOT]: 'Real messages to real prospects, capped hard at a volume you set.',
  [MODE.RUNNING]: 'Normal sending within the daily and per-run caps.',
  [MODE.PAUSED]: 'Was running; you stopped it. Nothing is sent, and the queue is left alone.',
});

/** Modes in which a provider may actually be contacted. */
export const SENDING_MODES = Object.freeze([MODE.DESIGNATED_TEST, MODE.PILOT, MODE.RUNNING]);

/** A pilot is small by definition. This is the ceiling, whatever is asked for. */
export const PILOT_MAX_TOTAL = 25;
/**
 * Per-day ceilings by mode, which are tighter than the normal daily cap.
 *
 * A lifetime total alone is not enough: twenty-five messages in one morning is
 * not a pilot, it is a campaign that stops early. Spreading it out is also the
 * only way the first replies arrive before the last sends go out, which is the
 * entire point of running a pilot rather than just sending.
 */
export const PILOT_MAX_PER_DAY = 5;
/** A designated test never needs volume. */
export const TEST_MAX_PER_DAY = 10;

/** The per-day ceiling this mode imposes, or null for "no extra limit". */
export function perDayCapFor(mode) {
  if (mode === MODE.PILOT) return PILOT_MAX_PER_DAY;
  if (mode === MODE.DESIGNATED_TEST) return TEST_MAX_PER_DAY;
  return null;
}

const KEY = (channel) => `outreach:control:${channel}`;
const AUDIT = (channel) => `outreach:control:audit:${channel}`;

const BLANK = (channel) => ({
  channel,
  mode: MODE.OFF,
  since: null,
  by: null,
  reason: 'never activated',
  pilot: { total: 0, sent: 0 },
  designatedRecipients: [],
});

/**
 * Current intent for one channel.
 *
 * An unreadable record reads as OFF, never as on. This is the direction a
 * storage fault must fail in: "I could not read whether sending is allowed"
 * and "sending is allowed" are opposite answers.
 */
export async function getControl(channel) {
  if (!Object.values(CHANNEL).includes(channel)) return { ...BLANK(channel), error: 'unknown channel' };
  try {
    const raw = await store.get(KEY(channel));
    if (!raw) return BLANK(channel);
    const rec = JSON.parse(raw);
    return { ...BLANK(channel), ...rec, channel };
  } catch {
    return { ...BLANK(channel), unreadable: true, reason: 'the control record could not be read, so this is treated as off' };
  }
}

/** Every state change, with who and why. Append-only, newest first. */
export async function controlAudit(channel, { limit = 50 } = {}) {
  try {
    const raw = await store.get(AUDIT(channel));
    const all = raw ? JSON.parse(raw) : [];
    return Array.isArray(all) ? all.slice(0, limit) : [];
  } catch {
    return [];
  }
}

async function appendAudit(channel, entry) {
  let all = [];
  try {
    const raw = await store.get(AUDIT(channel));
    all = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(all)) all = [];
  } catch { all = []; }
  all.unshift(entry);
  await store.set(AUDIT(channel), JSON.stringify(all.slice(0, 200))).catch(() => {});
}

/**
 * Read the live blockers for a channel from the code that actually gates sending.
 *
 * Imported here rather than passed in, so a caller cannot hand this function a
 * convenient empty list.
 */
export async function liveBlockers(channel, { env = process.env } = {}) {
  if (channel === CHANNEL.EMAIL) {
    const { sendReadiness } = await import('./outreach-email.js');
    const r = await sendReadiness({ env });
    return { blockers: r.blockers || [], readiness: r };
  }
  if (channel === CHANNEL.SMS) {
    const { smsReadiness } = await import('./sms-outreach.js');
    const r = await smsReadiness({ env });
    return { blockers: (r.blockers || []).map((b) => (typeof b === 'string' ? { code: 'sms', text: b } : b)), readiness: r };
  }
  if (channel === CHANNEL.BOOKING) {
    const { missingCapabilities, grantedScopes } = await import('./google.js');
    const g = await grantedScopes({ env });
    if (!g.configured) {
      return {
        blockers: [{ code: 'google-not-connected', text: 'Google is not connected on this deployment, so no calendar can be read.', ownerAction: true }],
        readiness: g,
      };
    }
    if (g.error || g.granted == null) {
      // Unknown, never "fine". A capability check that fails open would show
      // booking as working on a token that cannot read a calendar.
      return {
        blockers: [{ code: 'google-unknown', text: `The Google grant could not be checked (${g.error || 'no scope list returned'}), so booking is treated as unavailable.`, ownerAction: false }],
        readiness: g,
      };
    }
    const missing = missingCapabilities(g.granted);
    return {
      blockers: missing.map((m) => ({ code: 'google-freebusy', text: `${m.what} — needs ${m.add}`, ownerAction: true })),
      readiness: { ...g, missing },
    };
  }
  return { blockers: [{ code: 'unknown-channel', text: `unknown channel "${channel}"` }], readiness: null };
}

/**
 * Change the switch.
 *
 * Refuses to enter any sending mode while a blocker other than the switch
 * itself stands — and re-reads those blockers here rather than believing the
 * screen. Turning OFF is always allowed: a stop must never be blocked by the
 * reason you want to stop.
 */
export async function setControl(channel, mode, {
  by = 'owner', reason = '', env = process.env, pilotTotal = null, now = Date.now(),
} = {}) {
  if (!Object.values(CHANNEL).includes(channel)) return { ok: false, error: `unknown channel "${channel}"` };
  if (!Object.values(MODE).includes(mode)) return { ok: false, error: `unknown mode "${mode}"` };

  const prev = await getControl(channel);

  // Stopping is never gated. Not on readiness, not on storage, not on anything.
  const stopping = mode === MODE.OFF || mode === MODE.PAUSED;

  let blockers = [];
  let readiness = null;
  if (!stopping) {
    const live = await liveBlockers(channel, { env });
    blockers = live.blockers;
    readiness = live.readiness;
    const standing = blockers.filter((b) => b.code !== 'outreach-off');
    if (standing.length) {
      return {
        ok: false,
        refused: true,
        error: `${channel} is not ready, so it was not switched on. ${standing.length} thing${standing.length === 1 ? '' : 's'} outstanding.`,
        blockers: standing,
        mode: prev.mode,
      };
    }
    if (mode === MODE.DESIGNATED_TEST && !(prev.designatedRecipients || []).length) {
      return {
        ok: false,
        refused: true,
        error: 'test mode needs at least one nominated recipient, or it is just sending to strangers with a reassuring name.',
        mode: prev.mode,
      };
    }
  }

  const next = {
    ...prev,
    channel,
    mode,
    since: now,
    by: String(by).slice(0, 80),
    reason: String(reason || (stopping ? 'stopped by owner' : 'started by owner')).slice(0, 300),
    unreadable: undefined,
  };
  if (mode === MODE.PILOT) {
    const asked = Number(pilotTotal) || PILOT_MAX_TOTAL;
    next.pilot = { total: Math.max(1, Math.min(asked, PILOT_MAX_TOTAL)), sent: prev.pilot?.sent || 0 };
  }

  await store.set(KEY(channel), JSON.stringify(next)).catch(() => {});
  await appendAudit(channel, {
    at: now, by: next.by, from: prev.mode, to: mode, reason: next.reason,
    blockersAtChange: blockers.length,
  });

  return { ok: true, control: next, previous: prev.mode, readiness };
}

/** Nominate the mailboxes/handsets a designated test may reach. */
/**
 * Is this a recipient the gate could ever match?
 *
 * R25.7 — the list is compared against the real recipient address at send
 * time, so an entry that cannot possibly match is worse than no entry: test
 * mode refuses everybody, looks broken, and the owner goes looking for a bug
 * in the send path. A typo is rejected here, where it can be seen and fixed,
 * rather than silently stored.
 */
export function validRecipient(channel, value) {
  const v = String(value || '').trim().toLowerCase();
  if (!v) return { ok: false, why: 'empty' };
  if (channel === CHANNEL.EMAIL) {
    // Deliberately loose — this is a typo check, not an address validator.
    return /^[^@\s]+@[^@\s.]+\.[^@\s]+$/.test(v)
      ? { ok: true, value: v }
      : { ok: false, why: 'not an email address' };
  }
  if (channel === CHANNEL.SMS) {
    const digits = v.replace(/[^\d+]/g, '');
    return /^\+?\d{10,15}$/.test(digits)
      ? { ok: true, value: digits.startsWith('+') ? digits : `+${digits}` }
      : { ok: false, why: 'not a phone number in international format' };
  }
  return { ok: false, why: `${channel} has no test recipients` };
}

export async function setDesignatedRecipients(channel, list, { by = 'owner', now = Date.now() } = {}) {
  const clean = [];
  const rejected = [];
  for (const raw of (Array.isArray(list) ? list : [])) {
    if (clean.length >= 10) { rejected.push({ value: String(raw), why: 'more than ten' }); continue; }
    const v = validRecipient(channel, raw);
    if (v.ok) {
      // A duplicate is not an error, but it is not two recipients either.
      if (!clean.includes(v.value)) clean.push(v.value);
    } else if (String(raw).trim()) {
      rejected.push({ value: String(raw).trim(), why: v.why });
    }
  }
  const prev = await getControl(channel);
  const next = { ...prev, channel, designatedRecipients: clean };
  await store.set(KEY(channel), JSON.stringify(next)).catch(() => {});
  await appendAudit(channel, {
    at: now, by: String(by).slice(0, 80), from: prev.mode, to: prev.mode,
    reason: `test recipients set to ${clean.length ? clean.join(', ') : '(none)'}`
      + (rejected.length ? ` — ${rejected.length} rejected` : ''),
  });
  return {
    ok: true,
    designatedRecipients: clean,
    rejected,
    // Said back, because a silently shortened list is how somebody believes
    // they nominated an address they did not.
    note: rejected.length
      ? `${clean.length} saved, ${rejected.length} rejected: ${rejected.map((r) => `${r.value} (${r.why})`).join(', ')}`
      : `${clean.length} saved.`,
  };
}

/**
 * THE GATE THE SEND PATH ASKS. Not "what does the screen say" — what is
 * permitted, right now, for this one recipient.
 *
 * Returns a refusal with a reason rather than a boolean, so every caller that
 * declines to send somebody can say why on a screen.
 */
export async function maySendNow(channel, { recipient = null, env = process.env } = {}) {
  const control = await getControl(channel);

  if (control.unreadable) {
    return { ok: false, code: 'control-unreadable', reason: 'whether sending is switched on could not be read, so nothing is sent' };
  }
  if (!SENDING_MODES.includes(control.mode)) {
    return { ok: false, code: 'switch-off', reason: `${channel} outreach is switched off (${MODE_LABEL[control.mode] || control.mode}), so nothing was sent and no provider was contacted`, mode: control.mode };
  }

  // Re-validated HERE too, not just when the switch was flipped. Hours pass
  // between the two, and a credential can be revoked in between.
  const { blockers } = await liveBlockers(channel, { env });
  const standing = blockers.filter((b) => b.code !== 'outreach-off');
  if (standing.length) {
    return {
      ok: false, code: 'not-ready',
      reason: `${channel} is switched on but ${standing.length} readiness check${standing.length === 1 ? ' is' : 's are'} now failing, so nothing was sent`,
      blockers: standing,
    };
  }

  if (control.mode === MODE.DESIGNATED_TEST) {
    const to = String(recipient || '').trim().toLowerCase();
    const list = control.designatedRecipients || [];
    if (!to || !list.includes(to)) {
      return {
        ok: false, code: 'not-designated',
        reason: `test mode is on, so only your nominated test recipients may be contacted — ${to || '(no recipient given)'} is not one of them`,
        designatedRecipients: list,
      };
    }
    // Said out loud: this is a REAL send, not a simulation.
    return { ok: true, mode: control.mode, realSend: true, labelled: 'designated test — this is a real message to a real inbox' };
  }

  if (control.mode === MODE.PILOT) {
    const { total = PILOT_MAX_TOTAL, sent = 0 } = control.pilot || {};
    if (sent >= Math.min(total, PILOT_MAX_TOTAL)) {
      return { ok: false, code: 'pilot-complete', reason: `the pilot's limit of ${Math.min(total, PILOT_MAX_TOTAL)} has been reached, so nothing further was sent`, pilot: control.pilot };
    }
    return { ok: true, mode: control.mode, realSend: true, pilotRemaining: Math.min(total, PILOT_MAX_TOTAL) - sent };
  }

  return { ok: true, mode: control.mode, realSend: true };
}

/** Count one pilot send. Only the pilot has a lifetime total to burn down. */
export async function countPilotSend(channel, { now = Date.now() } = {}) {
  const c = await getControl(channel);
  if (c.mode !== MODE.PILOT) return { ok: true, counted: false };
  const pilot = { ...(c.pilot || { total: PILOT_MAX_TOTAL, sent: 0 }) };
  pilot.sent = (pilot.sent || 0) + 1;
  await store.set(KEY(channel), JSON.stringify({ ...c, pilot })).catch(() => {});
  if (pilot.sent >= Math.min(pilot.total, PILOT_MAX_TOTAL)) {
    await setControl(channel, MODE.PAUSED, { by: 'system', reason: `pilot limit of ${Math.min(pilot.total, PILOT_MAX_TOTAL)} reached`, now });
  }
  return { ok: true, counted: true, pilot };
}

/**
 * Stop everything outbound, now.
 *
 * Deliberately narrow. It switches the outbound channels off and touches
 * NOTHING else: client revision automation, inbound replies and opt-out
 * processing all keep running, because an emergency stop that also stops
 * honouring STOP messages is the opposite of safe.
 */
export async function emergencyStop({ by = 'owner', reason = 'emergency stop', now = Date.now() } = {}) {
  const out = {};
  for (const ch of [CHANNEL.EMAIL, CHANNEL.SMS]) {
    out[ch] = await setControl(ch, MODE.OFF, { by, reason, now });
  }
  return {
    ok: true,
    stopped: Object.keys(out),
    untouched: [
      'client revision automation',
      'inbound reply handling',
      'opt-out and STOP processing',
      'suppression list',
    ],
    detail: out,
  };
}
