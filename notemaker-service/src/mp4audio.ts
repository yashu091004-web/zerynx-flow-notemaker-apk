// Take the sound out of an MP4 / MOV video (phones record AAC audio inside) without ffmpeg:
// read the audio track's sample table and write each AAC frame with a 7-byte ADTS header,
// which gives a plain .aac file Gemini reads as audio/aac.
//
// Why: only the speech is used, so uploading the picture is wasted time. A 21 MB / 3-minute
// test video becomes a ~1.5 MB audio file; for a 1-hour video, hundreds of MB less to upload.
// Anything unusual (no AAC track, fragmented MP4, odd boxes) returns null and the caller simply
// uploads the original file as before.

import fs from "node:fs/promises";

type Box = { type: string; start: number; end: number; body: number }; // body = offset of the content

// Read the top-level boxes of the file without loading the media data ("mdat") into memory.
async function topBoxes(fh: fs.FileHandle, size: number): Promise<Box[]> {
  const out: Box[] = [];
  const head = Buffer.alloc(16);
  let pos = 0;
  while (pos + 8 <= size) {
    await fh.read(head, 0, 16, pos);
    let len = head.readUInt32BE(0);
    const type = head.toString("latin1", 4, 8);
    let hdr = 8;
    if (len === 1) { len = Number(head.readBigUInt64BE(8)); hdr = 16; }
    else if (len === 0) len = size - pos;
    if (len < hdr || pos + len > size) break;
    out.push({ type, start: pos, end: pos + len, body: pos + hdr });
    pos += len;
  }
  return out;
}

// Child boxes inside a buffer region
function children(buf: Buffer, from: number, to: number): Box[] {
  const out: Box[] = [];
  let pos = from;
  while (pos + 8 <= to) {
    let len = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    let hdr = 8;
    if (len === 1) { len = Number(buf.readBigUInt64BE(pos + 8)); hdr = 16; }
    else if (len === 0) len = to - pos;
    if (len < hdr || pos + len > to) break;
    out.push({ type, start: pos, end: pos + len, body: pos + hdr });
    pos += len;
  }
  return out;
}
const child = (buf: Buffer, b: Box | undefined, type: string) => (b ? children(buf, b.body, b.end).find((c) => c.type === type) : undefined);

// AudioSpecificConfig from the esds descriptor: object type, sample-rate index, channels
function audioConfig(buf: Buffer, esds: Box): { objectType: number; freqIndex: number; channels: number } | null {
  let p = esds.body + 4; // version + flags
  const readLen = () => { let n = 0; for (let i = 0; i < 4; i++) { const b = buf[p++]; n = (n << 7) | (b & 0x7f); if (!(b & 0x80)) break; } return n; };
  while (p < esds.end) {
    const tag = buf[p++];
    const len = readLen();
    if (tag === 0x03) { p += 3; const flags = buf[p - 1]; if (flags & 0x80) p += 2; if (flags & 0x40) p += 1 + buf[p]; if (flags & 0x20) p += 2; continue; }
    if (tag === 0x04) { p += 13; continue; } // DecoderConfigDescriptor header; DecoderSpecificInfo follows
    if (tag === 0x05) {
      const a = buf[p], b = buf[p + 1];
      const objectType = a >> 3;
      const freqIndex = ((a & 0x07) << 1) | (b >> 7);
      const channels = (b >> 3) & 0x0f;
      if (freqIndex === 15 || len < 2) return null;
      return { objectType, freqIndex, channels };
    }
    p += len;
  }
  return null;
}

type Sample = { offset: number; size: number };

// Normal MP4: the sample table in moov (stsz sizes, stco/co64 chunk offsets, stsc samples per chunk)
function samplesFromTable(moov: Buffer, stbl: Box): Sample[] | null {
  const stsz = child(moov, stbl, "stsz"), stsc = child(moov, stbl, "stsc");
  const stco = child(moov, stbl, "stco"), co64 = child(moov, stbl, "co64");
  if (!stsz || !stsc || (!stco && !co64)) return null;
  const fixed = moov.readUInt32BE(stsz.body + 4), count = moov.readUInt32BE(stsz.body + 8);
  if (!count) return [];
  const co = (stco ?? co64)!;
  const nChunks = moov.readUInt32BE(co.body + 4);
  const nRuns = moov.readUInt32BE(stsc.body + 4);
  if (!nChunks || !nRuns) return null;
  const runs = Array.from({ length: nRuns }, (_, i) => ({
    first: moov.readUInt32BE(stsc.body + 8 + i * 12), perChunk: moov.readUInt32BE(stsc.body + 12 + i * 12),
  }));
  const out: Sample[] = [];
  let sample = 0;
  for (let c = 0; c < nChunks && sample < count; c++) {
    let r = runs.length - 1;
    while (r > 0 && runs[r].first > c + 1) r--;
    let offset = stco ? moov.readUInt32BE(co.body + 8 + c * 4) : Number(moov.readBigUInt64BE(co.body + 8 + c * 8));
    for (let k = 0; k < runs[r].perChunk && sample < count; k++, sample++) {
      const size = fixed || moov.readUInt32BE(stsz.body + 12 + sample * 4);
      out.push({ offset, size });
      offset += size;
    }
  }
  return out;
}

// Fragmented MP4 (screen recorders, browsers, some apps): moof boxes, each with traf/tfhd/trun
async function samplesFromFragments(fh: fs.FileHandle, top: Box[], trackId: number, defaultSize: number): Promise<Sample[] | null> {
  const out: Sample[] = [];
  for (const moofBox of top.filter((b) => b.type === "moof")) {
    const moof = Buffer.alloc(moofBox.end - moofBox.start);
    await fh.read(moof, 0, moof.length, moofBox.start);
    for (const traf of children(moof, 8, moof.length).filter((b) => b.type === "traf")) {
      const tfhd = child(moof, traf, "tfhd");
      if (!tfhd || moof.readUInt32BE(tfhd.body + 4) !== trackId) continue;
      const tf = moof.readUInt32BE(tfhd.body) & 0xffffff;
      let p = tfhd.body + 8;
      let base = moofBox.start; // default-base-is-moof, and the usual case without a base offset
      if (tf & 0x1) { base = Number(moof.readBigUInt64BE(p)); p += 8; }
      if (tf & 0x2) p += 4;
      if (tf & 0x8) p += 4;
      const trafSize = tf & 0x10 ? moof.readUInt32BE(p) : defaultSize;
      let next = base; // where the next trun's data starts if it has no data offset
      for (const trun of children(moof, traf.body, traf.end).filter((b) => b.type === "trun")) {
        const fl = moof.readUInt32BE(trun.body) & 0xffffff;
        const n = moof.readUInt32BE(trun.body + 4);
        let q = trun.body + 8;
        let offset = next;
        if (fl & 0x1) { offset = base + moof.readInt32BE(q); q += 4; }
        if (fl & 0x4) q += 4;
        for (let i = 0; i < n; i++) {
          if (fl & 0x100) q += 4;
          let size = trafSize;
          if (fl & 0x200) { size = moof.readUInt32BE(q); q += 4; }
          if (fl & 0x400) q += 4;
          if (fl & 0x800) q += 4;
          if (!size) return null;
          out.push({ offset, size });
          offset += size;
        }
        next = offset;
      }
    }
  }
  return out;
}

/**
 * Writes the AAC audio of `input` (MP4/MOV/3GP, normal or fragmented) to `output` as ADTS.
 * Returns the number of bytes written, or null when the file can't be handled this way
 * (then upload the original).
 */
export async function extractAacFromMp4(input: string, output: string): Promise<number | null> {
  const fh = await fs.open(input, "r");
  try {
    const size = (await fh.stat()).size;
    const top = await topBoxes(fh, size);
    const moovBox = top.find((b) => b.type === "moov");
    if (!moovBox || moovBox.end - moovBox.start > 200 * 1024 * 1024) return null;
    const moov = Buffer.alloc(moovBox.end - moovBox.start);
    await fh.read(moov, 0, moov.length, moovBox.start);
    const root: Box = { type: "moov", start: 0, end: moov.length, body: moovBox.body - moovBox.start };

    for (const trak of children(moov, root.body, root.end).filter((b) => b.type === "trak")) {
      const mdia = child(moov, trak, "mdia");
      const hdlr = child(moov, mdia, "hdlr");
      if (!hdlr || moov.toString("latin1", hdlr.body + 8, hdlr.body + 12) !== "soun") continue;
      const stbl = child(moov, child(moov, mdia, "minf"), "stbl");
      const stsd = child(moov, stbl, "stsd");
      if (!stbl || !stsd) return null;
      const entry = children(moov, stsd.body + 8, stsd.end)[0];
      if (!entry || entry.type !== "mp4a") return null;
      // mp4a sample entry: 28 bytes (v0), +16 (QuickTime v1) or +36 (v2) before child boxes
      const version = moov.readUInt16BE(entry.body + 8);
      const skip = 28 + (version === 1 ? 16 : version === 2 ? 36 : 0);
      let esds = children(moov, entry.body + skip, entry.end).find((c) => c.type === "esds");
      if (!esds) { // QuickTime: esds inside a "wave" box
        const wave = children(moov, entry.body + skip, entry.end).find((c) => c.type === "wave");
        esds = wave ? children(moov, wave.body, wave.end).find((c) => c.type === "esds") : undefined;
      }
      const cfg = esds && audioConfig(moov, esds);
      if (!cfg || cfg.objectType < 1 || cfg.objectType > 4 || cfg.channels < 1 || cfg.channels > 7) return null;

      let samples = samplesFromTable(moov, stbl);
      if (samples && !samples.length && top.some((b) => b.type === "moof")) {
        const tkhd = child(moov, trak, "tkhd")!;
        const trackId = moov.readUInt32BE(tkhd.body + (moov[tkhd.body] === 1 ? 20 : 12));
        const mvex = children(moov, root.body, root.end).find((b) => b.type === "mvex");
        const trex = mvex && children(moov, mvex.body, mvex.end).find((b) => b.type === "trex" && moov.readUInt32BE(b.body + 4) === trackId);
        samples = await samplesFromFragments(fh, top, trackId, trex ? moov.readUInt32BE(trex.body + 16) : 0);
      }
      if (!samples?.length || samples.some((x) => x.offset + x.size > size || x.size > 1 << 13)) return null;

      // Write ADTS frames; read neighbouring samples together (fewer disk reads)
      const out = await fs.open(output, "w");
      let written = 0;
      try {
        for (let i = 0; i < samples.length; ) {
          let j = i + 1;
          while (j < samples.length && j - i < 512 && samples[j].offset === samples[j - 1].offset + samples[j - 1].size) j++;
          const from = samples[i].offset, bytes = samples[j - 1].offset + samples[j - 1].size - from;
          const data = Buffer.alloc(bytes);
          await fh.read(data, 0, bytes, from);
          const frames: Buffer[] = [];
          for (let k = i; k < j; k++) {
            const len = samples[k].size + 7;
            const h = Buffer.alloc(7);
            h[0] = 0xff; h[1] = 0xf1; // sync word, MPEG-4, no CRC
            h[2] = ((cfg.objectType - 1) << 6) | (cfg.freqIndex << 2) | (cfg.channels >> 2);
            h[3] = ((cfg.channels & 3) << 6) | (len >> 11);
            h[4] = (len >> 3) & 0xff;
            h[5] = ((len & 7) << 5) | 0x1f;
            h[6] = 0xfc;
            frames.push(h, data.subarray(samples[k].offset - from, samples[k].offset - from + samples[k].size));
          }
          const buf = Buffer.concat(frames);
          await out.write(buf);
          written += buf.length;
          i = j;
        }
      } finally {
        await out.close();
      }
      return written;
    }
    return null; // no sound track
  } catch {
    return null;
  } finally {
    await fh.close();
  }
}
