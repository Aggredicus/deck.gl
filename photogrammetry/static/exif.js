/** Lightweight client-side JPEG pre-check reading only the first 512 KiB per file. */

const MARKER_APP1 = 0xffe1;
const MARKER_SOI = 0xffd8;
const XMP_TAGS = {
  relAlt: /drone-dji:RelativeAltitude\s*=\s*["']([-+]?\d+(?:\.\d+)?)["']|<drone-dji:RelativeAltitude[^>]*>\s*([-+]?\d+(?:\.\d+)?)\s*</i,
  pitch: /drone-dji:GimbalPitchDegree\s*=\s*["']([-+]?\d+(?:\.\d+)?)["']|<drone-dji:GimbalPitchDegree[^>]*>\s*([-+]?\d+(?:\.\d+)?)\s*</i
};

function readRational(view, offset, little) {
  const num = view.getUint32(offset, little);
  const den = view.getUint32(offset + 4, little);
  return den ? num / den : NaN;
}

function parseDms(view, offset, little) {
  const d = readRational(view, offset, little);
  const m = readRational(view, offset + 8, little);
  const s = readRational(view, offset + 16, little);
  return d + m / 60 + s / 3600;
}

function readAscii(view, offset, len) {
  let out = '';
  for (let i = 0; i < len && offset + i < view.byteLength; i++) {
    const code = view.getUint8(offset + i);
    if (!code) break;
    out += String.fromCharCode(code);
  }
  return out;
}

function parseExifGps(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.byteLength < 12 || view.getUint16(0) !== MARKER_SOI) return {valid: false, hasGps: false};
  let pos = 2;
  let hasGps = false;
  let relAlt = null;
  let pitch = null;
  const decoder = new TextDecoder('utf-8', {fatal: false});
  while (pos + 4 < view.byteLength) {
    const marker = view.getUint16(pos);
    pos += 2;
    if ((marker & 0xff00) !== 0xff00) break;
    if (marker === 0xffda || marker === 0xffd9) break;
    const length = view.getUint16(pos);
    const start = pos + 2;
    const end = Math.min(view.byteLength, pos + length);
    if (marker === MARKER_APP1 && end - start > 10) {
      const header = readAscii(view, start, 6);
      if (header === 'Exif') {
        const tiff = start + 6;
        if (tiff + 8 < end) {
          const little = view.getUint16(tiff) === 0x4949;
          const ifdOffset = tiff + view.getUint32(tiff + 4, little);
          if (ifdOffset + 2 < end) {
            const count = view.getUint16(ifdOffset, little);
            for (let i = 0; i < count; i++) {
              const entry = ifdOffset + 2 + i * 12;
              if (entry + 12 > end) break;
              if (view.getUint16(entry, little) === 0x8825) {
                const gpsIfd = tiff + view.getUint32(entry + 8, little);
                if (gpsIfd + 2 < end) {
                  let lat = null,
                    lon = null,
                    latRef = 'N',
                    lonRef = 'E';
                  const gCount = view.getUint16(gpsIfd, little);
                  for (let j = 0; j < gCount; j++) {
                    const ge = gpsIfd + 2 + j * 12;
                    if (ge + 12 > end) break;
                    const tag = view.getUint16(ge, little);
                    const val = view.getUint32(ge + 8, little);
                    if (tag === 1) latRef = readAscii(view, ge + 8, 2);
                    else if (tag === 3) lonRef = readAscii(view, ge + 8, 2);
                    else if (tag === 2 && tiff + val + 24 <= end) lat = parseDms(view, tiff + val, little);
                    else if (tag === 4 && tiff + val + 24 <= end) lon = parseDms(view, tiff + val, little);
                  }
                  if (Number.isFinite(lat) && Number.isFinite(lon)) {
                    if (latRef === 'S') lat = -lat;
                    if (lonRef === 'W') lon = -lon;
                    if (Math.abs(lat) <= 85 && Math.abs(lon) <= 180 && (lat || lon)) hasGps = true;
                  }
                }
              }
            }
          }
        }
      } else if (end - start > 29 && readAscii(view, start, 28).startsWith('http://ns.adobe.com/xap/1.0/')) {
        const text = decoder.decode(bytes.subarray(start + 29, end));
        for (const [key, regex] of Object.entries(XMP_TAGS)) {
          const m = text.match(regex);
          if (m) {
            const num = Number(m[1] ?? m[2]);
            if (Number.isFinite(num)) {
              if (key === 'relAlt') relAlt = num;
              if (key === 'pitch') pitch = num;
            }
          }
        }
      }
    }
    pos += length;
  }
  return {valid: true, hasGps, relAlt, pitch};
}

/** Pre-scan up to 5,000 selected JPEGs in browser before uploading full files. */
export async function prescanJpegs(files) {
  const jpegs = files.filter(f => /\.jpe?g$/i.test(f.name)).slice(0, 5000);
  const summary = {total: jpegs.length, valid: 0, gps: 0, invalid: 0, relAlts: [], nonNadir: 0};
  for (const file of jpegs) {
    try {
      const buf = await file.slice(0, 512 * 1024).arrayBuffer();
      const info = parseExifGps(new Uint8Array(buf));
      if (!info.valid) {
        summary.invalid++;
        continue;
      }
      summary.valid++;
      if (info.hasGps) summary.gps++;
      if (info.relAlt !== null) summary.relAlts.push(info.relAlt);
      if (info.pitch !== null && info.pitch > -75) summary.nonNadir++;
    } catch {
      summary.invalid++;
    }
  }
  return summary;
}
