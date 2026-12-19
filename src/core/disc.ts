import type { Disc, DiscTrack } from './types';

const RAW_SECTOR = 2352;
const COOKED_SECTOR = 2048;
const FRAMES_PER_SECOND = 75;
const FRAMES_PER_MINUTE = 60 * FRAMES_PER_SECOND;
/** LBA 0 is MSF 00:02:00, i.e. 150 frames into the lead-in. */
const LBA_OFFSET = 150;
const SYNC_LEN = 12;

/** Sector layouts. RAW is stored as-is; the others are 2048-byte user data synthesised into raw sectors. */
const K_RAW = 0;
const K_MODE1 = 1;
const K_MODE2 = 2;
type SectorKind = typeof K_RAW | typeof K_MODE1 | typeof K_MODE2;

/** A run of consecutive disc sectors backed by one file (or zero-filled when data is null). */
interface Segment {
  discLbaStart: number;
  sectorCount: number;
  data: Uint8Array | null;
  /** Byte offset in `data` of the first sector of the run. */
  fileOffset: number;
  kind: SectorKind;
}

/** A TRACK entry from a cue sheet (or the synthetic track of a cue-less image). */
interface CueTrack {
  number: number;
  isAudio: boolean;
  kind: SectorKind;
  /** Index into the FILE list / resolved file data. */
  fileIndex: number;
  /** File-relative sector of INDEX 00, or null when absent. */
  index00: number | null;
  /** File-relative sector of INDEX 01, or null when absent. */
  index01: number | null;
  /** PREGAP length in sectors (virtual, not present in the file). */
  pregap: number;
}

interface CueSheet {
  fileNames: string[];
  tracks: CueTrack[];
}

function sectorSize(kind: SectorKind): number {
  return kind === K_RAW ? RAW_SECTOR : COOKED_SECTOR;
}

/** Converts a LBA to binary minutes, seconds, frames (MSF includes the 150-frame lead-in). */
export function lbaToMsf(lba: number): [number, number, number] {
  const t = lba + LBA_OFFSET;
  return [Math.floor(t / FRAMES_PER_MINUTE), Math.floor(t / FRAMES_PER_SECOND) % 60, t % FRAMES_PER_SECOND];
}

/** Converts binary minutes, seconds, frames to a LBA (inverse of lbaToMsf). */
export function msfToLba(m: number, s: number, f: number): number {
  return (m * 60 + s) * FRAMES_PER_SECOND + f - LBA_OFFSET;
}

export function toBcd(v: number): number {
  return ((Math.floor(v / 10) & 0xf) << 4) | (v % 10);
}

export function fromBcd(v: number): number {
  return ((v >> 4) & 0xf) * 10 + (v & 0xf);
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1].toLowerCase();
}

function parseMsfFrames(m: string, s: string, f: string): number {
  return (parseInt(m, 10) * 60 + parseInt(s, 10)) * FRAMES_PER_SECOND + parseInt(f, 10);
}

function parseCue(text: string): CueSheet {
  const fileNames: string[] = [];
  const tracks: CueTrack[] = [];
  let current: CueTrack | null = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '') continue;
    const keyword = /^\S+/.exec(line)![0].toUpperCase();

    if (keyword === 'FILE') {
      const rest = line.slice(4).trim();
      let name: string;
      let type: string;
      if (rest.startsWith('"')) {
        const end = rest.indexOf('"', 1);
        if (end < 0) throw new Error(`Malformed cue FILE line: ${line}`);
        name = rest.slice(1, end);
        type = rest.slice(end + 1).trim();
      } else {
        const m = /^(.*)\s+(\S+)$/.exec(rest);
        if (!m) throw new Error(`Malformed cue FILE line: ${line}`);
        name = m[1];
        type = m[2];
      }
      if (type.toUpperCase() !== 'BINARY') {
        throw new Error(`Unsupported cue FILE type "${type}" for "${name}" (only BINARY is supported)`);
      }
      fileNames.push(name);
      current = null;
    } else if (keyword === 'TRACK') {
      if (fileNames.length === 0) throw new Error('Cue TRACK entry appears before any FILE entry');
      const m = /^TRACK\s+(\d+)\s+(\S+)/i.exec(line);
      if (!m) throw new Error(`Malformed cue TRACK line: ${line}`);
      const type = m[2].toUpperCase();
      let isAudio = false;
      let kind: SectorKind;
      switch (type) {
        case 'AUDIO':
          isAudio = true;
          kind = K_RAW;
          break;
        case 'MODE1/2352':
          kind = K_RAW;
          break;
        case 'MODE2/2352':
          kind = K_RAW;
          break;
        case 'MODE1/2048':
          kind = K_MODE1;
          break;
        case 'MODE2/2048':
          kind = K_MODE2;
          break;
        default:
          throw new Error(`Unsupported cue track type "${type}"`);
      }
      current = {
        number: parseInt(m[1], 10),
        isAudio,
        kind,
        fileIndex: fileNames.length - 1,
        index00: null,
        index01: null,
        pregap: 0,
      };
      tracks.push(current);
    } else if (keyword === 'INDEX') {
      if (!current) throw new Error(`Cue INDEX entry outside a TRACK: ${line}`);
      const m = /^INDEX\s+(\d+)\s+(\d+):(\d+):(\d+)/i.exec(line);
      if (!m) throw new Error(`Malformed cue INDEX line: ${line}`);
      const frames = parseMsfFrames(m[2], m[3], m[4]);
      const idx = parseInt(m[1], 10);
      if (idx === 0) current.index00 = frames;
      else if (idx === 1) current.index01 = frames;
    } else if (keyword === 'PREGAP') {
      if (!current) throw new Error(`Cue PREGAP entry outside a TRACK: ${line}`);
      const m = /^PREGAP\s+(\d+):(\d+):(\d+)/i.exec(line);
      if (!m) throw new Error(`Malformed cue PREGAP line: ${line}`);
      current.pregap = parseMsfFrames(m[1], m[2], m[3]);
    }
    // REM, TITLE, PERFORMER, FLAGS, ISRC, CATALOG, POSTGAP, ... are ignored.
  }

  return { fileNames, tracks };
}

/**
 * Lays out the tracks on the disc. `files[i]` is the data for cue FILE entry i.
 * LBA 0 is the INDEX 01 of the first track.
 */
function layout(cueTracks: CueTrack[], files: Uint8Array[]): { tracks: DiscTrack[]; segments: Segment[]; leadOutLba: number } {
  const n = cueTracks.length;
  const segments: Segment[] = [];
  const idx01 = cueTracks.map((t) => t.index01 ?? t.index00 ?? 0);
  const fStarts = cueTracks.map((t, i) => t.index00 ?? idx01[i]);
  const discStarts: number[] = [];

  // Pregap that sits before the first track's INDEX 01 is placed before LBA 0.
  const first = cueTracks[0];
  const firstPregap = first.index00 !== null ? Math.max(0, idx01[0] - first.index00) : first.pregap;
  let cursor = -firstPregap;

  for (let i = 0; i < n; i++) {
    const t = cueTracks[i];
    const data = files[t.fileIndex];
    const ss = sectorSize(t.kind);
    const fileSectors = Math.floor(data.length / ss);

    let dStart: number;
    if (t.index00 !== null) {
      // Pregap is stored in the file: the file run starts at INDEX 00.
      dStart = cursor;
      discStarts.push(cursor + Math.max(0, idx01[i] - t.index00));
    } else {
      // Virtual pregap: disc sectors that are not in any file and read as zero.
      if (t.pregap > 0) {
        segments.push({ discLbaStart: cursor, sectorCount: t.pregap, data: null, fileOffset: 0, kind: K_RAW });
      }
      dStart = cursor + t.pregap;
      discStarts.push(dStart);
    }

    // The file run ends where the next track in the same file begins (or at EOF).
    const sameFileNext = i + 1 < n && cueTracks[i + 1].fileIndex === t.fileIndex;
    const fEnd = Math.min(sameFileNext ? fStarts[i + 1] : fileSectors, fileSectors);
    const count = Math.max(0, fEnd - fStarts[i]);
    if (count > 0) {
      segments.push({ discLbaStart: dStart, sectorCount: count, data, fileOffset: fStarts[i] * ss, kind: t.kind });
    }
    cursor = dStart + count;
  }

  const leadOutLba = cursor;
  const tracks: DiscTrack[] = cueTracks.map((t, i) => {
    const startLba = discStarts[i];
    const nextStart = i + 1 < n ? discStarts[i + 1] : leadOutLba;
    return {
      number: t.number,
      isAudio: t.isAudio,
      startLba,
      length: Math.max(0, nextStart - startLba),
    };
  });

  return { tracks, segments, leadOutLba };
}

/** Writes a synthesised raw sector for 2048-byte user data at `data[off]`. */
function synthesiseSector(out: Uint8Array, lba: number, data: Uint8Array, off: number, kind: SectorKind): void {
  out.fill(0, 0, RAW_SECTOR);
  out[0] = 0x00;
  for (let i = 1; i <= 10; i++) out[i] = 0xff;
  out[11] = 0x00;
  // MSF header is LBA + 150, BCD encoded.
  const t = lba + LBA_OFFSET;
  out[12] = toBcd(Math.floor(t / FRAMES_PER_MINUTE));
  out[13] = toBcd(Math.floor(t / FRAMES_PER_SECOND) % 60);
  out[14] = toBcd(t % FRAMES_PER_SECOND);
  if (kind === K_MODE1) {
    out[15] = 1;
    for (let i = 0; i < COOKED_SECTOR; i++) out[16 + i] = data[off + i];
  } else {
    out[15] = 2;
    // Mode 2 Form 1 subheader, repeated twice.
    out[16] = 0x00; out[17] = 0x00; out[18] = 0x08; out[19] = 0x00;
    out[20] = 0x00; out[21] = 0x00; out[22] = 0x08; out[23] = 0x00;
    for (let i = 0; i < COOKED_SECTOR; i++) out[24 + i] = data[off + i];
  }
}

function buildDisc(tracks: DiscTrack[], segments: Segment[], leadOutLba: number): Disc {
  const segs = segments;
  const segCount = segs.length;

  /** Index of the last segment whose start is <= lba, or -1. */
  function findSegment(lba: number): number {
    let lo = 0;
    let hi = segCount - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (segs[mid].discLbaStart <= lba) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found;
  }

  return {
    tracks,
    leadOutLba,
    readSector(lba: number, out: Uint8Array): boolean {
      if (lba >= 0 && lba < leadOutLba) {
        const idx = findSegment(lba);
        if (idx >= 0) {
          const seg = segs[idx];
          const rel = lba - seg.discLbaStart;
          if (seg.data !== null && rel < seg.sectorCount) {
            const off = seg.fileOffset + rel * sectorSize(seg.kind);
            if (seg.kind === K_RAW) {
              const src = seg.data;
              for (let i = 0; i < RAW_SECTOR; i++) out[i] = src[off + i];
            } else {
              synthesiseSector(out, lba, seg.data, off, seg.kind);
            }
            return true;
          }
        }
      }
      out.fill(0, 0, RAW_SECTOR);
      return false;
    },
  };
}

function loadCueDisc(cue: { name: string; data: Uint8Array }, others: { name: string; data: Uint8Array }[]): Disc {
  const sheet = parseCue(new TextDecoder('utf-8').decode(cue.data));
  if (sheet.tracks.length === 0) throw new Error(`Cue sheet "${cue.name}" has no tracks`);

  const byName = new Map<string, Uint8Array>();
  for (const f of others) byName.set(baseName(f.name), f.data);

  const distinctRefs = new Set(sheet.fileNames.map(baseName));
  const resolved: Uint8Array[] = sheet.fileNames.map((name) => {
    let data = byName.get(baseName(name));
    if (!data && distinctRefs.size === 1 && others.length === 1) {
      // Single referenced file that does not match by name: accept the only other file supplied.
      data = others[0].data;
    }
    if (!data) throw new Error(`Cue sheet references missing file "${name}"`);
    return data;
  });

  const { tracks, segments, leadOutLba } = layout(sheet.tracks, resolved);
  return buildDisc(tracks, segments, leadOutLba);
}

function loadImageDisc(files: { name: string; data: Uint8Array }[]): Disc {
  if (files.length !== 1) {
    throw new Error('Without a .cue sheet, exactly one disc image file must be supplied');
  }
  const { name, data } = files[0];
  const isIso = /\.iso$/i.test(name);

  let kind: SectorKind;
  if (!isIso && data.length % RAW_SECTOR === 0) kind = K_RAW;
  else if (data.length % COOKED_SECTOR === 0) kind = K_MODE2;
  else if (data.length % RAW_SECTOR === 0) kind = K_RAW;
  else {
    throw new Error(`Unrecognised disc image "${name}": size ${data.length} is not a multiple of 2352 or 2048`);
  }

  const track: CueTrack = {
    number: 1,
    isAudio: false,
    kind,
    fileIndex: 0,
    index00: null,
    index01: 0,
    pregap: 0,
  };
  const { tracks, segments, leadOutLba } = layout([track], [data]);
  return buildDisc(tracks, segments, leadOutLba);
}

/**
 * Builds a Disc from the supplied files. If a .cue sheet is present it defines
 * the layout; otherwise a single .bin/.img (2352-byte sectors) or .iso/2048-byte
 * image is treated as one data track.
 */
const SUBQ_FILE = /\.(sbi|lsd)$/i;

/**
 * Reads the list of sectors with a deliberately corrupted subchannel Q from an .sbi file
 * ("SBI\0", then MSF in BCD, a type byte and 10/3/3 bytes for type 1/2/3) or an .lsd file
 * (records of MSF in BCD followed by 12 bytes of Q data).
 */
export function parseSubQFile(name: string, data: Uint8Array): Set<number> {
  const bad = new Set<number>();
  const add = (o: number) => bad.add(msfToLba(fromBcd(data[o]), fromBcd(data[o + 1]), fromBcd(data[o + 2])));
  if (/\.lsd$/i.test(name)) {
    if (data.length % 15 !== 0) throw new Error(`Malformed subchannel file "${name}"`);
    for (let o = 0; o < data.length; o += 15) add(o);
    return bad;
  }
  if (data.length < 4 || data[0] !== 0x53 || data[1] !== 0x42 || data[2] !== 0x49 || data[3] !== 0) {
    throw new Error(`"${name}" is not an SBI file`);
  }
  for (let o = 4; o + 4 <= data.length; ) {
    const size = data[o + 3] === 1 ? 10 : data[o + 3] === 2 || data[o + 3] === 3 ? 3 : -1;
    if (size < 0 || o + 4 + size > data.length) throw new Error(`Malformed subchannel file "${name}"`);
    add(o);
    o += 4 + size;
  }
  return bad;
}

/** Mounts a disc from a cue sheet with its images, or a single image; an .sbi/.lsd file may accompany it. */
export function loadDisc(all: { name: string; data: Uint8Array }[]): Disc {
  const subQ = all.find((f) => SUBQ_FILE.test(f.name));
  const disc = loadImage(all.filter((f) => !SUBQ_FILE.test(f.name)));
  if (subQ) disc.badSubQ = parseSubQFile(subQ.name, subQ.data);
  return disc;
}

function loadImage(files: { name: string; data: Uint8Array }[]): Disc {
  const cue = files.find((f) => /\.cue$/i.test(f.name));
  if (cue) {
    return loadCueDisc(cue, files.filter((f) => f !== cue));
  }
  return loadImageDisc(files);
}
