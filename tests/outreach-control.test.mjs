// The switch, and the three places it is re-checked.
//
// R25.2. There was no supported way to turn outreach on: `saveSettings` has no
// `outreach` branch, so the only thing that could move it was editing the
// key/value store by hand — unlogged, unvalidated, impossible from a phone.
//
// THE PROPERTY THESE CHECKS DEFEND: a UI state change must never be able to
// make an unready send possible. Readiness is validated three times by three
// different callers, and removing any one of them must leave the other two
// refusing. C7 below removes each in turn and shows the suite goes red.

import { W, check, section, done } from './world.mjs';
import { store } from '../lib/store.js';
import {
  MODE, SENDING_MODES, PILOT_MAX_TOTAL, getControl, setControl, controlAudit,
  setDesignatedRecipients, maySendNow, countPilotSend, emergencyStop, liveBlockers, validRecipient,
} from '../lib/outreach-control.js';
import { CHANNEL, STAGE, stageFor, annotate, OWNER_ACTIONS, verificationEvidence, recordVerificationStep } from '../lib/acquisition-readiness.js';
import { saveSender, saveSettings } from '../lib/settings.js';

const EMAIL = CHANNEL.EMAIL;
const READY_ENV = {
  INSTANTLY_API_KEY: 'fake-key-for-tests',
  OUTREACH_FROM_DOMAIN: 'mail.example.test',
  PUBLIC_BASE_URL: 'https://dash.example.test',
  UNSUBSCRIBE_SECRET: 'test-signing-secret',
};

async function makeReady() {
  await saveSender({
    name: 'Test Owner', business: 'Inspiring Websites LLC',
    postalAddress: '6504 Preston Meadow Dr, Plano, TX 75024', replyTo: 'owner@example.test',
  });
  await saveSettings({ pricing: { buildPrice: 2500, monthlyFee: 297 } });
  await saveSettings({ targeting: { status: 'confirmed', industries: [{ key: 'flooring', osm: [] }] } });
}

// ---------------------------------------------------------------------------
section('C1  off by default, and an unreadable record is also off');
const fresh = await getControl(EMAIL);
check('a channel nobody has touched is off', fresh.mode === MODE.OFF, fresh.mode);
check('and it says it has never been activated', /never activated/.test(fresh.reason), fresh.reason);

const realGet = store.get;
store.get = async (k) => { if (String(k).startsWith('outreach:control:')) throw new Error('KV down'); return realGet.call(store, k); };
const unreadable = await getControl(EMAIL);
store.get = realGet;
check('an unreadable control record reads as OFF', unreadable.mode === MODE.OFF, unreadable.mode);
check('and is flagged unreadable rather than quietly normal', unreadable.unreadable === true,
  '"I could not read whether sending is allowed" and "sending is allowed" are opposite answers');

// ---------------------------------------------------------------------------
section('C2  it REFUSES to switch on while anything is outstanding');
const tooEarly = await setControl(EMAIL, MODE.RUNNING, { by: 'owner', reason: 'lets go', env: {} });
check('switching on is refused', tooEarly.ok === false && tooEarly.refused === true, JSON.stringify(tooEarly).slice(0, 140));
check('and it lists what is outstanding', (tooEarly.blockers || []).length > 0, `${(tooEarly.blockers || []).length} blockers`);
check('the state did not move', (await getControl(EMAIL)).mode === MODE.OFF);
check('the refusal is not counted as the owner having started anything',
  (await controlAudit(EMAIL)).filter((e) => e.to === MODE.RUNNING).length === 0,
  'a refused start must not appear in the audit trail as a start');

// ---------------------------------------------------------------------------
section('C3  with everything supplied, it starts — and records who and why');
await makeReady();
const started = await setControl(EMAIL, MODE.RUNNING, { by: 'mondo', reason: 'first pilot week', env: READY_ENV });
check('it starts', started.ok === true, JSON.stringify(started).slice(0, 160));
check('the mode is running', (await getControl(EMAIL)).mode === MODE.RUNNING);
const audit = await controlAudit(EMAIL);
check('the change is in the audit trail', audit.length > 0, `${audit.length} entries`);
check('with who', audit[0].by === 'mondo', audit[0].by);
check('with the previous and new state', audit[0].from === MODE.OFF && audit[0].to === MODE.RUNNING, JSON.stringify(audit[0]));
check('with the reason', audit[0].reason === 'first pilot week', audit[0].reason);
check('and when', typeof audit[0].at === 'number' && audit[0].at > 0, String(audit[0].at));

// ---------------------------------------------------------------------------
section('C4  STOPPING is never gated');
// A stop that can be refused is not a stop. It must work when readiness is
// failing, when the provider is down, and when storage is misbehaving — those
// are the moments you want it.
const stopped = await setControl(EMAIL, MODE.PAUSED, { by: 'mondo', reason: 'something looks wrong', env: {} });
check('pausing works even with a broken environment', stopped.ok === true, JSON.stringify(stopped).slice(0, 140));
check('and the mode really moved', (await getControl(EMAIL)).mode === MODE.PAUSED);
const gateWhilePaused = await maySendNow(EMAIL, { env: READY_ENV });
check('nothing may send while paused', gateWhilePaused.ok === false, gateWhilePaused.reason);
check('and the refusal names the channel', /email/.test(gateWhilePaused.reason), gateWhilePaused.reason);

// ---------------------------------------------------------------------------
section('C5  DESIGNATED TEST MODE: real sends, nominated recipients only');
const noList = await setControl(EMAIL, MODE.DESIGNATED_TEST, { by: 'mondo', reason: 'testing', env: READY_ENV });
check('test mode with no list is refused', noList.ok === false, noList.error,
  'otherwise "test mode" is just sending to strangers with a reassuring name');

await setDesignatedRecipients(EMAIL, ['Mondoesanai@Gmail.com', 'spare@example.test'], { by: 'mondo' });
check('the list is normalised to lower case',
  (await getControl(EMAIL)).designatedRecipients.includes('mondoesanai@gmail.com'),
  JSON.stringify((await getControl(EMAIL)).designatedRecipients));

const testOn = await setControl(EMAIL, MODE.DESIGNATED_TEST, { by: 'mondo', reason: 'designated test', env: READY_ENV });
check('now test mode starts', testOn.ok === true, JSON.stringify(testOn).slice(0, 140));

const toListed = await maySendNow(EMAIL, { recipient: 'mondoesanai@gmail.com', env: READY_ENV });
check('a nominated recipient is allowed', toListed.ok === true, JSON.stringify(toListed).slice(0, 140));
check('and it is labelled a REAL send, not a simulation',
  toListed.realSend === true && /real message to a real inbox/.test(toListed.labelled || ''),
  toListed.labelled,
  'a test send that reads as a simulation is how somebody gets emailed by accident');

const toStranger = await maySendNow(EMAIL, { recipient: 'someone@realprospect.test', env: READY_ENV });
check('anyone NOT on the list is refused', toStranger.ok === false, toStranger.reason);
check('however eligible they look', toStranger.code === 'not-designated', toStranger.code);

// ---------------------------------------------------------------------------
section('C6  PILOT MODE is capped, and stops itself');
const pilot = await setControl(EMAIL, MODE.PILOT, { by: 'mondo', reason: 'small external pilot', env: READY_ENV, pilotTotal: 3 });
check('a pilot starts', pilot.ok === true, JSON.stringify(pilot).slice(0, 120));
check('with the total it was given', (await getControl(EMAIL)).pilot.total === 3, JSON.stringify((await getControl(EMAIL)).pilot));

const greedy = await setControl(EMAIL, MODE.PILOT, { by: 'mondo', reason: 'bigger', env: READY_ENV, pilotTotal: 10000 });
check('a pilot cannot be asked to be large', greedy.ok === true && (await getControl(EMAIL)).pilot.total === PILOT_MAX_TOTAL,
  `${(await getControl(EMAIL)).pilot.total} vs ceiling ${PILOT_MAX_TOTAL}`);

await setControl(EMAIL, MODE.PILOT, { by: 'mondo', reason: 'three only', env: READY_ENV, pilotTotal: 3 });
for (let i = 0; i < 3; i++) await countPilotSend(EMAIL);
const afterPilot = await getControl(EMAIL);
check('after its last send the pilot pauses ITSELF', afterPilot.mode === MODE.PAUSED, afterPilot.mode);
check('and says why', /pilot limit/.test(afterPilot.reason), afterPilot.reason);
const afterGate = await maySendNow(EMAIL, { recipient: 'x@y.test', env: READY_ENV });
check('and nothing further may send', afterGate.ok === false, afterGate.reason);

// ---------------------------------------------------------------------------
section('C7  NEGATIVE CONTROLS — remove a validation, the suite goes red');
// Each of the three validations is removed in turn. If any one of them were
// the only thing standing between an unready state and a send, this section
// would pass with it gone.
await makeReady();
await setControl(EMAIL, MODE.RUNNING, { by: 'test', reason: 'for the negative controls', env: READY_ENV });

check('1/3 — with the control set to RUNNING but the environment broken, the gate still refuses',
  (await maySendNow(EMAIL, { env: {} })).ok === false,
  'this is the per-run/per-send re-validation; without it a stale switch sends on a revoked key');
check('   and it says NOT READY rather than switched off',
  (await maySendNow(EMAIL, { env: {} })).code === 'not-ready',
  (await maySendNow(EMAIL, { env: {} })).code);

// 2/3: the switch itself.
await setControl(EMAIL, MODE.OFF, { by: 'test', reason: 'negative control' });
check('2/3 — with everything ready but the switch off, nothing may send',
  (await maySendNow(EMAIL, { env: READY_ENV })).ok === false,
  'readiness alone must never authorise sending');

// 3/3: the per-recipient check, which is the whole of test mode.
await setDesignatedRecipients(EMAIL, ['only@me.test'], { by: 'test' });
await setControl(EMAIL, MODE.DESIGNATED_TEST, { by: 'test', reason: 'negative control', env: READY_ENV });
check('3/3 — in test mode, a run-level pass does NOT imply a recipient-level pass',
  (await maySendNow(EMAIL, { env: READY_ENV })).ok === false
  && (await maySendNow(EMAIL, { recipient: 'only@me.test', env: READY_ENV })).ok === true,
  'the run-level check cannot do this: it does not know who the recipients are');

// ---------------------------------------------------------------------------
section('C8  EMAIL AND SMS ARE SEPARATE SWITCHES');
// Different laws, different providers, different consent. One switch across
// both is how a legal obligation for one gets satisfied by a control for the other.
await setControl(EMAIL, MODE.RUNNING, { by: 'test', reason: 'email on', env: READY_ENV });
const smsControl = await getControl(CHANNEL.SMS);
check('turning email on leaves SMS off', smsControl.mode === MODE.OFF, smsControl.mode);
const smsGate = await maySendNow(CHANNEL.SMS, { recipient: '+19725550143', env: READY_ENV });
check('and SMS still refuses', smsGate.ok === false, smsGate.reason);
const smsOn = await setControl(CHANNEL.SMS, MODE.RUNNING, { by: 'test', reason: 'try sms', env: READY_ENV });
check('SMS cannot be switched on either — it has its own blockers',
  smsOn.ok === false, JSON.stringify(smsOn).slice(0, 160),
  'no Twilio credentials and no A2P registration');

// ---------------------------------------------------------------------------
section('C9  EMERGENCY STOP, and what it must NOT touch');
await setControl(EMAIL, MODE.RUNNING, { by: 'test', reason: 'running before the stop', env: READY_ENV });
const panic = await emergencyStop({ by: 'mondo', reason: 'something is wrong' });
check('it stops', panic.ok === true, JSON.stringify(panic).slice(0, 120));
check('email is off', (await getControl(EMAIL)).mode === MODE.OFF);
check('SMS is off', (await getControl(CHANNEL.SMS)).mode === MODE.OFF);
check('and it names what it deliberately left running',
  panic.untouched.some((u) => /revision/.test(u)) && panic.untouched.some((u) => /opt-out|STOP/i.test(u)),
  panic.untouched.join(' | '),
  'an emergency stop that also stops honouring STOP messages is the opposite of safe');
check('the stop is in the audit trail with its reason',
  (await controlAudit(EMAIL))[0].reason === 'something is wrong',
  (await controlAudit(EMAIL))[0].reason);

// ---------------------------------------------------------------------------
section('C10  the stage model separates "code is finished" from "it has worked"');
check('blockers other than the switch mean NEEDS_ACCOUNT',
  stageFor({ blockers: [{ code: 'no-cold-sender' }], mode: 'off' }) === STAGE.NEEDS_ACCOUNT);
check('only the switch outstanding means LOCAL_VERIFIED, not ready-to-go',
  stageFor({ blockers: [{ code: 'outreach-off' }], mode: 'off' }) === STAGE.LOCAL_VERIFIED,
  'a passing test suite says the code is finished and nothing about the provider');
check('running is RUNNING', stageFor({ blockers: [], mode: 'running' }) === STAGE.RUNNING);
check('a completed designated test promotes it',
  stageFor({ blockers: [], mode: 'off', evidence: { designatedComplete: true } }) === STAGE.DESIGNATED_VERIFIED);

section('C10b  and a channel cannot be promoted by reasoning about it');
const ev0 = await verificationEvidence(EMAIL);
check('nothing is claimed before anything happened', ev0.designatedComplete === false, JSON.stringify(ev0.designated));
await recordVerificationStep(EMAIL, 'sent', { to: 'mondoesanai@gmail.com' });
await recordVerificationStep(EMAIL, 'delivered');
const partial = await verificationEvidence(EMAIL);
check('a send that was accepted but not replied to is NOT verified',
  partial.designatedComplete === false, JSON.stringify(partial.designated),
  'an accepted API call proves the API call');
await recordVerificationStep(EMAIL, 'replied');
await recordVerificationStep(EMAIL, 'optedOut');
const full = await verificationEvidence(EMAIL);
check('all four steps together are what count', full.designatedComplete === true, JSON.stringify(full.designated));

// ---------------------------------------------------------------------------
section('C11  every blocker tells the owner what to do about it');
const annotated = annotate([
  { code: 'no-cold-sender', text: 'x', ownerAction: true },
  { code: 'invented-code-nobody-wrote-up', text: 'the send path reported this', ownerAction: true },
]);
check('a documented blocker says what to do', /Open an account/.test(annotated[0].youDo), annotated[0].youDo.slice(0, 60));
check('where to do it', /instantly\.ai/.test(annotated[0].where), annotated[0].where.slice(0, 50));
check('how the software checks it', annotated[0].howChecked.length > 20, annotated[0].howChecked.slice(0, 50));
check('and what it unlocks', /cold email/i.test(annotated[0].unlocks), annotated[0].unlocks);
check('an UNDOCUMENTED blocker is still shown', annotated[1].documented === false && !!annotated[1].text,
  'hiding what we cannot explain is how an owner comes to believe a list is complete when it is not');
check('every documented action names a real channel',
  Object.values(OWNER_ACTIONS).every((a) => Object.values(CHANNEL).includes(a.channel)),
  Object.values(OWNER_ACTIONS).map((a) => a.channel).join(','));



// ---------------------------------------------------------------------------
section('C12  the written-up advice is keyed to codes that are really emitted');
// R25.1 — the first version of this keyed SMS advice to 'twilio-missing' and
// 'a2p-registration'. `smsReadiness` emits 'no-credentials' and
// 'registration-not-approved'. So every SMS blocker rendered as "not yet
// written up" while perfectly good advice sat in a file, keyed to codes
// nothing produces. It was only visible in a screenshot, which is not a test.
const { sendReadiness } = await import('../lib/outreach-email.js');
const { smsReadiness } = await import('../lib/sms-outreach.js');

const emailCodes = (await sendReadiness({ env: {} })).blockers.map((b) => b.code);
const smsCodes = (await smsReadiness({ env: {} })).blockers.map((b) => b.code);
const bookingCodes = (await liveBlockers(CHANNEL.BOOKING, { env: {} })).blockers.map((b) => b.code);

for (const [label, codes] of [['email', emailCodes], ['sms', smsCodes], ['booking', bookingCodes]]) {
  const undocumented = codes.filter((c) => !OWNER_ACTIONS[c]);
  check(`every ${label} blocker a real check emits is written up`,
    undocumented.length === 0,
    undocumented.length ? `undocumented: ${undocumented.join(', ')}` : `${codes.length} codes, all documented`);
}

check('and the advice names a channel matching where it is emitted',
  OWNER_ACTIONS['no-credentials'].channel === CHANNEL.SMS
  && OWNER_ACTIONS['no-cold-sender'].channel === CHANNEL.EMAIL
  && OWNER_ACTIONS['google-freebusy'].channel === CHANNEL.BOOKING,
  'advice filed under the wrong channel shows on the wrong card');



// ---------------------------------------------------------------------------
section('C13  every new control endpoint sits BEHIND the password gate');
// These endpoints start sending, stop sending, and change the planning rates.
// One of them landing above the `authed(req)` line would put the outreach
// switch on the public internet.
const { readFile } = await import('node:fs/promises');
const adminSrc = await readFile(new URL('../api/admin.js', import.meta.url), 'utf8');
const gateAt = adminSrc.indexOf('if (!authed(req)) return res.status(401)');
check('the gate exists', gateAt > 0, String(gateAt));
for (const name of ['acq-setup', 'acq-control', 'acq-designated', 'acq-stop', 'acq-audit', 'acq-rate', 'acq-verify-step']) {
  const at = adminSrc.indexOf(`case '${name}'`);
  check(`?do=${name} is defined after the gate`, at > gateAt, `case at ${at}, gate at ${gateAt}`);
}
check('and the emergency stop accepts GET as well as POST',
  /case 'acq-stop'[\s\S]{0,400}req\.query\.by/.test(adminSrc),
  'the one time you need a stop is the time a POST helper has broken');



// ---------------------------------------------------------------------------
section('C14  R25.7 — nominating test recipients from the screen');
// `?do=acq-designated` existed with nothing pointing at it, so test mode could
// not be entered from the dashboard at all: the control refuses it while the
// list is empty, and there was no way to make it not empty. An endpoint nobody
// can reach is the same as no endpoint.
const acq = await import('../public/acquisition.js');
const emailCard = {
  channel: 'email', designatedRecipients: [], blockers: [], sending: false,
  stage: 'local-verified', stageLabel: 'Locally verified', stageMeaning: 'x',
  modeLabel: 'Off', modeMeaning: 'y', verification: { designatedComplete: false, note: 'n' },
};
const empty = acq.renderDesignatedForm(emailCard);
check('the form renders on the email card', /data-dsg-save="email"/.test(empty), empty.slice(0, 80));
check('it has an input to type into', /class="dsg-input"/.test(empty));
check('it says test mode cannot start with none nominated',
  /test mode cannot be started/.test(empty), empty.slice(0, 200));
check('and it is open by default when the list is empty',
  /<details class="dsg" open>/.test(empty), 'the one state the owner must act on should not be collapsed');
check('it warns that the messages are REAL',
  /are <b>real<\/b>/.test(empty), 'a test send that reads as a simulation is how somebody gets emailed by accident');

const filled = acq.renderDesignatedForm({ ...emailCard, designatedRecipients: ['a@b.test', 'c@d.test'] });
check('existing recipients are shown back', /a@b\.test/.test(filled) && /c@d\.test/.test(filled));
check('the input is pre-filled with them', /value="a@b\.test, c@d\.test"/.test(filled));
check('and a Remove all appears only when there is something to remove',
  /data-dsg-clear="email"/.test(filled) && !/data-dsg-clear/.test(empty));

check('booking gets no form — it has no recipients',
  acq.renderDesignatedForm({ ...emailCard, channel: 'booking' }) === '');
check('SMS gets one, with a phone-shaped placeholder',
  /data-dsg-save="sms"/.test(acq.renderDesignatedForm({ ...emailCard, channel: 'sms' }))
  && /\+1972/.test(acq.renderDesignatedForm({ ...emailCard, channel: 'sms' })));

section('C14b  a typo is rejected where it can be seen, not stored');
// The list is compared against the real recipient address at send time, so an
// entry that cannot possibly match is worse than no entry: test mode refuses
// everybody, looks broken, and the owner goes hunting in the send path.
check('a bare word is not an email', validRecipient(CHANNEL.EMAIL, 'bob').ok === false);
check('and the reason says why', /not an email/.test(validRecipient(CHANNEL.EMAIL, 'bob').why));
check('a real address is', validRecipient(CHANNEL.EMAIL, 'Bob@Example.COM').ok === true);
check('and is normalised to lower case', validRecipient(CHANNEL.EMAIL, 'Bob@Example.COM').value === 'bob@example.com');
check('an email is not a phone number', validRecipient(CHANNEL.SMS, 'bob@example.com').ok === false);
check('a phone number is normalised to +E.164',
  validRecipient(CHANNEL.SMS, '(972) 555-0143').value === '+9725550143',
  validRecipient(CHANNEL.SMS, '(972) 555-0143').value);

const mixed = await setDesignatedRecipients(CHANNEL.EMAIL, ['good@example.test', 'bob', '', 'good@example.test'], { by: 'test' });
check('the valid one is saved', mixed.designatedRecipients.includes('good@example.test'));
check('the typo is rejected, not silently dropped',
  mixed.rejected.some((r) => r.value === 'bob'), JSON.stringify(mixed.rejected),
  'a silently shortened list is how somebody believes they nominated an address they did not');
check('a duplicate is not two recipients', mixed.designatedRecipients.length === 1, JSON.stringify(mixed.designatedRecipients));
check('an empty string is neither saved nor reported as a rejection',
  !mixed.rejected.some((r) => r.value === ''), JSON.stringify(mixed.rejected));
check('and the result says what happened in words', /1 saved, 1 rejected/.test(mixed.note), mixed.note);

check('a rejected entry cannot be used as a test recipient',
  (await maySendNow(CHANNEL.EMAIL, { recipient: 'bob', env: READY_ENV })).ok === false,
  'the whole point: it would never have matched anything');

section('C14c  the screen is really wired to the endpoint');
const pageSrc = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
check('Save posts to acq-designated', /data-dsg-save[\s\S]{0,600}acq-designated/.test(pageSrc));
check('Remove all posts an empty list', /data-dsg-clear[\s\S]{0,400}recipients:\s*\[\]/.test(pageSrc));
check('and removing them asks first',
  /data-dsg-clear[\s\S]{0,300}confirm\(/.test(pageSrc),
  'clearing the list silently disables test mode');



// ---------------------------------------------------------------------------
section('C15  R25.8 — prospecting surfaces itself when it is actually sending');
// THE CAUSE, NAMED. The earlier report that "a real click on Open prospecting
// tools does not navigate at 390px" was WRONG, and the browser says so: with
// the disclosure opened first — which is what a person does, because the
// summary is the only visible part — the click reaches Acquisition at both
// 390px and 1440px.
//
// What misled the probe is worth recording, because it will mislead the next
// one: a button inside a CLOSED <details> still reports a plausible
// 179x44 box with `display: inline-block` and `visibility: visible`. It looks
// clickable to any geometry check. It simply is not the element at those
// coordinates, so a coordinate click lands on whatever is.
//
// The real problem underneath is placement, not wiring: the emergency stop
// should not be two taps deep behind the word "Advanced" while outreach is
// running.
const quiet = acq.outreachSurfacing([]);
check('with nothing sending it stays collapsed', quiet.open === false, JSON.stringify(quiet));
check('and keeps its ordinary name', /^Advanced/.test(quiet.summary), quiet.summary,
  'prospecting answers no everyday question, so burying it is correct while it is idle');
check('with no banner', quiet.banner === null);

const live = acq.outreachSurfacing([{ channel: 'email', mode: 'designated-test', label: 'Test mode — nominated recipients only' }]);
check('with email sending it opens itself', live.open === true, JSON.stringify(live).slice(0, 120));
check('and the summary says to open it to STOP', /SENDING/.test(live.summary) && /stop it/.test(live.summary), live.summary);
check('naming the channel and the mode', /email/.test(live.banner) && /Test mode/.test(live.banner), live.banner);

const both = acq.outreachSurfacing([
  { channel: 'email', mode: 'running', label: 'Running' },
  { channel: 'sms', mode: 'pilot', label: 'Limited pilot' },
]);
check('two channels are both named', /email/.test(both.banner) && /sms/.test(both.banner), both.banner);

check('a malformed answer is treated as nothing sending, for PRESENTATION only',
  acq.outreachSurfacing(null).open === false && acq.outreachSurfacing([{}]).open === false,
  'this changes a disclosure, never a gate — the send path has its own checks');

section('C15b  the cheap endpoint exists and does not compute readiness');
check('?do=acq-sending is defined after the auth gate',
  adminSrc.indexOf("case 'acq-sending'") > gateAt);
check('it reads the control only, with no provider calls',
  /case 'acq-sending'[\s\S]{0,700}getControl[\s\S]{0,300}SENDING_MODES/.test(adminSrc)
  && !/case 'acq-sending'[\s\S]{0,700}liveBlockers/.test(adminSrc),
  'arriving at Contacts must not pay for three readiness computations and a Google token exchange');

section('C15c  the page is really wired to it');
check('the Contacts loader calls the surfacing', /surfaceOutreachIfSending\(\)/.test(pageSrc));
check('which uses the shared decision rather than its own copy',
  /acqMod\.outreachSurfacing/.test(pageSrc), 'two copies of this rule would drift');



// ---------------------------------------------------------------------------
section('C16  R25.9 — the setup list is DERIVED, not written by hand');
// A hand-written list drifts from what the software checks, and then sends the
// owner off to do something already done — or leaves out the one thing really
// stopping him. Every step here comes from a blocker a real check just emitted.
const { buildSetupList, setupListSummary, acquisitionSetup } = await import('../lib/acquisition-setup.js');
const { EFFORT } = await import('../lib/acquisition-readiness.js');
const setupAll = await acquisitionSetup({ env: {} });
const slist = setupAll.setupList;

check('a list was produced', slist.length > 0, `${slist.length} steps`);
check('every step traces back to a real blocker',
  slist.every((s) => s.covers.length > 0 && s.covers.every((t) => typeof t === 'string' && t.length > 5)),
  'a step with no blocker behind it is a reminder somebody typed in');
const allBlockerTexts = Object.values(setupAll.channels)
  .flatMap((c) => c.blockers.filter((b) => b.code !== 'outreach-off').map((b) => b.text));
const covered = slist.flatMap((s) => s.covers);
check('and every outstanding blocker is covered by exactly one step',
  allBlockerTexts.every((t) => covered.filter((c) => c === t).length === 1),
  `${allBlockerTexts.length} blockers, ${covered.length} covered`);

section('C16b  RULE ONE: no duplicates');
// Three missing Twilio variables are three blockers and ONE errand. A list
// that asks the owner to open the same account three times teaches him to skim.
const twilioSteps = slist.filter((s) => /Twilio account/.test(s.youDo));
check('the three Twilio variables collapse into one step', twilioSteps.length === 1, `${twilioSteps.length} steps`);
check('and that step says it clears three checks', twilioSteps[0].blockerCount === 3, String(twilioSteps[0].blockerCount));
check('no two steps ask for the same thing in the same channel',
  new Set(slist.map((s) => `${s.channel}::${s.youDo}`)).size === slist.length,
  `${slist.length} steps, ${new Set(slist.map((s) => `${s.channel}::${s.youDo}`)).size} distinct errands`);

section('C16c  RULE TWO: no fiction');
// A step exists only while its blocker does — not greyed out, not "done",
// absent — because the check it came from no longer fires.
const withSecret = buildSetupList({
  email: { blockers: [{ code: 'no-pricing', text: 'x', youDo: 'Set the price', where: 'w', howChecked: 'h', unlocks: 'u', effort: EFFORT.DASHBOARD, yours: true }] },
});
check('a channel with one blocker yields exactly one step', withSecret.length === 1, String(withSecret.length));
const none = buildSetupList({ email: { blockers: [] }, sms: { blockers: [] }, booking: { blockers: [] } });
check('and no blockers yields NO steps, not a congratulatory one', none.length === 0, String(none.length));
check('the switch itself is never a step',
  !slist.some((s) => /press Start|switch it on/i.test(s.youDo)),
  'the switch is what the list leads TO, not another chore on it');

section('C16d  the order is the fastest honest route to the first email');
const actionable = slist.filter((s) => !s.ownerDecision);
check('email comes before booking and SMS',
  actionable.findIndex((s) => s.channel === 'email') === 0
  && actionable.filter((s) => s.channel === 'email').every((s, i, a) => s.n <= a[a.length - 1].n),
  actionable.map((s) => s.channel).join(','));
check('within email, dashboard work comes before paid accounts',
  (() => {
    const e = actionable.filter((s) => s.channel === 'email').map((s) => s.effort);
    return e.every((v, i) => i === 0 || e[i - 1] <= v);
  })(),
  actionable.filter((s) => s.channel === 'email').map((s) => s.effortLabel).join(' | '),
  'so four things can be cleared before deciding whether to pay for anything');
check('a standing decision is never a next action',
  slist.filter((s) => s.ownerDecision).every((s) => s.n > Math.max(...actionable.map((a) => a.n))),
  slist.map((s) => `${s.n}${s.ownerDecision ? 'D' : ''}`).join(','));
check('every step says where, what it unlocks, and how it is checked',
  slist.every((s) => s.where && s.unlocks && s.howChecked));

section('C16e  the summary counts what is really left');
const sum = setupListSummary(slist, setupAll.channels);
check('it counts only actionable steps', sum.total === actionable.length, `${sum.total} vs ${actionable.length}`);
check('it says how many stand before the first email',
  /stand between you and the first cold email/.test(sum.endsWith), sum.endsWith);
check('and how many are free', / free and take/.test(sum.endsWith), sum.endsWith);
check('it says the list is generated, not typed',
  /generated from the checks the send path itself runs/.test(sum.note), sum.note);

const doneSum = setupListSummary([], { email: { blockers: [] } });
check('with nothing left it points at the switch rather than inventing work',
  /press Start on the email card/.test(doneSum.endsWith), doneSum.endsWith);

section('C16f  it renders, and it is on the screen');
const html = acq.renderSetupList(slist, sum);
check('the list renders', /class="slist-ol"/.test(html));
check('with numbered steps', /class="sl-n">1</.test(html));
check('the multi-check step offers its detail', /The 3 checks this clears/.test(html));
check('standing decisions render apart from the numbered work',
  /standing decisions/i.test(html) && /slist-dec/.test(html));
check('an empty list says nothing is outstanding',
  /Nothing outstanding/.test(acq.renderSetupList([], doneSum)));
check('and the Setup screen actually includes it',
  /renderSetupList\(s\.setupList, s\.setupListSummary\)/.test(
    await readFile(new URL('../public/acquisition.js', import.meta.url), 'utf8')),
  'an orphan renderer is the thing this whole part exists to stop');

done();
