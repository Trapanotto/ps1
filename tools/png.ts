import { deflateSync, inflateSync } from 'node:zlib';

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c >>> 0;
}
function crc(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Encode RGBA8 pixels as PNG. */
export function encodePng(rgba: Uint8Array, w: number, h: number): Uint8Array {
  const raw = new Uint8Array((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) raw.set(rgba.subarray(y * w * 4, (y + 1) * w * 4), y * (w * 4 + 1) + 1);
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array(0))];
  const res = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    res.set(p, o);
    o += p.length;
  }
  return res;
}

/** Decode a non-interlaced PNG (8/16-bit gray, RGB, RGBA, or 1-8 bit palette) to RGBA8. */
export function decodePng(file: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let pos = 8;
  let width = 0;
  let height = 0;
  let depth = 8;
  let type = 6;
  let palette: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (pos < file.length) {
    const len = dv.getUint32(pos);
    const name = String.fromCharCode(file[pos + 4], file[pos + 5], file[pos + 6], file[pos + 7]);
    const data = file.subarray(pos + 8, pos + 8 + len);
    if (name === 'IHDR') {
      width = dv.getUint32(pos + 8);
      height = dv.getUint32(pos + 12);
      depth = data[8];
      type = data[9];
      if (data[12] !== 0) throw new Error('interlaced PNG not supported');
    } else if (name === 'PLTE') palette = data.slice();
    else if (name === 'IDAT') idat.push(data);
    else if (name === 'IEND') break;
    pos += 12 + len;
  }
  const total = idat.reduce((n, p) => n + p.length, 0);
  const comp = new Uint8Array(total);
  let o = 0;
  for (const p of idat) {
    comp.set(p, o);
    o += p.length;
  }
  const raw = new Uint8Array(inflateSync(comp));
  const channels = type === 0 ? 1 : type === 2 ? 3 : type === 3 ? 1 : type === 4 ? 2 : 4;
  const bitsPerPixel = channels * depth;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  const pix = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? pix[dst + x - bpp] : 0;
      const b = y > 0 ? pix[dst + x - stride] : 0;
      const c = x >= bpp && y > 0 ? pix[dst + x - stride - bpp] : 0;
      let v = raw[src + x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      pix[dst + x] = v;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  const step = depth === 16 ? 2 : 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const d = (y * width + x) * 4;
      if (type === 3) {
        const bit = x * depth;
        const byte = pix[y * stride + (bit >> 3)];
        const idx = (byte >> (8 - depth - (bit & 7))) & ((1 << depth) - 1);
        rgba[d] = palette![idx * 3];
        rgba[d + 1] = palette![idx * 3 + 1];
        rgba[d + 2] = palette![idx * 3 + 2];
        rgba[d + 3] = 255;
      } else {
        const s = y * stride + x * channels * step;
        if (type === 0 || type === 4) {
          rgba[d] = rgba[d + 1] = rgba[d + 2] = pix[s];
          rgba[d + 3] = type === 4 ? pix[s + step] : 255;
        } else {
          rgba[d] = pix[s];
          rgba[d + 1] = pix[s + step];
          rgba[d + 2] = pix[s + 2 * step];
          rgba[d + 3] = type === 6 ? pix[s + 3 * step] : 255;
        }
      }
    }
  }
  return { width, height, rgba };
}
