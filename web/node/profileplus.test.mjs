// Tests for the ProfilePlus mock ESProFile (development builds: `make PROFILEPLUS=<ProfilePlus/core>`).
// Skipped on a plain build. Some tests need media that is not shipped:
//
//   LISA_TEST_PROFILE  a Lisa Office System 3.1 ProFile image
//   LISA_TEST_ROM      a boot ROM (16 KB image, or "lo,hi" pair)
//   LISA_TEST_PROBE    ProfilePlus's bus probe floppy (ProfilePlus/build/probe/probe.dc42)
//   LISA_TEST_SELECTOR the Cameo/Aphid Selector ProFile image (ESProFile's SDTemplate/rescue/selector.image)
//   LISA_TEST_PPDISK   ProfilePlus's tool floppy with the driver (ProfilePlus/build/lisa/profileplus.dc42)
//   LISA_TEST_PPBRIDGE ProfilePlus's host bridge (ProfilePlus/build/bridge/ppbridge); the "serial:" test
//                      needs no mock, so it runs on a plain build too
//
//   LISA_TEST_PROFILE="/path/LOS 3.1.image" LISA_TEST_ROM=/path/rom LISA_TEST_PROBE=/path/probe.dc42 \
//     node --test node/profileplus.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer as netServer, connect as netConnect } from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Lisa, PP, KEY } from '../js/lisa.js';

const probe = await Lisa.create();
const skip = probe.pp ? false : 'plain build (make PROFILEPLUS=... to include the mock)';
const profilePath = process.env.LISA_TEST_PROFILE;
const skipBoot = skip || (profilePath ? false : 'set LISA_TEST_PROFILE to an LOS 3.1 ProFile image');
const probePath = process.env.LISA_TEST_PROBE, romPath = process.env.LISA_TEST_ROM;
const skipProbe = skipBoot || (probePath && romPath ? false : 'set LISA_TEST_PROBE and LISA_TEST_ROM');
const selectorPath = process.env.LISA_TEST_SELECTOR;
const skipSelector = skipBoot || (selectorPath && romPath ? false : 'set LISA_TEST_SELECTOR and LISA_TEST_ROM');
const ppDiskPath = process.env.LISA_TEST_PPDISK;
const skipDriver = skipBoot || (ppDiskPath ? false : 'set LISA_TEST_PPDISK');
const bridgePath = process.env.LISA_TEST_PPBRIDGE;
const skipSerial = (profilePath ? false : 'set LISA_TEST_PROFILE to an LOS 3.1 ProFile image') ||
  (ppDiskPath && bridgePath ? false : 'set LISA_TEST_PPDISK and LISA_TEST_PPBRIDGE');

function loadRom() {
  const parts = romPath.split(',');
  return parts.length === 2 ? { lo: readFileSync(parts[0]), hi: readFileSync(parts[1]) } : readFileSync(romPath);
}

const u16 = (b, o) => (b[o] << 8) | b[o + 1];
const ascii = (b, o, n) => String.fromCharCode(...b.subarray(o, o + n));

// Messages in a device -> Lisa frame: [{ type, payload }]
function messages(frame) {
  const out = [], len = u16(frame, 8);
  for (let pos = 0; pos + 2 <= len;) {
    const type = frame[16 + pos], n = frame[16 + pos + 1];
    out.push({ type, payload: [...frame.subarray(16 + pos + 2, 16 + pos + 2 + n)] });
    pos += 2 + n + (n & 1);
  }
  return out;
}

// A Lisa -> device frame
function lisaFrame(seq, msgs) {
  const f = new Uint8Array(532);
  f.set([0x50, 0x50, 1, 0, seq >> 8, seq & 255]);
  let used = 0;
  for (const [type, payload] of msgs) {
    f[16 + used] = type; f[17 + used] = payload.length; f.set(payload, 18 + used);
    used += 2 + payload.length + (payload.length & 1);
  }
  f[8] = used >> 8; f[9] = used & 255;
  return f;
}

test('capability block identifies the device', { skip }, async () => {
  const lisa = await Lisa.create();
  const caps = lisa.pp.block(PP.BLK_CAPS);
  assert.equal(ascii(caps, 0, 16), 'ProfilePlus 0001');
  assert.equal(ascii(caps, 28, 23), 'LisaEm ProfilePlus mock');
  assert.equal(u16(caps, 18), 516);
  assert.equal(lisa.pp.block(0x001234), null, 'ordinary blocks are not magic');
  assert.equal(lisa.pp.block(0xfffefd), null, 'no Cameo/Aphid blocks without an SD card');
  lisa.pp.sdWrite('profile.image', new Uint8Array(5175296));
  assert.ok(lisa.pp.sdMount('profile.image'));
  const status = lisa.pp.block(0xfffefd);
  assert.match(ascii(status, 0, 10), /^ {3}0000000$/, 'Aphid status: uptime 0 before power-on');
});

test('events posted by the host reach the mailbox, and repeated reads are idempotent', { skip }, async () => {
  const lisa = await Lisa.create();
  assert.ok(lisa.pp.pointer(360, 182));
  assert.ok(lisa.pp.key(0x4e, true));
  assert.ok(lisa.pp.button(true));
  lisa.pp.setFlags({ active: true });
  assert.equal(lisa.pp.queued, 3);

  const f1 = lisa.pp.block(PP.BLK_MAILBOX, 0);         // new session
  assert.equal(u16(f1, 0), 0x5050);
  assert.equal(u16(f1, 4), 1, 'frame 1');
  assert.ok(f1[3] & 1, 'ACTIVE flag');
  assert.deepEqual(messages(f1), [
    { type: PP.POINTER_ABS, payload: [1, 104, 0, 182] },
    { type: PP.KEY, payload: [0x4e, 1] },
    { type: PP.BUTTON, payload: [1] },
  ]);
  // ack $FFFF is frame 1's predecessor (sequence numbers wrap 65535 -> 1): the same frame again
  assert.deepEqual(lisa.pp.block(PP.BLK_MAILBOX, 0xffff), f1, 'repeated read: identical frame');
  assert.equal(lisa.pp.stats().mailboxResends, 1);

  // an ack the device can't place: RESYNC, next frame after it
  const r = lisa.pp.block(PP.BLK_MAILBOX, 500);
  assert.ok(r[3] & 8, 'RESYNC flag');
  assert.equal(u16(r, 4), 501);
  assert.equal(lisa.pp.stats().resyncs, 1);
});

test('a screen sent by the driver is reassembled', { skip }, async () => {
  const lisa = await Lisa.create();
  lisa.pp.block(PP.BLK_MAILBOX, 0);
  const hello = [0, 1, 0, 3, 0x02, 0xd0, 0x01, 0x6c, 0, 90, 0, 3];
  assert.ok(lisa.pp.block(PP.BLK_MAILBOX, 1, lisaFrame(1, [[0x41, hello], [0x45, [...Buffer.from('driver up')]]])));
  assert.deepEqual(lisa.pp.logs(), ['driver up']);
  assert.equal(lisa.pp.info().helloCount, 1);

  const fb = new Uint8Array(32760);
  for (let i = 0; i < fb.length; i++) fb[i] = (i * 7) & 255;
  for (let c = 0; c < 64; c++) {
    const chunk = new Uint8Array(532), valid = Math.min(512, fb.length - c * 512);
    chunk.set([0x53, 0x43, 0, 9, c >> 8, c & 255, valid >> 8, valid & 255, 0, 90, 0x01, 0x6c]);
    chunk.set(fb.subarray(c * 512, c * 512 + valid), 20);
    lisa.pp.block(PP.BLK_SCREEN, c, chunk);
  }
  lisa.pp.block(PP.BLK_MAILBOX, 2, lisaFrame(2, [[0x44, [0, 9, 0, 64]]]));
  const s = lisa.pp.screen();
  assert.ok(s, 'a screen arrived');
  assert.equal(s.width, 720); assert.equal(s.height, 364); assert.equal(s.frame, 9);
  assert.deepEqual(s.bits, fb);
  assert.equal(lisa.pp.stats().chunksRx, 64);
});

test('device state is part of snapshots', { skip }, async () => {
  const lisa = await Lisa.create();
  lisa.pp.key(0x20, true);
  const snap = lisa.snapshot();
  const a = lisa.pp.block(PP.BLK_MAILBOX, 0);
  assert.equal(lisa.pp.queued, 0);
  lisa.restore(snap);
  assert.equal(lisa.pp.queued, 1, 'the queued key is back');
  assert.deepEqual(lisa.pp.block(PP.BLK_MAILBOX, 0), a);
});

test('LOS 3.1 still boots from a ProFile on the hooked build', { skip: skipBoot }, async () => {
  const lisa = await Lisa.create();
  assert.ok(lisa.mountProfile(readFileSync(profilePath), 'los31.image'));
  assert.ok(lisa.bootProfile());
  lisa.run(60000);
  const s = await lisa.waitForStable({ timeout: 120000 });
  assert.ok(s.inkCount() > 5000, 'something is drawn');
  assert.equal(lisa._c('running_os', 'number', [], []), 1, 'Office System detected');
  const st = lisa.pp.stats();
  assert.equal(st.capsReads + st.mailboxReads + st.framesRx, 0, 'LOS itself never touches the ProfilePlus blocks');
  if (process.env.LISA_TEST_SHOT) (await import('node:fs')).writeFileSync(process.env.LISA_TEST_SHOT, s.toPNG());
});

// ---- bus level: a bare-metal program on the Lisa talks to the mock over the emulated parallel port ----

// The probe's results block at $804 (ProfilePlus lisa/probe/probe.s).
function probeResults(lisa) {
  const r = lisa.readMemory(0x804, 46, 1);
  return {
    magic: ascii(r, 0, 4), step: u16(r, 4), err: r[6], caps: ascii(r, 8, 16),
    event: { type: r[24], len: r[25], payload: [...r.subarray(26, 26 + Math.min(r[25], 6))] },
    eventSeq: u16(r, 32), ack: u16(r, 34), polls: (r[36] << 24 | r[37] << 16 | r[38] << 8 | r[39]) >>> 0,
    status: [...r.subarray(40, 44)], tries: u16(r, 44),
  };
}

function runUntil(lisa, what, pred, ms) {
  for (let t = 0; t < ms; t += 100) {
    lisa.run(100);
    const r = probeResults(lisa);
    if (r.magic === 'PPRB' && r.step & 0x8000)
      assert.fail(`probe failed at step ${r.step & 0x7fff} with lisa_io error ${r.err}, status ${r.status} (waiting for ${what})`);
    if (pred(r)) return r;
  }
  assert.fail(`timed out waiting for ${what}: ${JSON.stringify(probeResults(lisa))}`);
}

test('bus: the bare-metal probe talks to the mock over the parallel port', { skip: skipProbe }, async () => {
  const lisa = await Lisa.create();
  assert.ok(lisa.insertFloppy(readFileSync(probePath), 'probe.dc42'));
  lisa.loadROM(loadRom());
  lisa.powerOn({ boot: 'floppy' });
  runUntil(lisa, 'the probe to start', (r) => r.magic === 'PPRB' && r.step >= 1, 15000);

  // With a ProFile attached at power-on the ROM boots it instead of the floppy, so the drive is attached
  // once the probe runs; the probe retries its first read until a drive answers.
  assert.ok(lisa.mountProfile(readFileSync(profilePath), 'los31.image'));

  let r = runUntil(lisa, 'the capability block and a new session', (x) => x.step >= 3, 60000);
  assert.equal(r.caps, 'ProfilePlus 0001', 'capability signature read over the bus');
  assert.equal(lisa.pp.stats().capsReads, 1);
  assert.ok(lisa.pp.stats().mailboxReads >= 1, 'new-session read');

  // a key event posted on the host side reaches the Lisa
  lisa.run(300);
  assert.equal(probeResults(lisa).step, 3, 'still waiting while nothing is queued');
  assert.ok(lisa.pp.key(0x4e, true));
  r = runUntil(lisa, 'the event', (x) => x.step >= 4, 5000);
  assert.deepEqual(r.event, { type: PP.KEY, len: 2, payload: [0x4e, 1] });
  assert.equal(r.eventSeq, 2, 'the event came in frame 2 (frame 1 opened the session)');
  assert.ok(r.polls >= 1);

  // HELLO, LOG, and the whole screen
  r = runUntil(lisa, 'HELLO, LOG and the screen', (x) => x.step >= 7, 60000);
  const info = lisa.pp.info();
  assert.equal(info.helloCount, 1);
  assert.deepEqual([info.drvVer, info.osId, info.width, info.height, info.rowbytes], [1, 0, 720, 364, 90]);
  assert.deepEqual(lisa.pp.logs(), ['probe: hello from bare metal']);
  const st = lisa.pp.stats();
  assert.equal(st.chunksRx, 64);
  assert.equal(st.chunksBad + st.framesBad + st.framesDup, 0);
  assert.equal(st.screens, 1);
  assert.equal(r.ack, 3, 'the device acknowledged all three of the probe frames');

  const sent = lisa.pp.screen(), real = lisa.screen();
  assert.ok(sent, 'a screen arrived');
  assert.equal(sent.frame, 1);
  assert.equal(sent.chunks, 64);
  assert.ok(real.inkCount() > 1000, 'the probe drew its pattern');
  assert.ok(Buffer.from(sent.bits).equals(Buffer.from(real.bits)), 'the screen sent over the bus matches the frame buffer bit for bit');
});

// ---- Cameo/Aphid: the real Selector manages the mock's "SD card" ----

test('aphid: the Selector lists the SD card, copies an image and boots the one selected', { skip: skipSelector }, async () => {
  const lisa = await Lisa.create();
  const selector = readFileSync(selectorPath), los = readFileSync(profilePath);
  lisa.pp.sdWrite('profile.image', selector);
  lisa.pp.sdWrite('LOS31.image', los);
  lisa.pp.sdWrite('rescue/selector.image', selector);
  assert.ok(lisa.pp.sdMount('profile.image'));
  lisa.loadROM(loadRom());
  lisa.powerOn({ boot: 'profile' });
  lisa.run(10000);

  // LisaEm's ROM leaves boot device $00 on a Lisa 2, which the Selector only maps to the built-in
  // port on a 2/10, so it asks which port to use; its scan found the mock there.
  assert.equal(lisa.pp.aphidStats().kvLoads >= 1, true, 'the Selector loaded its configuration');
  lisa.type('1');
  lisa.run(10000);
  let st = lisa.pp.aphidStats();
  assert.equal(st.listed & 3, 3, 'the Selector read both catalogue entries');
  assert.ok(st.statusReads >= 1, 'and the status line');

  // C(opy the highlighted image (LOS31.image, first in the sorted catalogue)
  lisa.type('c');
  lisa.run(2000);
  lisa.type('x\n');
  lisa.run(8000);
  st = lisa.pp.aphidStats();
  assert.ok(st.fileOps >= 1 && st.fileOpsRefused === 0, `copy accepted (${JSON.stringify(st)})`);
  const copies = lisa.pp.sdList().filter((n) => !['LOS31.image', 'profile.image'].includes(n) && n.endsWith('.image'));
  assert.equal(copies.length, 1, `one new image: ${lisa.pp.sdList()}`);
  assert.ok(Buffer.from(lisa.pp.sdRead(copies[0])).equals(los), `${copies[0]} is a copy of LOS31.image`);
  assert.ok(lisa.pp.aphidStats().listed & 4, 'the refreshed catalogue has the third entry');

  // "Operation succeeded. Press any key to continue." Then B(oot the highlighted image: the
  // Selector sends IMAGE:LOS31.image and boots from the drive.
  lisa.type(' ');
  lisa.run(3000);
  lisa.type('b');
  let os = 0;
  for (let t = 0; t < 90 && os !== 1; t++) { lisa.run(1000); os = lisa._c('running_os', 'number', [], []); }
  assert.equal(lisa.pp.currentImage, 'LOS31.image');
  assert.equal(lisa.pp.aphidStats().imageSwitches, 1);
  assert.ok(lisa.pp.drivePowered);
  assert.equal(os, 1, 'the Office System is running from the selected image');
  lisa.run(45000);              // running_os flips early in the boot; the desktop comes ~30 s later
  const s = await lisa.waitForStable({ timeout: 120000 });
  assert.ok(s.inkCount() > 5000, 'the desktop is drawn');
});

// ---- the LOS 3.1 driver: installed from a floppy, it injects input and sends screens ----

function inkIn(screen, x0, y0, x1, y1) {
  let n = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) n += screen.pixel(x, y);
  return n;
}

test('driver: installed from its floppy under LOS 3.1, it injects pointer, clicks and keys and sends screens', { skip: skipDriver }, async () => {
  const lisa = await Lisa.create();
  const pp = lisa.pp;
  assert.ok(lisa.mountProfile(readFileSync(profilePath), 'los31.image'));
  assert.ok(lisa.bootProfile());
  lisa.run(70000);
  await lisa.waitForStable({ timeout: 60000 });

  // Install: open the floppy, then the ProfilePlus tool itself (host clicks set the scene). Like the
  // Clock, it is a tool without stationery: no paper to tear off, its icon opens its window.
  assert.ok(lisa.insertFloppy(readFileSync(ppDiskPath), 'profileplus.dc42'));
  lisa.run(15000);
  lisa.doubleClick(62, 338); lisa.run(15000);
  lisa.doubleClick(68, 58);
  for (let t = 0; t < 60 && !pp.info().helloCount; t++) lisa.run(1000);
  const info = pp.info();
  assert.equal(info.helloCount, 1, 'the driver opened a session and said HELLO');
  assert.deepEqual([info.drvVer, info.osId, info.width, info.height, info.rowbytes], [1, 0x310, 720, 364, 90]);
  assert.deepEqual(pp.logs(), ['ProfilePlus driver 1 on LOS 3.1 at #9']);
  lisa.run(5000);

  // From here on, every input goes through the device and the driver.
  pp.setFlags({ active: true });
  const step = (ms = 150) => lisa.run(ms);
  const click = (x, y) => { pp.pointer(x, y); step(200); pp.button(true); step(100); pp.button(false); step(150); };
  const dclick = (x, y) => { pp.pointer(x, y); step(200); pp.button(true); step(100); pp.button(false); step(100); pp.button(true); step(100); pp.button(false); step(200); };
  const tap = (code) => { pp.key(code, true); step(60); pp.key(code, false); step(60); };
  const withKey = (mod, code) => { pp.key(mod, true); step(40); tap(code); pp.key(mod, false); step(40); };

  pp.pointer(500, 200);
  // Until the driver sees the device's ACTIVE flag it polls every 500 ms, so allow a poll and a bit
  for (let t = 0; t < 6 && (lisa.pointer().x !== 500 || lisa.pointer().y !== 200); t++) step(100);
  assert.deepEqual(lisa.pointer(), { x: 500, y: 200 }, 'the pointer is where the device put it');

  // A drag through the tool's File/Print menu: Set Aside "ProfilePlus"
  let before = lisa.screen();
  pp.pointer(100, 7); step(); pp.button(true); step(400);
  pp.pointer(110, 38); step(400);
  pp.button(false); step(8000);
  // Set aside, the tool's window closes and the tool sits on the desktop as an icon, like the Clock
  const statusInk = (sc) => inkIn(sc, 38, 112, 500, 128);       // the window's status line
  const iconInk = (sc) => inkIn(sc, 645, 282, 672, 306);         // the set-aside tool's icon (desktop grey before)
  const asideScreen = lisa.screen();
  assert.ok(statusInk(before) > 100, `the tool's window showed its status (${statusInk(before)} pixels)`);
  assert.ok(statusInk(asideScreen) < 10, `the tool's window is gone (${statusInk(asideScreen)} pixels where its status was)`);
  assert.ok(iconInk(asideScreen) - iconInk(before) > 200,
    `the tool is an icon on the desktop (${iconInk(before)} -> ${iconInk(asideScreen)} dark pixels)`);

  // Bring the ProFile window forward, tear off a LisaWrite document and open it. LisaWrite loads
  // from the ProFile while the driver keeps polling: the driver has to share the port.
  click(665, 150); step(6000);
  dclick(437, 160); step(20000);
  before = lisa.screen();
  dclick(400, 148);
  let semaphoreBusy = 0;
  for (let t = 0; t < 600; t++) { step(100); if (lisa.readMemory(0xcc0014, 1, 1)[0]) semaphoreBusy++; }
  assert.ok(semaphoreBusy > 50, `the OS ProFile driver was busy for a while (${semaphoreBusy} of 600 samples)`);
  const opened = lisa.screen();
  assert.ok(opened.diff(before) > 0.1, 'LisaWrite opened');
  // The first text line (below the title bar's border): at most the blinking insertion point
  const lineInk = (sc) => inkIn(sc, 24, 34, 80, 47);
  assert.ok(lineInk(opened) <= 16, `its first line is empty but for the insertion point (${lineInk(opened)} pixels)`);

  // Typing, with a shifted letter and a shifted digit, then an Apple-key shortcut
  withKey(KEY.SHIFT, KEY.H); tap(KEY.I); withKey(KEY.SHIFT, KEY[1]); step(3000);
  const typedInk = lineInk(lisa.screen());
  assert.ok(typedInk >= 30, `"Hi!" appeared (${typedInk} pixels)`);
  withKey(KEY.COMMAND, KEY.A); step(3000);
  const selectedInk = lineInk(lisa.screen());
  assert.ok(selectedInk >= 4 * typedInk, `Apple-A selected the text (${typedInk} -> ${selectedInk} pixels)`);

  // A full screen, sent over the bus, matches the frame buffer
  pp.requestScreen(PP.SCREEN_ONCE);
  for (let t = 0; t < 100 && !pp.screen(); t++) step(100);
  const sent = pp.screen(), real = lisa.screen();
  assert.ok(sent, 'a screen arrived');
  assert.equal(sent.chunks, 64);
  assert.ok(Buffer.from(sent.bits).equals(Buffer.from(real.bits)), 'the screen the driver sent matches the frame buffer');

  // The driver's counters: no bus errors, it gave way to the OS, and no command held the port long
  const stats = pp.logs().find((l) => l.startsWith('screen 1:'));
  const m = /slowest command (\d+) us; port busy (\d+); errors (\d+)/.exec(stats || '');
  assert.ok(m, `stats line: ${stats}`);
  assert.equal(+m[3], 0, 'no bus errors');
  assert.ok(+m[2] > 0, 'the driver waited for the OS ProFile driver');
  assert.ok(+m[1] < 5000, `slowest ProFile command ${m[1]} us`);
  const st = pp.stats();
  assert.equal(st.framesBad + st.chunksBad + st.framesDup, 0);
});

// ---- the browser's Remote panel: host events become device messages; driver screens come back ----

test('remote: the Remote panel turns host mouse and keys into device messages and shows driver screens', { skip }, async () => {
  const { RemoteController } = await import('../site/remote.js');
  const lisa = await Lisa.create();
  const remote = new RemoteController(lisa.pp);
  assert.match(remote.status(), /^Waiting for the ProfilePlus driver/);

  remote.enter(100, 50);
  remote.move(100, 50);                       // no change: nothing sent
  remote.move(200.4, 80.6);                   // rounded
  remote.setButton(true);
  remote.setButton(true);                     // already down
  assert.equal(remote.key('KeyA', true), true);
  remote.key('KeyA', true);                   // browser auto-repeat: the Lisa repeats keys itself
  remote.key('ShiftLeft', true);
  assert.equal(remote.key('F13', true), false, 'not a Lisa key');
  let f = lisa.pp.block(PP.BLK_MAILBOX, 0);
  assert.ok(f[3] & 1, 'ACTIVE while the pointer is over the panel');
  assert.deepEqual(messages(f), [
    { type: PP.ENTER, payload: [0, 100, 0, 50] },
    { type: PP.POINTER_ABS, payload: [0, 200, 0, 81] },
    { type: PP.BUTTON, payload: [1] },
    { type: PP.KEY, payload: [KEY.A, 1] },
    { type: PP.KEY, payload: [KEY.SHIFT, 1] },
  ]);

  remote.leave();                             // everything held is released, then LEAVE
  f = lisa.pp.block(PP.BLK_MAILBOX, 1);
  assert.equal(f[3] & 1, 0, 'not ACTIVE after leaving');
  assert.deepEqual(messages(f), [
    { type: PP.KEY, payload: [KEY.A, 0] },
    { type: PP.KEY, payload: [KEY.SHIFT, 0] },
    { type: PP.BUTTON, payload: [0] },
    { type: PP.LEAVE, payload: [] },
  ]);

  remote.setStreaming(true);
  remote.requestScreen();
  f = lisa.pp.block(PP.BLK_MAILBOX, 2);
  assert.ok(f[3] & 2, 'SCREEN flag while streaming');
  assert.deepEqual(messages(f), [
    { type: PP.SCREEN_REQ, payload: [PP.SCREEN_CHANGES, 10] },
    { type: PP.SCREEN_REQ, payload: [PP.SCREEN_ONCE, 0] },
  ]);

  // A driver says hello and sends a screen: the panel shows it once.
  assert.equal(remote.poll(), null);
  lisa.pp.block(PP.BLK_MAILBOX, 1, lisaFrame(1, [[0x41, [0, 1, 0, 0x03, 0x02, 0xd0, 0x01, 0x6c, 0, 90, 0, 3]],
    [0x43, [0, 1, 1]]]));
  const fb = new Uint8Array(32760);
  for (let i = 0; i < fb.length; i++) fb[i] = i & 1 ? 0xaa : 0x0f;
  for (let c = 0; c < 64; c++) {
    const chunk = new Uint8Array(532), valid = Math.min(512, fb.length - c * 512);
    chunk.set([0x53, 0x43, 0, 1, c >> 8, c & 255, valid >> 8, valid & 255, 0, 90, 0x01, 0x6c]);
    chunk.set(fb.subarray(c * 512, c * 512 + valid), 20);
    lisa.pp.block(PP.BLK_SCREEN, c, chunk);
  }
  lisa.pp.block(PP.BLK_MAILBOX, 2, lisaFrame(2, [[0x44, [0, 1, 0, 64]]]));
  const s = remote.poll();
  assert.ok(s, 'a new screen');
  assert.ok(Buffer.from(s.bits).equals(Buffer.from(fb)));
  assert.equal(s.toRGBA().length, 720 * 364 * 4);
  assert.equal(remote.poll(), null, 'and only once');
  assert.match(remote.status(), /^Driver 1 connected; \d+ polls, 1 screens received$/);
});

// ---- Synergy: a scripted server, through serve.mjs's WebSocket relay, to the client in the core ----

const freePort = () => new Promise((res) => { const s = netServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });

async function startServe(args) {
  const port = await freePort();
  const child = spawn(process.execPath, [fileURLToPath(new URL('../serve.mjs', import.meta.url)), '--port', String(port), '--no-rom-fetch', ...args],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((res, rej) => {
    child.stdout.on('data', (d) => { if (String(d).includes('LisaEm web UI')) res(); });
    child.on('exit', (c) => rej(new Error(`serve.mjs exited (${c})`)));
  });
  return { port, stop: () => new Promise((r) => { child.on('exit', r); child.kill(); }) };
}

/** Send a raw WebSocket upgrade and return the HTTP status code. */
function upgradeStatus(port, headers = {}) {
  return new Promise((res) => {
    const sock = netConnect(port, '127.0.0.1', () => {
      sock.write(['GET /synergy HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13',
        ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), '', ''].join('\r\n'));
    });
    sock.once('data', (d) => { res(+String(d).split(' ')[1]); sock.destroy(); });
  });
}

// A Synergy server that runs a script: each step sends messages, then waits for the client's reply.
function fakeSynergy(steps) {
  const got = [];
  let resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  const msg = (code, ...fields) => {     // fields: [bytes, value]
    const body = [...Buffer.from(code, 'latin1')];
    for (const [n, v] of fields) for (let i = n - 1; i >= 0; i--) body.push((v >>> (8 * i)) & 255);
    const out = Buffer.alloc(4 + body.length);
    out.writeUInt32BE(body.length);
    Buffer.from(body).copy(out, 4);
    return out;
  };
  const srv = netServer((sock) => {
    let buf = Buffer.alloc(0), step = 0;
    const next = () => { if (step < steps.length) sock.write(Buffer.concat(steps[step].send(msg))); };
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        const body = buf.subarray(4, 4 + buf.readUInt32BE(0));
        buf = buf.subarray(4 + body.length);
        got.push(Buffer.from(body));
        if (step < steps.length && steps[step].until(body)) { step++; next(); if (step === steps.length) resolveDone(); }
      }
    });
    next();
  });
  return new Promise((res) => srv.listen(0, '127.0.0.1', () => res({ port: srv.address().port, got, done, close: () => srv.close() })));
}

test('synergy: a server reaches the Lisa through the relay and the Synergy client in the core', { skip }, async () => {
  const S = (s) => Buffer.from(s, 'latin1');
  const server = await fakeSynergy([
    { send: (m) => [Buffer.concat([Buffer.from([0, 0, 0, 11]), S('Synergy'), Buffer.from([0, 1, 0, 6])])],
      until: (b) => b.subarray(0, 7).toString('latin1') === 'Synergy' },
    { send: (m) => [m('QINF')], until: (b) => b.subarray(0, 4).toString() === 'DINF' },
    { send: (m) => [m('CIAK'), m('CROP'), m('DSOP', [4, 0]), m('CINN', [2, 100], [2, 50], [4, 1], [2, 0]),
        m('DMMV', [2, 360], [2, 180]),
        m('DKDN', [2, 0xefe1], [2, 0], [2, 50]), m('DKDN', [2, 0x48], [2, 1], [2, 10]),
        m('DKUP', [2, 0x48], [2, 1], [2, 10]), m('DKUP', [2, 0xefe1], [2, 0], [2, 50]),
        m('DKDN', [2, 0x21], [2, 0], [2, 11]), m('DKUP', [2, 0x21], [2, 0], [2, 11]),
        m('DMDN', [1, 1]), m('DMUP', [1, 1]), m('CALV')],
      until: (b) => b.subarray(0, 4).toString() === 'CALV' },
    { send: (m) => [m('COUT'), m('CALV')], until: (b) => b.subarray(0, 4).toString() === 'CALV' },
  ]);
  const serve = await startServe(['--synergy', `127.0.0.1:${server.port}`]);
  const off = await startServe([]);
  try {
    assert.equal(await upgradeStatus(serve.port, { Origin: 'http://evil.example' }), 403, 'foreign pages cannot use the relay');
    assert.equal(await upgradeStatus(off.port), 404, 'no relay without --synergy');

    const lisa = await Lisa.create();
    const conn = lisa.pp.connectSynergy(`ws://127.0.0.1:${serve.port}/synergy`, { name: 'lisa-test' });
    await Promise.race([server.done, new Promise((_, rej) => setTimeout(() => rej(new Error('server script stalled')), 10000))]);
    assert.equal(conn.state, 'connected');
    assert.equal(conn.proto, 'Synergy');

    // what the server saw: our hello, DINF for a 720x364 screen, and the keepalive replies
    const hello = server.got[0];
    assert.equal(hello.subarray(0, 7).toString('latin1'), 'Synergy');
    assert.equal(hello.readUInt32BE(11), 9);
    assert.equal(hello.subarray(15).toString(), 'lisa-test');
    const dinf = server.got[1];
    assert.deepEqual([dinf.readUInt16BE(8), dinf.readUInt16BE(10)], [720, 364]);
    assert.equal(conn.stats().keepalives, 2);

    // what reaches the Lisa: everything the device queued, in order
    const all = [];
    for (let ack = 0; ;) {                    // a new session, then frame after frame until nothing is new
      const f = lisa.pp.block(PP.BLK_MAILBOX, ack);
      if (ack && u16(f, 4) === ack) break;
      all.push(...messages(f));
      ack = u16(f, 4);
    }
    assert.deepEqual(all, [
      { type: PP.ENTER, payload: [0, 100, 0, 50] },
      { type: PP.POINTER_ABS, payload: [1, 104, 0, 180] },
      { type: PP.KEY, payload: [KEY.SHIFT, 1] }, { type: PP.KEY, payload: [KEY.H, 1] },
      { type: PP.KEY, payload: [KEY.H, 0] }, { type: PP.KEY, payload: [KEY.SHIFT, 0] },
      // '!' with no Shift held on the host side: the client adds Shift for the Lisa
      { type: PP.KEY, payload: [KEY.SHIFT, 1] }, { type: PP.KEY, payload: [KEY[1], 1] },
      { type: PP.KEY, payload: [KEY[1], 0] }, { type: PP.KEY, payload: [KEY.SHIFT, 0] },
      { type: PP.BUTTON, payload: [1] }, { type: PP.BUTTON, payload: [0] },
      { type: PP.LEAVE, payload: [] },
    ]);
    conn.close();
    await conn.done;
    assert.equal(conn.state, 'closed');
  } finally {
    server.close();
    await serve.stop();
    await off.stop();
  }
});

// A Synergy server the test drives: it greets, asks for the screen's info, keeps the connection
// alive, and sends what the test tells it to.
function controlledSynergy() {
  const body = (code, ...fields) => {      // fields: [bytes, value]
    const b = [...Buffer.from(code, 'latin1')];
    for (const [n, v] of fields) for (let i = n - 1; i >= 0; i--) b.push((v >>> (8 * i)) & 255);
    const out = Buffer.alloc(4 + b.length);
    out.writeUInt32BE(b.length);
    Buffer.from(b).copy(out, 4);
    return out;
  };
  const got = [];
  let sock = null, timer = null;
  const srv = netServer((s) => {
    sock = s;
    let buf = Buffer.alloc(0);
    s.write(Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from('Synergy', 'latin1'), Buffer.from([0, 1, 0, 6])]));
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        const m = Buffer.from(buf.subarray(4, 4 + buf.readUInt32BE(0)));
        buf = buf.subarray(4 + m.length);
        got.push(m);
        if (m.subarray(0, 7).toString('latin1') === 'Synergy') s.write(body('QINF'));
      }
    });
    s.on('error', () => {});
    timer = setInterval(() => s.write(body('CALV')), 2000);
  });
  return new Promise((res) => srv.listen(0, '127.0.0.1', () => res({
    port: srv.address().port, got, body,
    ready: () => got.some((m) => m.subarray(0, 4).toString('latin1') === 'DINF'),
    send: (...msgs) => sock.write(Buffer.concat(msgs)),
    close: () => { clearInterval(timer); sock?.destroy(); srv.close(); },
  })));
}

test('serial: the driver on Serial B talks to the host bridge, which runs Synergy and the web UI', { skip: skipSerial }, async (t) => {
  const lisa = await Lisa.create();
  lisa.serialAttach('b');
  assert.ok(lisa.mountProfile(readFileSync(profilePath), 'los31.image'));
  assert.ok(lisa.bootProfile());
  lisa.run(70000);
  await lisa.waitForStable({ timeout: 60000 });

  // Open the tool, as in the "driver:" test: it installs the driver at #9 (the parallel port)
  assert.ok(lisa.insertFloppy(readFileSync(ppDiskPath), 'profileplus.dc42'));
  lisa.run(15000);
  lisa.doubleClick(62, 338); lisa.run(15000);
  lisa.doubleClick(68, 58); lisa.run(15000);

  // Relay the serial line to the bridge, once there is one. The driver busy-waits for each reply
  // in emulated time, so once a whole request has gone out, the emulator waits (in real time) for
  // the bridge's answer.
  let bridge = null, ends = 0, requests = 0, chunk = 0, droppedEnds = 0;
  const fromBridge = [];
  const trace = process.env.PP_TRACE ? (dir, b) => console.error(chunk, lisa.time.toFixed(1), dir, Buffer.from(b).toString('hex')) : () => {};
  const relay = async () => {
    const out = lisa.serialRead('b');
    chunk++;
    if (out.length) trace(bridge ? 'L>' : 'L> (dropped)', out);
    if (!bridge) for (const b of out) if (b === 0xC0) droppedEnds++;    // requests nobody answers
    if (out.length && bridge) {
      bridge.stdin.write(Buffer.from(out));
      for (const b of out) if (b === 0xC0) ends++;
      if (ends >= 2 && out[out.length - 1] === 0xC0) {
        ends = 0;
        requests++;
        for (let t0 = Date.now(); !fromBridge.length && Date.now() - t0 < 1000;) await new Promise((r) => setTimeout(r, 1));
        await new Promise((r) => setTimeout(r, 2));
      }
    }
    if (fromBridge.length) { const b = Buffer.concat(fromBridge.splice(0)); trace('B>', b); lisa.serialWrite('b', b); }
  };
  const step = async (ms) => { for (let t = 0; t < ms; t += 5) { lisa.run(5); await relay(); } };
  const status = async () => (await fetch(web + '/status')).json();
  // The host's mouse, moved while the line is relayed: lisa.mouseTo() would run the Lisa by itself
  // and leave the driver's requests unanswered meanwhile
  const mouseTo = async (x, y) => {
    lisa.mouseMove(x, y);
    for (let t = 0; t < 120; t++) {
      const p = lisa.pointer();
      if (Math.abs(p.x - x) <= 3 && Math.abs(p.y - y) <= 3) return;
      await step(50);
    }
    assert.fail(`the pointer did not reach ${x},${y}`);
  };
  const menu = async (y) => {     // the tool's File/Print menu
    await mouseTo(100, 7); lisa.mouseDown(100, 7); await step(400);
    await mouseTo(110, y); await step(400);
    lisa.mouseUp(110, y); await step(1000);
  };

  // File/Print > Use Serial B, with nothing on the line yet: the driver must time out and the
  // Lisa carry on (the tool's status line keeps changing as the driver's poll count grows)
  await menu(67);
  const line = () => lisa.screen().bits.slice(90 * 100, 90 * 170);     // the tool's status line (y = 148)
  const before = Buffer.from(line());
  await step(5000);
  assert.ok(!Buffer.from(line()).equals(before), 'the Lisa runs on while the driver gets no answer');

  // The host side: a Synergy server and the bridge, whose serial line is LisaEm's Serial B
  const server = await controlledSynergy();
  bridge = spawn(bridgePath, ['--stdio', '--http', '127.0.0.1:0', '--synergy', `127.0.0.1:${server.port}`,
    '--name', 'lisa-serial'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  bridge.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((r) => bridge.on('exit', (code) => r(code)));
  for (let t = 0; t < 100 && !/web UI on http:\/\/127\.0\.0\.1:(\d+)\//.test(stderr); t++) await new Promise((r) => setTimeout(r, 50));
  const web = `http://127.0.0.1:${/web UI on http:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr)[1]}`;
  bridge.stdout.on('data', (d) => fromBridge.push(d));

  try {
    // The driver, still probing, finds the bridge
    let st = await status();
    for (let t = 0; t < 60 && !st.lisa.hellos; t++) { await step(500); st = await status(); }
    assert.equal(st.lisa.hellos, 1, 'the driver said HELLO over Serial B');
    assert.deepEqual([st.lisa.driver, st.lisa.os, st.lisa.width, st.lisa.height], [1, 0x310, 720, 364]);
    assert.match(await (await fetch(web + '/log')).text(), /ProfilePlus driver 1 on LOS 3\.1 on Serial B/);

    // Set the tool aside so that nothing on the screen changes by itself
    await menu(37);
    await step(3000);

    // The Synergy server's pointer enters the Lisa and moves; the driver puts the Lisa's there
    assert.ok(server.ready(), 'the bridge answered the server\'s screen query');
    server.send(server.body('CINN', [2, 100], [2, 50], [4, 1], [2, 0]), server.body('DMMV', [2, 360], [2, 180]));
    for (let t = 0; t < 40 && (lisa.pointer().x !== 360 || lisa.pointer().y !== 180); t++) await step(250);
    if (lisa.pointer().x !== 360) { const d = await status(); t.diagnostic(JSON.stringify({ synergy: d.synergy, device: d.device, lisa: d.lisa, got: server.got.map((m) => m.subarray(0, 4).toString('latin1')) })); }
    assert.deepEqual(lisa.pointer(), { x: 360, y: 180 }, 'the pointer is where the Synergy server put it');
    server.send(server.body('COUT'));
    await step(1000);

    // A full screen over Serial B, through the bridge's web UI, matches the frame buffer
    assert.equal((await fetch(web + '/screen?mode=1', { method: 'POST' })).status, 204);
    st = await status();
    for (let t = 0; t < 120 && !st.lisa.screens; t++) { await step(500); st = await status(); }
    assert.equal(st.lisa.screens, 1, 'a screen arrived');
    const pbm = Buffer.from(await (await fetch(web + '/screen.pbm')).arrayBuffer());
    const head = 'P4\n720 364\n';
    assert.equal(pbm.subarray(0, head.length).toString('latin1'), head);
    assert.ok(pbm.subarray(head.length).equals(Buffer.from(lisa.screen().bits)), 'the screen sent over Serial B matches the frame buffer');

    // The driver's own count: the only errors are the timeouts of the probes nobody answered before
    // the bridge came, no reply was damaged, and none came late
    await step(1000);
    const stats = (await (await fetch(web + '/log')).text()).split('\n').find((l) => l.startsWith('screen 1:'));
    const m = /errors (\d+); timeouts (\d+); bad replies (\d+); late replies (\d+)/.exec(stats || '');
    assert.ok(m, `stats line: ${stats}`);
    const [errors, timeouts, bad, late] = m.slice(1).map(Number), dropped = Math.floor(droppedEnds / 2);
    assert.ok(dropped >= 3, `probes went unanswered before the bridge came (${dropped})`);
    assert.equal(errors, timeouts, `every error was a timeout (${stats})`);
    assert.equal(bad, 0, `no damaged replies (${stats})`);
    assert.equal(timeouts, dropped, `a timeout for each unanswered probe and no other (${stats})`);
    assert.equal(late, 0, `no late replies (${stats})`);
    st = await status();
    assert.equal(st.serial.bad_crc + st.serial.bad_frames + st.serial.overflows, 0, 'the bridge saw only good frames');
    assert.ok(requests > 50, `${requests} requests went over the line`);
    t.diagnostic(`${requests} requests over Serial B; bridge: ${JSON.stringify(st.serial)}; driver: ${stats}`);
  } finally {
    bridge.stdin.end();
    server.close();
  }
  assert.equal(await exited, 0, `the bridge exits cleanly (${stderr.trim().split('\n').pop()})`);
});

test('pages: a ProfilePlus build is published only as a test site, with its own storage', { skip }, async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const script = fileURLToPath(new URL('../build-pages.mjs', import.meta.url));
  const dir = mkdtempSync(tmpdir() + '/pp-pages-');
  try {
    assert.throws(() => execFileSync(process.execPath, [script, dir + '/plain'], { stdio: 'pipe' }),
      /ProfilePlus development build/, 'refused without --profileplus');
    execFileSync(process.execPath, [script, dir + '/pp', '--profileplus'], { stdio: 'pipe' });
    const read = (f) => readFileSync(`${dir}/pp/${f}`, 'utf8');
    assert.match(read('remote.js'), /mountRemotePanel/, 'the Remote panel is there');
    assert.match(read('remote.js'), /from '\.\/js\/lisa\.js'/, 'its import resolves in the flat site');
    for (const f of ['app.js', 'remote.js'])          // at the site's top: nothing from above it
      assert.doesNotMatch(read(f), /from '\.\.\//, `${f} imports nothing from above the site`);
    assert.match(read('js/lisa.js'), /'\.\.\/dist\/lisa-core\.js'/, 'js/lisa.js loads the core from the site');
    assert.match(read('store.js'), /const DB = 'lisaem-profileplus'/);
    assert.match(read('app.js'), /'lisaem-profileplus\.' \+ k/);
    assert.doesNotMatch(read('app.js'), /'lisaem\.' \+ k/, 'no setting is shared with the plain site');
    assert.match(read('index.html'), /<title>LisaEm Web: ProfilePlus test<\/title>/);
    assert.match(read('index.html'), /<button id="btnSynergy" disabled>/, 'no relay on a static host');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
