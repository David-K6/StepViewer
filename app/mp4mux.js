/* MP4 writer for one H.264 video track (what VideoEncoder gives with avc: { format: 'avc' }).
 *
 * ISO/IEC 14496-12 boxes: ftyp, moov (mvhd, trak: tkhd, mdia: mdhd, hdlr, minf: vmhd, dinf, stbl: stsd/avc1/avcC,
 * stts, [ctts], stss, stsc, stsz, stco), mdat. All samples are in one chunk and moov comes before mdat, so a player
 * can start before the whole file is there ("fast start"). Constant frame rate; timescale 90000.
 * Works in the page (self.Mp4Mux) and in Node (module.exports, for tests).
 */
(function (G) {
  'use strict';
  const TIMESCALE = 90000, MOVIE_TS = 1000;
  const enc = (s) => { const a = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) & 0xff; return a; };
  const u8 = (v) => new Uint8Array([v & 0xff]);
  const u16 = (v) => new Uint8Array([(v >>> 8) & 0xff, v & 0xff]);
  const u32 = (v) => { if (!(v >= 0 && v <= 0xffffffff)) throw new Error(`MP4: value out of range ${v}`); return new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]); };
  const i32 = (v) => u32(v < 0 ? v + 0x100000000 : v);
  const zeros = (n) => new Uint8Array(n);
  const flat = (parts) => {
    let n = 0;
    for (const p of parts) n += p.length;
    const out = new Uint8Array(n);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };
  const box = (type, ...parts) => { const body = flat(parts); return flat([u32(body.length + 8), enc(type), body]); };
  const fbox = (type, version, flags, ...parts) => box(type, u8(version), u8(flags >>> 16), u8(flags >>> 8), u8(flags), ...parts);
  const MATRIX = [0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000].map(u32);

  /** -> one value repeated: [[count, value], ...] */
  function runs(values) {
    const out = [];
    for (const v of values) { const last = out[out.length - 1]; if (last && last[1] === v) last[0]++; else out.push([1, v]); }
    return out;
  }

  /**
   * @param o { width, height, fps (90000 must be a multiple of it), description: avcC bytes (decoderConfig.description),
   *            samples: [{ data: Uint8Array, key: boolean, timestamp: µs }] in decode order }
   * @returns Uint8Array[] the file's parts in order (a Blob of them is the file)
   */
  function mux(o) {
    const { width, height, fps, samples } = o;
    if (!(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 && width < 65536 && height < 65536)) throw new Error('MP4: bad size');
    if (!(Number.isInteger(fps) && fps > 0 && TIMESCALE % fps === 0)) throw new Error(`MP4: frame rate ${fps} not supported`);
    if (!samples.length) throw new Error('MP4: no frames');
    if (!samples[0].key) throw new Error('MP4: the first frame must be a key frame');
    const desc = o.description instanceof Uint8Array ? o.description : new Uint8Array(o.description || []);
    if (!desc.length) throw new Error('MP4: no decoder configuration (avcC)');
    const delta = TIMESCALE / fps, n = samples.length;
    let dataBytes = 0;
    for (const s of samples) dataBytes += s.data.length;
    if (dataBytes + 8 > 0xffffffff) throw new Error('MP4: the video is too large (4 GB)');
    // composition offsets only when frames are reordered (B-frames): presentation time - decode time
    const cts = samples.map((s, i) => Math.round((s.timestamp * TIMESCALE) / 1e6) - i * delta);
    const reordered = cts.some((c) => c !== 0);
    const mediaDur = n * delta, movieDur = Math.round((mediaDur * MOVIE_TS) / TIMESCALE);

    const ftyp = box('ftyp', enc('isom'), u32(0x200), enc('isom'), enc('iso2'), enc('avc1'), enc('mp41'));
    const moov = (chunkOffset) => box('moov',
      fbox('mvhd', 0, 0, u32(0), u32(0), u32(MOVIE_TS), u32(movieDur), u32(0x00010000), u16(0x0100), u16(0), u32(0), u32(0), ...MATRIX, zeros(24), u32(2)),
      box('trak',
        fbox('tkhd', 0, 3, u32(0), u32(0), u32(1), u32(0), u32(movieDur), u32(0), u32(0), u16(0), u16(0), u16(0), u16(0), ...MATRIX, u32(width * 65536), u32(height * 65536)),
        box('mdia',
          fbox('mdhd', 0, 0, u32(0), u32(0), u32(TIMESCALE), u32(mediaDur), u16(0x55c4), u16(0)),
          fbox('hdlr', 0, 0, u32(0), enc('vide'), zeros(12), enc('VideoHandler\0')),
          box('minf',
            fbox('vmhd', 0, 1, u16(0), u16(0), u16(0), u16(0)),
            box('dinf', fbox('dref', 0, 0, u32(1), fbox('url ', 0, 1))),
            box('stbl',
              fbox('stsd', 0, 0, u32(1), box('avc1', zeros(6), u16(1), zeros(16), u16(width), u16(height), u32(0x00480000), u32(0x00480000), u32(0), u16(1), zeros(32), u16(0x0018), u16(0xffff),
                box('avcC', desc))),
              fbox('stts', 0, 0, u32(1), u32(n), u32(delta)),
              ...(reordered ? [(() => { const r = runs(cts); return fbox('ctts', 1, 0, u32(r.length), ...r.flatMap(([c, v]) => [u32(c), i32(v)])); })()] : []),
              (() => { const keys = []; samples.forEach((s, i) => { if (s.key) keys.push(i + 1); }); return fbox('stss', 0, 0, u32(keys.length), ...keys.map(u32)); })(),
              fbox('stsc', 0, 0, u32(1), u32(1), u32(n), u32(1)),
              fbox('stsz', 0, 0, u32(0), u32(n), ...samples.map((s) => u32(s.data.length))),
              fbox('stco', 0, 0, u32(1), u32(chunkOffset)))))));
    const moovLen = moov(0).length;
    const offset = ftyp.length + moovLen + 8; // the first byte of the samples
    return [ftyp, moov(offset), flat([u32(dataBytes + 8), enc('mdat')]), ...samples.map((s) => s.data)];
  }

  const API = { mux, TIMESCALE };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else G.Mp4Mux = API;
})(typeof self !== 'undefined' ? self : globalThis);
