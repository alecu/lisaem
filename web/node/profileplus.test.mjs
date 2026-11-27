// Tests for the ProfilePlus mock ESProFile (development builds: `make PROFILEPLUS=<ProfilePlus/core>`).
// Skipped on a plain build. The boot test also needs a Lisa Office System 3.1 ProFile image:
//
//   LISA_TEST_PROFILE="/path/Lisa Office System 3.1.image" node --test node/profileplus.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Lisa, PP } from '../js/lisa.js';

const probe = await Lisa.create();
const skip = probe.pp ? false : 'plain build (make PROFILEPLUS=... to include the mock)';
const profilePath = process.env.LISA_TEST_PROFILE;
const skipBoot = skip || (profilePath ? false : 'set LISA_TEST_PROFILE to an LOS 3.1 ProFile image');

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
