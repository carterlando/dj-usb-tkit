import test from "node:test";
import assert from "node:assert/strict";

import {
  createTrackDetailController,
  openTrackDetail,
} from "../components/track-detail/actions.mjs";
import { base64ToBytes } from "../components/track-detail/waveform_detail.mjs";
import { makeTestCtx } from "./test_helpers.mjs";

function pwv5Base64(entryCount) {
  const bytes = new Uint8Array(entryCount * 2);
  for (let i = 0; i < entryCount; i += 1) {
    const h = 8 + (i % 20);
    const v = (2 << 13) | (3 << 10) | (5 << 7) | (h << 2);
    bytes[i * 2] = (v >> 8) & 0xff;
    bytes[i * 2 + 1] = v & 0xff;
  }
  return btoa(String.fromCharCode(...bytes));
}

// The real app elements (index.html), with the globals the controller's
// drawing helpers read.
function makeEl() {
  const ctx = makeTestCtx();
  global.window = ctx.dom.window;
  global.document = ctx.document;
  return ctx.el;
}

test("base64ToBytes round-trips a PWV5 payload", () => {
  const bytes = base64ToBytes(pwv5Base64(50));
  assert.equal(bytes.length, 100);
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(base64ToBytes(null).length, 0);
  assert.equal(base64ToBytes("!!not base64!!").length, 0);
});

test("addCue adds a coloured, auto-named cue at the playhead and stops at 8", () => {
  const el = makeEl();
  const c = createTrackDetailController(el);
  c.open({
    track: { title: "T", artist: "A", durationMs: 100000, bpm: 120, detailWaveform: pwv5Base64(200) },
    firstBeatMs: 100,
    cues: [],
    durationMs: 100000,
    bpm: 120,
    maxHotCues: 8,
  });

  for (let i = 0; i < 8; i += 1) assert.ok(c.addCue(), `cue ${i} added`);
  assert.equal(c.addCue(), null, "9th cue refused");
  assert.equal(el.trackDetailAddCue.disabled, true);

  // Default name + colour are assigned once, in add order, and cycle through
  // all 8 palette colours (the hot-cue limit is the palette size).
  const added = c.getWorking().cues;
  assert.deepEqual(added.map((x) => x.name), Array.from({ length: 8 }, (_, i) => `Cue ${i + 1}`));
  assert.deepEqual(added.map((x) => x.colorId), [1, 2, 3, 4, 5, 6, 7, 8]);

  const payload = c.toSavePayload();
  assert.equal(payload.cues.length, 8);
  assert.equal(payload.firstBeatMs, 100);
});

test("openTrackDetail bails when the track has no analysis waveform", async () => {
  makeEl();
  const emitted = [];
  let opened = false;
  await openTrackDetail(
    {
      command: async () => ({ track: { id: "local-x" }, cues: [], detailWaveform: null }),
      resolveLocalTrackIdAsync: async () => "local-x",
      trackDetailDialog: { open: async () => { opened = true; return null; } },
      emitStatus: (m) => emitted.push(m),
    },
    { id: "row-x" }
  );
  assert.equal(opened, false);
  assert.match(emitted.join(" "), /Analyze this track first/);
});


test("USB cue-only save preserves imported key and grid and refuses to advance on failure", async () => {
  const el = makeEl();
  const dialog = createTrackDetailController(el);
  const requests = [];
  const statuses = [];
  let attempt = 0;
  let advanced = 0;
  const track = { origin: "usb", id: "usb-1", title: "Test", durationMs: 120000,
    bpm: 128, key: "9A", usbMediaPath: "/Contents/test.mp3",
    usbAnalysisPathRaw: "/PIONEER/USBANLZ/P001/0000A1B2/ANLZ0000.DAT" };
  const ctx = {
    trackDetailDialog: dialog,
    state: { usbRootValid: true, usbRoot: "/test-usb" },
    actionBlockedReason: () => null,
    emitStatus: msg => statuses.push(msg),
    showTrackRow: () => {},
    command: async (name, request) => {
      if (name === "get_usb_track_detail") return {
        detailWaveform: pwv5Base64(200), firstBeatMs: 100, maxHotCues: 8,
        keyOptions: [{ label: "Minor", keys: [{ value: "Em", label: "9A" }] }],
        cues: [{ positionMs: 2000, memory: true, name: "Existing" }],
      };
      assert.equal(name, "save_usb_track_analysis_edits");
      requests.push(structuredClone(request));
      attempt++;
      if (attempt === 1) throw new Error("USB disconnected");
      return { anlzUpdated: true, edbUpdated: true, statusText: "Saved",
        cues: attempt === 2 ? [] : request.cues };
    },
  };
  const opening = openTrackDetail(ctx, track, { deckNavigate: () => ({
    open: async () => { advanced++; },
  }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(dialog.isOpen(), true);
  assert.equal(dialog.getWorking().key, "Em");
  assert.ok(dialog.addMemoryCue(16000, { colorId: 5 }));
  const before = dialog.toSavePayload();
  const close = () => dialog.close(null);
  await ctx.deckCueSession.save(1, close);
  assert.equal(dialog.isOpen(), true);
  assert.equal(advanced, 0);
  assert.deepEqual(dialog.toSavePayload(), before);
  await ctx.deckCueSession.save(1, close);
  assert.equal(dialog.isOpen(), true, "missing readback blocks navigation");
  assert.match(statuses.join(" "), /USB cue verification failed/);
  assert.deepEqual(dialog.toSavePayload(), before);
  await ctx.deckCueSession.save(1, close);
  await opening;
  assert.equal(advanced, 1);
  assert.equal(dialog.isOpen(), false);
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.equal(request.key, null);
    assert.equal(request.bpm, null);
    assert.equal(request.firstBeatMs, null);
    assert.deepEqual(request.cues, before.cues);
    assert.equal(request.usbMediaPathRaw, track.usbMediaPath);
  }
});

test("colored memory shortcuts create and recolor without duplicates and undo atomically", () => {
  const c = createTrackDetailController(makeEl());
  c.open({
    track: { title: "T", durationMs: 100000, bpm: 120, detailWaveform: pwv5Base64(200) },
    firstBeatMs: 100, cues: [], durationMs: 100000, bpm: 120, maxHotCues: 8,
  });
  const memory = () => c.toSavePayload().cues.filter(x => x.memory && !x.playbackStart);
  assert.ok(c.addMemoryCue(2011, { colorId: 5 }));
  assert.deepEqual(memory().map(x => [x.positionMs,x.colorId]), [[2100,5]]);
  assert.ok(c.addMemoryCue(2090, { colorId: 2 }));
  assert.deepEqual(memory().map(x => [x.positionMs,x.colorId]), [[2100,2]]);
  c.undo();
  assert.equal(memory()[0].colorId,5);
  c.redo();
  assert.equal(memory()[0].colorId,2);
  assert.ok(c.addMemoryCue(4100,{colorId:7}));
  assert.ok(c.addMemoryCue(6100,{colorId:4}));
  assert.ok(c.addMemoryCue(8100));
  assert.deepEqual(memory().map(x=>x.colorId),[2,7,4,null]);
  assert.equal(c.addMemoryCue(2100),null);
  assert.equal(c.addMemoryCue(9100,{colorId:99}),null);
  c.undo();
  assert.deepEqual(memory().map(x=>x.colorId),[2,7,4]);
  c.close(null);
});
