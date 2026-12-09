'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const EventEmitter = require('events');
const { execFileSync } = require('child_process');
const chokidar = require('chokidar');
const archiver = require('archiver');
const AdmZip = require('adm-zip');

const MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.jsx': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.mkv': 'video/x-matroska',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed'
};

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.csv', '.json', '.xml', '.html', '.htm', '.css',
  '.js', '.jsx', '.ts', '.tsx', '.log', '.ini', '.yml', '.yaml', '.sql', '.conf', '.env'
]);

function toWinLongPath(p) {
  if (process.platform !== 'win32' || !p) return p;
  const resolved = path.resolve(p);
  if (resolved.length < 240 || resolved.startsWith('\\\\?\\')) return resolved;
  if (resolved.startsWith('\\\\')) return `\\\\?\\UNC\\${resolved.slice(2)}`;
  return `\\\\?\\${resolved}`;
}

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico']);
const AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.ogg', '.webm', '.m4a', '.aac']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.avi', '.mkv']);

function defaultOpenPathFn(filePath) {
  try {
    const electron = require('electron');
    if (electron && typeof electron === 'object' && electron.shell && typeof electron.shell.openPath === 'function') {
      return electron.shell.openPath(filePath);
    }
  } catch (_) {
    // Headless Node test environment
  }
  return Promise.resolve('');
}

function normalizeRelPath(relPath) {
  if (relPath === undefined || relPath === null) return '';
  let str = String(relPath).trim();
  if (str.includes('\0')) {
    throw new Error('Invalid path: null byte');
  }
  if (/^[a-zA-Z]:/.test(str)) {
    throw new Error('Invalid path: drive letter not permitted');
  }
  str = str.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!str) return '';
  const parts = str.split('/').filter(Boolean);
  for (const part of parts) {
    if (part === '.' || part === '..') {
      throw new Error('Invalid path: traversal segment not permitted');
    }
  }
  return parts.join('/');
}

function getParentRelPath(relPath) {
  const norm = normalizeRelPath(relPath);
  if (!norm) return '';
  const idx = norm.lastIndexOf('/');
  return idx === -1 ? '' : norm.slice(0, idx);
}

function safeJoin(baseDir, relPath) {
  const resolvedBase = path.resolve(baseDir);
  const norm = normalizeRelPath(relPath);
  const target = norm ? path.resolve(resolvedBase, ...norm.split('/')) : resolvedBase;
  if (target !== resolvedBase && !target.startsWith(resolvedBase + path.sep)) {
    throw new Error('Path traversal denied');
  }
  return target;
}

function sanitizeFileName(name) {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'item';
  }
  return cleaned;
}

function guessMime(fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  return MIME_MAP[ext] || 'application/octet-stream';
}

function getPreviewKind(mime, fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  const lowMime = String(mime || '').toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext) || lowMime.startsWith('image/')) return 'image';
  if (ext === '.pdf' || lowMime === 'application/pdf') return 'pdf';
  if (TEXT_EXTENSIONS.has(ext) || lowMime.startsWith('text/') || lowMime === 'application/json') return 'text';
  if (AUDIO_EXTENSIONS.has(ext) || lowMime.startsWith('audio/')) return 'audio';
  if (VIDEO_EXTENSIONS.has(ext) || lowMime.startsWith('video/')) return 'video';
  return 'unsupported';
}

function computeFileDigestSync(filePath) {
  const buf = fs.readFileSync(filePath);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { sha256, size: buf.length };
}

function computeFileDigest(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let size = 0;
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => {
      size += chunk.length;
      hash.update(chunk);
    });
    stream.on('end', () => {
      resolve({ sha256: hash.digest('hex'), size });
    });
    stream.on('error', reject);
  });
}

function clearReadOnlyRecursive(targetPath) {
  if (!fs.existsSync(targetPath)) return;
  let stat;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (_) {
    return;
  }
  if (stat.isDirectory()) {
    try {
      fs.chmodSync(targetPath, 0o700);
    } catch (_) {}
    let entries = [];
    try {
      entries = fs.readdirSync(targetPath);
    } catch (_) {}
    for (const entry of entries) {
      clearReadOnlyRecursive(path.join(targetPath, entry));
    }
  } else {
    try {
      fs.chmodSync(targetPath, 0o600);
    } catch (_) {}
    if (process.platform === 'win32') {
      try {
        execFileSync('attrib', ['-r', targetPath], { stdio: 'ignore' });
      } catch (_) {}
    }
  }
}

function removeDirSafe(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  clearReadOnlyRecursive(dirPath);
  fs.rmSync(dirPath, { recursive: true, force: true });
}

function setFileReadOnly(filePath) {
  try {
    fs.chmodSync(filePath, 0o444);
  } catch (_) {}
  if (process.platform === 'win32') {
    try {
      execFileSync('attrib', ['+r', filePath], { stdio: 'ignore' });
    } catch (_) {}
  }
}

function makeUniqueName(existingLowerSet, desiredName, isDir) {
  const safe = sanitizeFileName(desiredName);
  if (!existingLowerSet.has(safe.toLowerCase())) {
    return safe;
  }
  const ext = isDir ? '' : path.extname(safe);
  const base = isDir ? safe : (ext ? safe.slice(0, -ext.length) : safe);
  let counter = 2;
  while (counter < 10000) {
    const candidate = `${base} (${counter})${ext}`;
    if (!existingLowerSet.has(candidate.toLowerCase())) {
      return candidate;
    }
    counter += 1;
  }
  return `${base} (${Date.now()})${ext}`;
}

function formatTimeHms(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

function isIgnoredTempWatchFile(filePath) {
  const base = path.basename(filePath);
  const lower = base.toLowerCase();
  return (
    base.startsWith('~$') ||
    base.startsWith('.~') ||
    base.startsWith('~WRL') ||
    lower.endsWith('.tmp') ||
    lower.endsWith('.part') ||
    lower.endsWith('.crdownload')
  );
}

function sanitizeNodeForPublic(node) {
  if (!node) return null;
  return {
    rel_path: node.rel_path,
    parent_path: node.parent_path,
    name: node.name,
    is_dir: Boolean(node.is_dir),
    size: node.size || 0,
    subtreeSize: node.subtreeSize !== undefined ? Number(node.subtreeSize) : (node.size || 0),
    fileCount: node.fileCount !== undefined ? Number(node.fileCount) : (node.is_dir ? 0 : 1),
    folderCount: node.folderCount !== undefined ? Number(node.folderCount) : 0,
    mime: node.mime || '',
    sha256: node.sha256 || '',
    owner_uuid: node.owner_uuid,
    owner_name: node.owner_name || '',
    perm_mode: node.perm_mode || 'public',
    has_password: Boolean(node.password_hash),
    allowed_editors: Array.isArray(node.allowed_editors) ? node.allowed_editors : [],
    allowed_viewers: Array.isArray(node.allowed_viewers) ? node.allowed_viewers : [],
    acl_version: node.acl_version || 1,
    version: node.version || 1,
    created_at: node.created_at,
    updated_at: node.updated_at
  };
}

const CP720_HIGH = [
  128, 129, 233, 226, 132, 224, 134, 231, 234, 235, 232, 239, 238, 141, 142, 143,
  144, 1617, 1618, 244, 164, 1600, 251, 249, 1569, 1570, 1571, 1572, 163, 1573, 1574, 1575,
  1576, 1577, 1578, 1579, 1580, 1581, 1582, 1583, 1584, 1585, 1586, 1587, 1588, 1589, 171, 187,
  9617, 9618, 9619, 9474, 9508, 9569, 9570, 9558, 9557, 9571, 9553, 9559, 9565, 9564, 9563, 9488,
  9492, 9524, 9516, 9500, 9472, 9532, 9566, 9567, 9562, 9556, 9577, 9574, 9568, 9552, 9580, 9575,
  9576, 9572, 9573, 9561, 9560, 9554, 9555, 9579, 9578, 9496, 9484, 9608, 9604, 9612, 9616, 9600,
  1590, 1591, 1592, 1593, 1594, 1601, 181, 1602, 1603, 1604, 1605, 1606, 1607, 1608, 1609, 1610,
  8801, 1611, 1612, 1613, 1614, 1615, 1616, 8776, 176, 8729, 183, 8730, 8319, 178, 9632, 160
];

const CP1256_HIGH = [
  8364, 1662, 8218, 402, 8222, 8230, 8224, 8225, 710, 8240, 1657, 8249, 338, 1670, 1688, 1672,
  1711, 8216, 8217, 8220, 8221, 8226, 8211, 8212, 1705, 8482, 1681, 8250, 339, 8204, 8205, 1722,
  160, 1548, 162, 163, 164, 165, 166, 167, 168, 169, 1726, 171, 172, 173, 174, 175,
  176, 177, 178, 179, 180, 181, 182, 183, 184, 185, 1563, 187, 188, 189, 190, 1567,
  1729, 1569, 1570, 1571, 1572, 1573, 1574, 1575, 1576, 1577, 1578, 1579, 1580, 1581, 1582, 1583,
  1584, 1585, 1586, 1587, 1588, 1589, 1590, 215, 1591, 1592, 1593, 1594, 1600, 1601, 1602, 1603,
  224, 1604, 226, 1605, 1606, 1607, 1608, 231, 232, 233, 234, 235, 1609, 1610, 238, 239,
  1611, 1612, 1613, 1614, 244, 1615, 1616, 247, 1617, 249, 1618, 251, 252, 8206, 8207, 1746
];

let _crc32Table = null;
function crc32Unsigned(buf) {
  if (!_crc32Table) {
    _crc32Table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      _crc32Table[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  const input = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf || ''), 'utf8');
  for (let i = 0; i < input.length; i++) {
    crc = _crc32Table[(crc ^ input[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildUnicodePathExtraField(nameBuf) {
  const rec = Buffer.allocUnsafe(9 + nameBuf.length);
  rec.writeUInt16LE(0x7075, 0); // Info-ZIP Unicode Path Extra Field ID
  rec.writeUInt16LE(5 + nameBuf.length, 2); // Data size: 1 (ver) + 4 (crc32) + nameBytes
  rec.writeUInt8(1, 4); // Version 1
  rec.writeUInt32LE(crc32Unsigned(nameBuf), 5);
  nameBuf.copy(rec, 9);
  return rec;
}

function hasUnicodePathExtra(extraBuf) {
  if (!Buffer.isBuffer(extraBuf) || extraBuf.length < 4) return false;
  let pos = 0;
  while (pos + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(pos);
    const dataSize = extraBuf.readUInt16LE(pos + 2);
    if (pos + 4 + dataSize > extraBuf.length) break;
    if (headerId === 0x7075 && dataSize >= 5 && extraBuf.readUInt8(pos + 4) === 1) {
      return true;
    }
    pos += 4 + dataSize;
  }
  return false;
}

function extractUnicodePathExtra(extraBuf, rawNameBuf) {
  if (!Buffer.isBuffer(extraBuf) || extraBuf.length < 9) return null;
  const expectedCrc = crc32Unsigned(rawNameBuf || Buffer.alloc(0));
  let pos = 0;
  while (pos + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(pos);
    const dataSize = extraBuf.readUInt16LE(pos + 2);
    if (pos + 4 + dataSize > extraBuf.length) break;
    if (headerId === 0x7075 && dataSize >= 5) {
      const version = extraBuf.readUInt8(pos + 4);
      const storedCrc = extraBuf.readUInt32LE(pos + 5);
      if (version === 1 && storedCrc === expectedCrc) {
        return extraBuf.subarray(pos + 9, pos + 4 + dataSize).toString('utf8').normalize('NFC');
      }
    }
    pos += 4 + dataSize;
  }
  return null;
}

function upsertUnicodePathExtra(existingExtraBuf, nameBuf) {
  const parts = [];
  if (Buffer.isBuffer(existingExtraBuf) && existingExtraBuf.length >= 4) {
    let pos = 0;
    while (pos + 4 <= existingExtraBuf.length) {
      const headerId = existingExtraBuf.readUInt16LE(pos);
      const dataSize = existingExtraBuf.readUInt16LE(pos + 2);
      if (pos + 4 + dataSize > existingExtraBuf.length) break;
      if (headerId !== 0x7075) {
        parts.push(existingExtraBuf.subarray(pos, pos + 4 + dataSize));
      }
      pos += 4 + dataSize;
    }
  }
  parts.push(buildUnicodePathExtraField(nameBuf));
  return Buffer.concat(parts);
}

function decodeWithSingleByteTable(rawBuf, highTable) {
  let out = '';
  for (let i = 0; i < rawBuf.length; i++) {
    const b = rawBuf[i];
    if (b < 0x80) {
      out += String.fromCharCode(b);
    } else {
      out += String.fromCharCode(highTable[b - 0x80]);
    }
  }
  return out.normalize('NFC');
}

function scoreArabicText(str) {
  let score = 0;
  for (let i = 0; i < str.length; i++) {
    const cp = str.charCodeAt(i);
    if ((cp >= 0x0621 && cp <= 0x063a) || (cp >= 0x0641 && cp <= 0x064a) || (cp >= 0x0671 && cp <= 0x06d3)) {
      score += 3;
    } else if (
      (cp >= 0x064b && cp <= 0x0655) ||
      (cp >= 0x0660 && cp <= 0x0669) ||
      cp === 0x060c ||
      cp === 0x061b ||
      cp === 0x061f
    ) {
      score += 1;
    } else if ((cp >= 0x0080 && cp <= 0x009f) || (cp >= 0x2500 && cp <= 0x259f) || cp === 0xfffd) {
      score -= 10;
    } else if ((cp >= 0x00a1 && cp <= 0x00ff) || (cp >= 0x2010 && cp <= 0x203a) || (cp >= 0x2200 && cp <= 0x22ff)) {
      score -= 3;
    }
  }
  return score;
}

function decodeRawZipName(rawNameBuf, flags = 0, extraBuf = null) {
  const buf = Buffer.isBuffer(rawNameBuf) ? rawNameBuf : Buffer.from(String(rawNameBuf || ''), 'binary');

  // 1. Info-ZIP Unicode Path Extra Field (0x7075) with CRC32 match
  const extraUnicode = extractUnicodePathExtra(extraBuf, buf);
  if (extraUnicode) return extraUnicode;

  // 2. General purpose bit 11 (UTF-8 filename flag)
  if ((flags & 0x0800) !== 0) {
    return buf.toString('utf8').normalize('NFC');
  }

  // 3. Pure ASCII
  let pureAscii = true;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] >= 0x80) {
      pureAscii = false;
      break;
    }
  }
  if (pureAscii) return buf.toString('ascii');

  // 4. Valid strict UTF-8 sequence (e.g. unflagged UTF-8 writers)
  try {
    const strictDecoder = new TextDecoder('utf-8', { fatal: true });
    return strictDecoder.decode(buf).normalize('NFC');
  } catch (_) {}

  // 5. Legacy DOS Arabic (CP720) vs Windows Arabic (CP1256) heuristic scoring
  const cp1256Str = decodeWithSingleByteTable(buf, CP1256_HIGH);
  const cp720Str = decodeWithSingleByteTable(buf, CP720_HIGH);
  return scoreArabicText(cp720Str) > scoreArabicText(cp1256Str) ? cp720Str : cp1256Str;
}

function decodeZipEntryName(entry) {
  if (!entry) return '';
  if (Buffer.isBuffer(entry.rawEntryName)) {
    const flags = Number(entry.header?.flags || 0);
    return decodeRawZipName(entry.rawEntryName, flags, entry.extra);
  }
  return String(entry.entryName || '').normalize('NFC');
}

function createUtf8ZipArchive(options = { zlib: { level: 1 } }) {
  const archive = archiver('zip', options);
  const engine = archive?._module?.engine;
  if (engine && typeof engine._writeLocalFileHeader === 'function' && typeof engine._writeCentralFileHeader === 'function') {
    const prepareUtf8Entry = (ae) => {
      if (!ae || typeof ae.getName !== 'function') return { needsUtf8Extra: false, utf8Buf: null };
      const origName = String(ae.getName() || '');
      const normName = origName.normalize('NFC');
      if (normName !== origName && typeof ae.setName === 'function') {
        ae.setName(normName, false);
      }
      if (typeof ae.getVersionNeededToExtract === 'function' && typeof ae.setVersionNeededToExtract === 'function') {
        if ((ae.getVersionNeededToExtract() || 10) < 20) {
          ae.setVersionNeededToExtract(20);
        }
      }
      const utf8Buf = Buffer.from(normName, 'utf8');
      if (utf8Buf.length !== normName.length) {
        ae.getGeneralPurposeBit()?.useUTF8ForNames(true);
        ae.setExtra(upsertUnicodePathExtra(ae.getExtra(), utf8Buf));
        return { needsUtf8Extra: true, utf8Buf };
      }
      return { needsUtf8Extra: false, utf8Buf: null };
    };

    const origWriteLFH = engine._writeLocalFileHeader;
    engine._writeLocalFileHeader = function wrappedWriteLocalFileHeader(ae) {
      prepareUtf8Entry(ae);
      return origWriteLFH.call(this, ae);
    };

    const origWriteCFH = engine._writeCentralFileHeader;
    engine._writeCentralFileHeader = function wrappedWriteCentralFileHeader(ae) {
      const { needsUtf8Extra, utf8Buf } = prepareUtf8Entry(ae);
      if (!needsUtf8Extra || typeof ae.setExtra !== 'function') {
        return origWriteCFH.call(this, ae);
      }
      const origSetExtra = ae.setExtra;
      ae.setExtra = function patchedSetExtra(buf) {
        return origSetExtra.call(this, upsertUnicodePathExtra(buf, utf8Buf));
      };
      try {
        return origWriteCFH.call(this, ae);
      } finally {
        ae.setExtra = origSetExtra;
      }
    };
  }
  return archive;
}

function normalizeLegacyZipUtf8IfNeeded(zipPath) {
  const lp = toWinLongPath(zipPath);
  if (!lp || !fs.existsSync(lp)) return { normalized: false };
  const st = fs.statSync(lp);
  if (!st.isFile() || st.size < 22 || st.size > 200 * 1024 * 1024) {
    return { normalized: false };
  }

  const buf = fs.readFileSync(lp);
  const len = buf.length;
  const minOff = Math.max(0, len - 65557);
  let eocdOffset = -1;
  for (let off = len - 22; off >= minOff; off--) {
    if (buf.readUInt32LE(off) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(off + 20);
      if (off + 22 + commentLen === len) {
        eocdOffset = off;
        break;
      }
    }
  }
  if (eocdOffset === -1) return { normalized: false };

  const diskNum = buf.readUInt16LE(eocdOffset + 4);
  const cdDisk = buf.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const eocdCommentLen = buf.readUInt16LE(eocdOffset + 20);
  const eocdComment = buf.subarray(eocdOffset + 22, eocdOffset + 22 + eocdCommentLen);

  if (
    diskNum !== 0 ||
    cdDisk !== 0 ||
    totalEntries === 0 ||
    entriesOnDisk !== totalEntries ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff ||
    cdOffset + cdSize !== eocdOffset
  ) {
    return { normalized: false };
  }

  const entries = [];
  let cdPos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (cdPos + 46 > eocdOffset || buf.readUInt32LE(cdPos) !== 0x02014b50) {
      return { normalized: false };
    }
    const verMadeBy = buf.readUInt16LE(cdPos + 4);
    const cdVerNeeded = buf.readUInt16LE(cdPos + 6);
    const cdFlags = buf.readUInt16LE(cdPos + 8);
    const method = buf.readUInt16LE(cdPos + 10);
    const dosTime = buf.readUInt32LE(cdPos + 12);
    const crc = buf.readUInt32LE(cdPos + 16);
    const compSize = buf.readUInt32LE(cdPos + 20);
    const uncompSize = buf.readUInt32LE(cdPos + 24);
    const nameLen = buf.readUInt16LE(cdPos + 28);
    const cdExtraLen = buf.readUInt16LE(cdPos + 30);
    const commentLen = buf.readUInt16LE(cdPos + 32);
    const diskStart = buf.readUInt16LE(cdPos + 34);
    const inAttr = buf.readUInt16LE(cdPos + 36);
    const exAttr = buf.readUInt32LE(cdPos + 38);
    const lfhOffset = buf.readUInt32LE(cdPos + 42);

    if (
      (cdFlags & 0x0001) !== 0 || // encrypted
      diskStart !== 0 ||
      compSize === 0xffffffff ||
      uncompSize === 0xffffffff ||
      lfhOffset === 0xffffffff ||
      lfhOffset >= cdOffset ||
      cdPos + 46 + nameLen + cdExtraLen + commentLen > eocdOffset
    ) {
      return { normalized: false };
    }

    const rawCdName = buf.subarray(cdPos + 46, cdPos + 46 + nameLen);
    const cdExtra = buf.subarray(cdPos + 46 + nameLen, cdPos + 46 + nameLen + cdExtraLen);
    const cdComment = buf.subarray(
      cdPos + 46 + nameLen + cdExtraLen,
      cdPos + 46 + nameLen + cdExtraLen + commentLen
    );
    cdPos += 46 + nameLen + cdExtraLen + commentLen;

    if (lfhOffset + 30 > cdOffset || buf.readUInt32LE(lfhOffset) !== 0x04034b50) {
      return { normalized: false };
    }
    const lfhVerNeeded = buf.readUInt16LE(lfhOffset + 4);
    const lfhFlags = buf.readUInt16LE(lfhOffset + 6);
    const lfhMethod = buf.readUInt16LE(lfhOffset + 8);
    const lfhDosTime = buf.readUInt32LE(lfhOffset + 10);
    const lfhCrc = buf.readUInt32LE(lfhOffset + 14);
    const lfhCompSize = buf.readUInt32LE(lfhOffset + 18);
    const lfhUncompSize = buf.readUInt32LE(lfhOffset + 22);
    const lfhNameLen = buf.readUInt16LE(lfhOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(lfhOffset + 28);
    const lfhDataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    if ((lfhFlags & 0x0001) !== 0 || lfhDataStart > cdOffset) {
      return { normalized: false };
    }
    const rawLfhName = buf.subarray(lfhOffset + 30, lfhOffset + 30 + lfhNameLen);
    const lfhExtra = buf.subarray(lfhOffset + 30 + lfhNameLen, lfhDataStart);

    entries.push({
      cdIndex: i,
      verMadeBy,
      cdVerNeeded,
      cdFlags,
      method,
      dosTime,
      crc,
      compSize,
      uncompSize,
      diskStart,
      inAttr,
      exAttr,
      lfhOffset,
      rawCdName,
      cdExtra,
      cdComment,
      lfhVerNeeded,
      lfhFlags,
      lfhMethod,
      lfhDosTime,
      lfhCrc,
      lfhCompSize,
      lfhUncompSize,
      rawLfhName,
      lfhExtra,
      lfhDataStart,
    });
  }
  if (cdPos !== eocdOffset) return { normalized: false };

  const sortedByOffset = [...entries].sort((a, b) => a.lfhOffset - b.lfhOffset);
  if (sortedByOffset[0].lfhOffset !== 0) {
    return { normalized: false }; // SFX or non-standard leading padding
  }
  for (let i = 0; i < sortedByOffset.length; i++) {
    const nextBoundary = i + 1 < sortedByOffset.length ? sortedByOffset[i + 1].lfhOffset : cdOffset;
    if (sortedByOffset[i].lfhDataStart > nextBoundary) {
      return { normalized: false };
    }
    sortedByOffset[i].rawPayloadAndDesc = buf.subarray(sortedByOffset[i].lfhDataStart, nextBoundary);
  }

  let fixedEntries = 0;
  for (const e of entries) {
    const hasNonAsciiCd = e.rawCdName.some((b) => b >= 0x80);
    const hasNonAsciiLfh = e.rawLfhName.some((b) => b >= 0x80);
    if (
      (hasNonAsciiCd || hasNonAsciiLfh) &&
      ((e.cdFlags & 0x0800) === 0 ||
        (e.lfhFlags & 0x0800) === 0 ||
        !hasUnicodePathExtra(e.cdExtra) ||
        !hasUnicodePathExtra(e.lfhExtra))
    ) {
      fixedEntries += 1;
    }
  }
  if (fixedEntries === 0) {
    return { normalized: false };
  }

  const outChunks = [];
  let cursor = 0;
  const pushChunk = (chunk) => {
    outChunks.push(chunk);
    cursor += chunk.length;
  };

  for (const e of sortedByOffset) {
    const hasNonAscii = e.rawCdName.some((b) => b >= 0x80) || e.rawLfhName.some((b) => b >= 0x80);
    const mergedExtraForDecode = e.cdExtra.length ? e.cdExtra : e.lfhExtra;
    const rawNameForDecode = e.rawCdName.length ? e.rawCdName : e.rawLfhName;
    const flagsForDecode = e.rawCdName.length ? e.cdFlags : e.lfhFlags;

    let outNameBuf;
    let nextLfhFlags = e.lfhFlags;
    let nextCdFlags = e.cdFlags;
    let nextLfhVer = e.lfhVerNeeded;
    let nextCdVer = e.cdVerNeeded;
    let nextLfhExtra = e.lfhExtra;
    let nextCdExtra = e.cdExtra;
    let nextCommentBuf = e.cdComment;

    if (hasNonAscii) {
      const decodedName = decodeRawZipName(rawNameForDecode, flagsForDecode, mergedExtraForDecode);
      outNameBuf = Buffer.from(decodedName, 'utf8');
      nextLfhFlags = e.lfhFlags | 0x0800;
      nextCdFlags = e.cdFlags | 0x0800;
      nextLfhVer = Math.max(e.lfhVerNeeded, 20);
      nextCdVer = Math.max(e.cdVerNeeded, 20);
      nextLfhExtra = upsertUnicodePathExtra(e.lfhExtra, outNameBuf);
      nextCdExtra = upsertUnicodePathExtra(e.cdExtra, outNameBuf);
      if (e.cdComment.some((b) => b >= 0x80)) {
        nextCommentBuf = Buffer.from(decodeRawZipName(e.cdComment, e.cdFlags, null), 'utf8');
      }
    } else {
      outNameBuf = e.rawLfhName.length ? e.rawLfhName : e.rawCdName;
    }

    e.newLfhOffset = cursor;
    e.outNameBuf = outNameBuf;
    e.nextCdFlags = nextCdFlags;
    e.nextCdVer = nextCdVer;
    e.nextCdExtra = nextCdExtra;
    e.nextCommentBuf = nextCommentBuf;

    const lfhHeader = Buffer.allocUnsafe(30);
    lfhHeader.writeUInt32LE(0x04034b50, 0);
    lfhHeader.writeUInt16LE(nextLfhVer, 4);
    lfhHeader.writeUInt16LE(nextLfhFlags, 6);
    lfhHeader.writeUInt16LE(e.lfhMethod, 8);
    lfhHeader.writeUInt32LE(e.lfhDosTime, 10);
    lfhHeader.writeUInt32LE(e.lfhCrc, 14);
    lfhHeader.writeUInt32LE(e.lfhCompSize, 18);
    lfhHeader.writeUInt32LE(e.lfhUncompSize, 22);
    lfhHeader.writeUInt16LE(outNameBuf.length, 26);
    lfhHeader.writeUInt16LE(nextLfhExtra.length, 28);

    pushChunk(lfhHeader);
    pushChunk(outNameBuf);
    pushChunk(nextLfhExtra);
    pushChunk(e.rawPayloadAndDesc);
  }

  const newCdOffset = cursor;
  for (const e of entries) {
    const cdh = Buffer.allocUnsafe(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(e.verMadeBy, 4);
    cdh.writeUInt16LE(e.nextCdVer, 6);
    cdh.writeUInt16LE(e.nextCdFlags, 8);
    cdh.writeUInt16LE(e.method, 10);
    cdh.writeUInt32LE(e.dosTime, 12);
    cdh.writeUInt32LE(e.crc, 16);
    cdh.writeUInt32LE(e.compSize, 20);
    cdh.writeUInt32LE(e.uncompSize, 24);
    cdh.writeUInt16LE(e.outNameBuf.length, 28);
    cdh.writeUInt16LE(e.nextCdExtra.length, 30);
    cdh.writeUInt16LE(e.nextCommentBuf.length, 32);
    cdh.writeUInt16LE(e.diskStart, 34);
    cdh.writeUInt16LE(e.inAttr, 36);
    cdh.writeUInt32LE(e.exAttr, 38);
    cdh.writeUInt32LE(e.newLfhOffset, 42);

    pushChunk(cdh);
    pushChunk(e.outNameBuf);
    pushChunk(e.nextCdExtra);
    pushChunk(e.nextCommentBuf);
  }

  const newCdSize = cursor - newCdOffset;
  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(totalEntries, 8);
  eocd.writeUInt16LE(totalEntries, 10);
  eocd.writeUInt32LE(newCdSize, 12);
  eocd.writeUInt32LE(newCdOffset, 16);
  eocd.writeUInt16LE(eocdComment.length, 20);
  pushChunk(eocd);
  if (eocdComment.length > 0) pushChunk(eocdComment);

  const outBuf = Buffer.concat(outChunks, cursor);
  const tmpPath = `${zipPath}.utf8tmp`;
  const tmpLp = toWinLongPath(tmpPath);
  fs.writeFileSync(tmpLp, outBuf);
  try {
    fs.renameSync(tmpLp, lp);
  } catch (_) {
    fs.copyFileSync(tmpLp, lp);
    try { fs.unlinkSync(tmpLp); } catch (_) {}
  }

  return { normalized: true, fixedEntries };
}

function zipDirectoryFast(srcDir, destZipPath, filterFn = null) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(toWinLongPath(path.dirname(destZipPath)), { recursive: true });
    const output = fs.createWriteStream(toWinLongPath(destZipPath));
    const archive = createUtf8ZipArchive({ zlib: { level: 1 } });

    let entryCount = 0;
    let totalSize = 0;

    output.on('close', () => {
      resolve({ entryCount, totalSize, zipBytes: archive.pointer() });
    });
    output.on('error', reject);
    archive.on('error', reject);
    archive.on('warning', (err) => {
      if (err.code !== 'ENOENT') reject(err);
    });

    archive.pipe(output);

    function walk(dir, relPrefix) {
      const entries = fs.readdirSync(toWinLongPath(dir), { withFileTypes: true });
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        if (filterFn && !filterFn(rel, ent.isDirectory())) {
          continue;
        }
        if (ent.isDirectory()) {
          archive.append('', { name: (rel + '/').normalize('NFC') });
          walk(full, rel);
        } else if (ent.isFile()) {
          const st = fs.statSync(toWinLongPath(full));
          entryCount += 1;
          totalSize += st.size;
          archive.file(toWinLongPath(full), { name: rel.normalize('NFC') });
        }
      }
    }

    try {
      walk(srcDir, '');
      archive.finalize();
    } catch (err) {
      reject(err);
    }
  });
}

function extractZipSafe(zipPath, destDir) {
  fs.mkdirSync(toWinLongPath(destDir), { recursive: true });
  const resolvedDest = path.resolve(destDir);
  const zip = new AdmZip(fs.readFileSync(toWinLongPath(zipPath)));
  const zipEntries = zip.getEntries();
  const extracted = [];

  for (const entry of zipEntries) {
    const decodedEntryName = decodeZipEntryName(entry);
    const rawName = String(decodedEntryName || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!rawName) continue;
    const segments = rawName.split('/').filter(Boolean);
    if (segments.some((s) => s === '.' || s === '..') || /^[a-zA-Z]:/.test(rawName)) {
      throw new Error(`Unsafe zip entry rejected: ${decodedEntryName}`);
    }
    const targetPath = path.resolve(resolvedDest, ...segments);
    if (targetPath !== resolvedDest && !targetPath.startsWith(resolvedDest + path.sep)) {
      throw new Error(`Zip Slip detected: ${decodedEntryName}`);
    }
    const normRel = segments.join('/');
    if (entry.isDirectory) {
      fs.mkdirSync(toWinLongPath(targetPath), { recursive: true });
      extracted.push({ relPath: normRel, name: segments[segments.length - 1], isDir: true, size: 0 });
    } else {
      fs.mkdirSync(toWinLongPath(path.dirname(targetPath)), { recursive: true });
      const content = entry.getData();
      fs.writeFileSync(toWinLongPath(targetPath), content);
      extracted.push({ relPath: normRel, name: segments[segments.length - 1], isDir: false, size: content.length });
    }
  }
  return extracted;
}

class SandboxManager extends EventEmitter {
  constructor({ db, meshNetwork, vaultPaths, openPathFn }) {
    super();
    this.db = db;
    this.meshNetwork = meshNetwork;
    this.vaultPaths = vaultPaths;
    this.openPathFn = openPathFn || defaultOpenPathFn;
    this.sessions = new Map();
    this.extractedFolderSessions = new Map();
  }

  _ensureVaultDirs() {
    fs.mkdirSync(this.vaultPaths.filesDir, { recursive: true });
    fs.mkdirSync(this.vaultPaths.stagingDir, { recursive: true });
    fs.mkdirSync(this.vaultPaths.chatBlobsDir, { recursive: true });
  }

  _getActorUuid(actorUuid) {
    return actorUuid || this.db.getIdentity()?.uuid || '';
  }

  async _atomicWriteFileToVault(srcFilePath, destRelPath) {
    this._ensureVaultDirs();
    const normRel = normalizeRelPath(destRelPath);
    const vaultTarget = safeJoin(this.vaultPaths.filesDir, normRel);
    const vaultTargetLp = toWinLongPath(vaultTarget);
    const srcLp = toWinLongPath(srcFilePath);
    fs.mkdirSync(toWinLongPath(path.dirname(vaultTarget)), { recursive: true });

    const { sha256: srcSha, size: srcSize } = await computeFileDigest(srcLp);
    const stagingFile = path.join(this.vaultPaths.stagingDir, `${crypto.randomUUID()}.tmp`);
    const stagingLp = toWinLongPath(stagingFile);

    try {
      fs.copyFileSync(srcLp, stagingLp);
      let { sha256: stageSha, size: stageSize } = await computeFileDigest(stagingLp);
      if (stageSha !== srcSha || stageSize !== srcSize) {
        throw new Error('Staging verification mismatch: SHA-256 or byte length differed');
      }

      if (normRel.toLowerCase().endsWith('.zip')) {
        try {
          const normRes = normalizeLegacyZipUtf8IfNeeded(stagingFile);
          if (normRes?.normalized) {
            const refreshed = await computeFileDigest(stagingLp);
            stageSha = refreshed.sha256;
            stageSize = refreshed.size;
          }
        } catch (_) {}
      }

      if (typeof this.meshNetwork?.suppressWatch === 'function') {
        this.meshNetwork.suppressWatch(normRel, 3500);
      }
      if (typeof this.db.deleteVaultTombstonesForSubtree === 'function') {
        this.db.deleteVaultTombstonesForSubtree(normRel);
      }

      // Atomic Windows-safe replace without deleting original beforehand unless locked
      let moved = false;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          fs.renameSync(stagingLp, vaultTargetLp);
          moved = true;
          break;
        } catch (renErr) {
          if (
            renErr &&
            (renErr.code === 'EPERM' || renErr.code === 'EBUSY' || renErr.code === 'EACCES') &&
            attempt < 3
          ) {
            await new Promise((r) => setTimeout(r, 60));
            continue;
          }
          if (
            renErr &&
            (renErr.code === 'EPERM' ||
              renErr.code === 'EBUSY' ||
              renErr.code === 'EACCES' ||
              renErr.code === 'EXDEV')
          ) {
            fs.copyFileSync(stagingLp, vaultTargetLp);
            try { fs.unlinkSync(stagingLp); } catch (_) {}
            moved = true;
            break;
          }
          throw renErr;
        }
      }
      if (!moved) {
        fs.copyFileSync(stagingLp, vaultTargetLp);
        try { fs.unlinkSync(stagingLp); } catch (_) {}
      }

      return { sha256: stageSha, size: stageSize, vaultTarget };
    } catch (err) {
      if (fs.existsSync(stagingLp)) {
        try { fs.unlinkSync(stagingLp); } catch (_) {}
      }
      throw err;
    }
  }

  _buildConflictRelPath(origRelPath, displayName) {
    const parent = getParentRelPath(origRelPath);
    const origName = path.basename(origRelPath);
    const ext = path.extname(origName);
    const base = ext ? origName.slice(0, -ext.length) : origName;
    const safeDisplay = sanitizeFileName(displayName || 'User');
    const timeStr = formatTimeHms(new Date());
    let candidateName = `${base} (نسخة متعارضة - ${safeDisplay} - ${timeStr})${ext}`;
    let candidateRel = parent ? `${parent}/${candidateName}` : candidateName;
    let counter = 2;
    while (fs.existsSync(safeJoin(this.vaultPaths.filesDir, candidateRel))) {
      candidateName = `${base} (نسخة متعارضة - ${safeDisplay} - ${timeStr}) (${counter})${ext}`;
      candidateRel = parent ? `${parent}/${candidateName}` : candidateName;
      counter += 1;
    }
    return { conflictRelPath: candidateRel, conflictName: candidateName };
  }

  _resolveActorDisplayName(actorUuid) {
    const identity = this.db.getIdentity();
    if (!actorUuid || (identity && actorUuid === identity.uuid)) {
      return identity?.display_name || 'User';
    }
    const peer = typeof this.db.getPeer === 'function' ? this.db.getPeer(actorUuid) : null;
    return peer?.display_name || peer?.name || 'User';
  }

  async _upsertAndBroadcastFile(
    relPath,
    { sha256, size, actorUuid, existingNode = null, unlockedSet = null }
  ) {
    const normRel = normalizeRelPath(relPath);
    const now = Date.now();
    const name = path.basename(normRel);
    const parentPath = getParentRelPath(normRel);
    const mime = guessMime(name);
    const existing = existingNode || this.db.getVaultNode(normRel);
    const ownerName = existing
      ? existing.owner_name
      : this._resolveActorDisplayName(actorUuid);

    if (typeof this.db.deleteVaultTombstonesForSubtree === 'function') {
      this.db.deleteVaultTombstonesForSubtree(normRel);
    }

    const nodeData = {
      rel_path: normRel,
      parent_path: parentPath,
      name,
      is_dir: 0,
      size,
      mime,
      sha256,
      owner_uuid: existing ? existing.owner_uuid : actorUuid,
      owner_name: ownerName,
      perm_mode: existing ? existing.perm_mode : 'public',
      password_hash: existing ? existing.password_hash : null,
      password_salt: existing ? existing.password_salt : null,
      allowed_editors: existing ? existing.allowed_editors : [],
      allowed_viewers: existing ? existing.allowed_viewers : [],
      acl_version: existing ? (existing.acl_version || 1) : 1,
      version: existing ? ((existing.version || 0) + 1) : 1,
      lamport_ts: typeof this.db.nextLamportTs === 'function' ? this.db.nextLamportTs() : now,
      created_at: existing ? existing.created_at : now,
      updated_at: now
    };

    const savedNode = this.db.upsertVaultNode(nodeData);
    if (typeof this.meshNetwork?.broadcastVaultFileSaved === 'function') {
      await this.meshNetwork.broadcastVaultFileSaved(normRel, {
        sha256,
        size,
        mime,
        updatedAt: now,
        actorUuid,
        unlockedSet,
        node: savedNode
      });
    }
    return savedNode;
  }

  async _upsertAndBroadcastFolder(relPath, actorUuid, unlockedSet = null) {
    const normRel = normalizeRelPath(relPath);
    if (!normRel) return null;
    const now = Date.now();
    const existing = this.db.getVaultNode(normRel);
    if (existing && existing.is_dir) {
      return existing;
    }
    const name = path.basename(normRel);
    const parentPath = getParentRelPath(normRel);
    const dirTarget = safeJoin(this.vaultPaths.filesDir, normRel);
    if (typeof this.meshNetwork?.suppressWatch === 'function') {
      this.meshNetwork.suppressWatch(normRel, 3500);
    }
    if (typeof this.db.deleteVaultTombstonesForSubtree === 'function') {
      this.db.deleteVaultTombstonesForSubtree(normRel);
    }
    fs.mkdirSync(toWinLongPath(dirTarget), { recursive: true });

    const ownerName = existing
      ? existing.owner_name
      : this._resolveActorDisplayName(actorUuid);

    const nodeData = {
      rel_path: normRel,
      parent_path: parentPath,
      name,
      is_dir: 1,
      size: 0,
      mime: 'inode/directory',
      sha256: '',
      owner_uuid: existing ? existing.owner_uuid : actorUuid,
      owner_name: ownerName,
      perm_mode: existing ? existing.perm_mode : 'public',
      password_hash: existing ? existing.password_hash : null,
      password_salt: existing ? existing.password_salt : null,
      allowed_editors: existing ? existing.allowed_editors : [],
      allowed_viewers: existing ? existing.allowed_viewers : [],
      acl_version: existing ? (existing.acl_version || 1) : 1,
      version: existing ? ((existing.version || 0) + 1) : 1,
      lamport_ts: typeof this.db.nextLamportTs === 'function' ? this.db.nextLamportTs() : now,
      created_at: existing ? existing.created_at : now,
      updated_at: now
    };

    const savedNode = this.db.upsertVaultNode(nodeData);
    if (typeof this.meshNetwork?.broadcastVaultFileSaved === 'function') {
      await this.meshNetwork.broadcastVaultFileSaved(normRel, {
        isDir: true,
        updatedAt: now,
        actorUuid,
        unlockedSet,
        node: savedNode
      });
    }
    return savedNode;
  }

  async _handleTempFileSaved(session) {
    if (session.closed) return;
    if (session.saving) {
      session.pendingResave = true;
      return;
    }
    session.saving = true;
    try {
      do {
        session.pendingResave = false;
        if (session.closed || !fs.existsSync(session.tempFile)) break;

        let tempDigest;
        try {
          tempDigest = await computeFileDigest(session.tempFile);
        } catch (_) {
          // Retry briefly if Office is mid-lock/rename
          await new Promise((r) => setTimeout(r, 200));
          if (session.closed || !fs.existsSync(session.tempFile)) break;
          tempDigest = await computeFileDigest(session.tempFile);
        }

        if (tempDigest.sha256 === session.baseSha256 || tempDigest.sha256 === session.lastSavedTempSha) {
          continue;
        }

        const vaultTargetFile = safeJoin(this.vaultPaths.filesDir, session.relPath);
        const vaultTargetLp = toWinLongPath(vaultTargetFile);
        let currentVaultSha = null;
        if (fs.existsSync(vaultTargetLp)) {
          currentVaultSha = computeFileDigestSync(vaultTargetLp).sha256;
        }

        const actor = this.db.getIdentity();
        const actorUuid = session.actorUuid || actor?.uuid || '';
        const displayName = this._resolveActorDisplayName(actorUuid);
        const sessionUnlockedSet =
          Array.isArray(session.unlockedPaths) && session.unlockedPaths.length > 0
            ? new Set(session.unlockedPaths)
            : null;

        if (currentVaultSha === session.baseSha256) {
          const writeRes = await this._atomicWriteFileToVault(session.tempFile, session.relPath);
          session.baseSha256 = writeRes.sha256;
          session.lastSavedTempSha = writeRes.sha256;

          await this._upsertAndBroadcastFile(session.relPath, {
            sha256: writeRes.sha256,
            size: writeRes.size,
            actorUuid,
            unlockedSet: sessionUnlockedSet
          });

          if (typeof this.db.addAuditLog === 'function') {
            this.db.addAuditLog({
              id: crypto.randomUUID(),
              eventType: 'VAULT_FILE_SAVED',
              actorUuid,
              actorName: displayName,
              targetPath: session.relPath,
              details: JSON.stringify({ size: writeRes.size, sha256: writeRes.sha256 }),
              createdAt: Date.now()
            });
          }

          this.emit('sandbox:saved', {
            sessionId: session.sessionId,
            relPath: session.relPath,
            fileName: session.fileName,
            sha256: writeRes.sha256,
            size: writeRes.size
          });
        } else {
          // Concurrent modification detected: branch into conflict copy
          const { conflictRelPath, conflictName } = this._buildConflictRelPath(session.relPath, displayName);
          const writeRes = await this._atomicWriteFileToVault(session.tempFile, conflictRelPath);
          session.lastSavedTempSha = tempDigest.sha256;

          await this._upsertAndBroadcastFile(conflictRelPath, {
            sha256: writeRes.sha256,
            size: writeRes.size,
            actorUuid,
            unlockedSet: sessionUnlockedSet
          });

          if (typeof this.db.addAuditLog === 'function') {
            this.db.addAuditLog({
              id: crypto.randomUUID(),
              eventType: 'VAULT_CONFLICT_SAVED',
              actorUuid,
              actorName: displayName,
              targetPath: conflictRelPath,
              details: JSON.stringify({ originalPath: session.relPath, size: writeRes.size }),
              createdAt: Date.now()
            });
          }

          this.emit('sandbox:conflict-saved', {
            sessionId: session.sessionId,
            relPath: session.relPath,
            conflictRelPath,
            fileName: conflictName
          });
        }
      } while (session.pendingResave && !session.closed);
    } finally {
      session.saving = false;
    }
  }

  _scheduleTempSave(session) {
    if (session.closed) return;
    if (session.debounceTimer) {
      clearTimeout(session.debounceTimer);
    }
    session.debounceTimer = setTimeout(() => {
      session.debounceTimer = null;
      this._handleTempFileSaved(session).catch((err) => {
        this.emit('sandbox:error', { sessionId: session.sessionId, relPath: session.relPath, error: err.message });
      });
    }, 250);
  }

  async openVaultFile(relPath, options = {}) {
    const {
      actorUuid: explicitActorUuid,
      unlockedSet,
      forceReadOnly = false,
      acknowledgeCoEdit = false
    } = options;
    const actorUuid = this._getActorUuid(explicitActorUuid);
    const rel = normalizeRelPath(relPath);
    if (!rel) {
      return { ok: false, code: 'NOT_FOUND', error: 'Invalid file path' };
    }

    const acl = this.meshNetwork.computeEffectiveAcl(rel, actorUuid, unlockedSet);
    if (!acl.canRead) {
      return { ok: false, code: 'LOCKED', blockingAncestor: acl.blockingAncestor };
    }

    const node = this.db.getVaultNode(rel);
    const vaultTargetFile = safeJoin(this.vaultPaths.filesDir, rel);
    const vaultTargetLp = toWinLongPath(vaultTargetFile);
    if (node && !node.is_dir && !fs.existsSync(vaultTargetLp)) {
      if (typeof this.meshNetwork?.ensureVaultFileAvailable === 'function') {
        await this.meshNetwork.ensureVaultFileAvailable(rel);
      }
    }
    if (!node || node.is_dir || !fs.existsSync(vaultTargetLp)) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        error: 'File not found in Vault or still syncing from peers. Retry once the source device is online.'
      };
    }

    const isEditable = Boolean(acl.canWrite && !forceReadOnly);
    if (isEditable) {
      const editors = this.meshNetwork.getActiveEditors(rel, actorUuid) || [];
      if (editors.length > 0 && !acknowledgeCoEdit) {
        return { ok: false, code: 'COEDIT_WARNING', editors };
      }
    }

    const tempDir = path.join(os.tmpdir(), 'wm_' + crypto.randomBytes(3).toString('hex'));
    fs.mkdirSync(tempDir, { recursive: true });
    const fileName = path.basename(rel);
    const tempFile = path.join(tempDir, fileName);
    fs.copyFileSync(vaultTargetLp, tempFile);

    const { sha256: baseSha256 } = await computeFileDigest(vaultTargetLp);
    const mode = isEditable ? 'edit' : 'view';
    const sessionId = crypto.randomUUID();

    const session = {
      sessionId,
      relPath: rel,
      fileName,
      tempDir,
      tempFile,
      mode,
      actorUuid,
      unlockedPaths: unlockedSet ? Array.from(unlockedSet) : [],
      baseSha256,
      lastSavedTempSha: null,
      watcher: null,
      debounceTimer: null,
      saving: false,
      pendingResave: false,
      closed: false,
      openedAt: Date.now()
    };

    if (!isEditable) {
      setFileReadOnly(tempFile);
    } else {
      const expectedName = process.platform === 'win32' ? fileName.toLowerCase() : fileName;
      const watcher = chokidar.watch(tempDir, {
        ignoreInitial: true,
        depth: 0,
        awaitWriteFinish: { stabilityThreshold: 250, pollInterval: 100 },
        ignored: (p) => p !== tempDir && isIgnoredTempWatchFile(p)
      });

      const onFileEvent = (changedPath) => {
        const changedBase = path.basename(changedPath);
        const match = process.platform === 'win32'
          ? changedBase.toLowerCase() === expectedName
          : changedBase === expectedName;
        if (match) {
          this._scheduleTempSave(session);
        }
      };

      watcher.on('add', onFileEvent);
      watcher.on('change', onFileEvent);
      session.watcher = watcher;

      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1000);
        watcher.once('ready', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    this.sessions.set(sessionId, session);
    if (typeof this.meshNetwork?.announceFileOpen === 'function') {
      await this.meshNetwork.announceFileOpen(rel, mode);
    }
    await this.openPathFn(tempFile);
    this.emit('sandbox:sessions-changed', this.getOpenSessions());

    return { ok: true, sessionId, mode, fileName, tempDir };
  }

  async closeSession(sessionId) {
    const extSession = this.extractedFolderSessions.get(sessionId);
    if (extSession) {
      removeDirSafe(extSession.tempDir);
      this.extractedFolderSessions.delete(sessionId);
      return { ok: true };
    }

    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false, error: 'Session not found' };
    }

    session.closed = true;
    if (session.debounceTimer) {
      clearTimeout(session.debounceTimer);
      session.debounceTimer = null;
    }

    if (session.watcher) {
      try {
        await session.watcher.close();
      } catch (_) {}
      session.watcher = null;
    }

    // Wait briefly if an atomic save is actively completing
    let waitCount = 0;
    while (session.saving && waitCount < 40) {
      await new Promise((r) => setTimeout(r, 50));
      waitCount += 1;
    }

    removeDirSafe(session.tempDir);
    this.sessions.delete(sessionId);

    if (typeof this.meshNetwork?.announceFileClose === 'function') {
      await this.meshNetwork.announceFileClose(session.relPath);
    }

    this.emit('sandbox:sessions-changed', this.getOpenSessions());
    return { ok: true };
  }

  getOpenSessions() {
    const list = [];
    for (const s of this.sessions.values()) {
      list.push({
        sessionId: s.sessionId,
        relPath: s.relPath,
        fileName: s.fileName,
        mode: s.mode,
        openedAt: s.openedAt
      });
    }
    return list;
  }

  onRemoteFileUpdated(relPath, editorName) {
    const norm = normalizeRelPath(relPath);
    for (const session of this.sessions.values()) {
      if (session.relPath === norm && session.mode === 'edit') {
        this.emit('sandbox:remote-updated', {
          sessionId: session.sessionId,
          relPath: norm,
          fileName: session.fileName,
          editorName
        });
      }
    }
  }

  async cleanupAll() {
    const ids = [...this.sessions.keys(), ...this.extractedFolderSessions.keys()];
    for (const id of ids) {
      await this.closeSession(id);
    }
  }

  async _ensureVaultSubtreeLocal(relPath, actorUuid, unlockedSet) {
    const norm = normalizeRelPath(relPath);
    if (!norm || typeof this.db.getAllVaultNodes !== 'function') return;
    const prefix = `${norm}/`;
    const allNodes = this.db.getAllVaultNodes();
    const filesToFetch = [];

    for (const n of allNodes) {
      if (!n || !n.rel_path) continue;
      if (n.rel_path !== norm && !n.rel_path.startsWith(prefix)) continue;
      const childAcl = this.meshNetwork.computeEffectiveAcl(n.rel_path, actorUuid, unlockedSet);
      if (!childAcl.canRead) continue;

      if (n.is_dir) {
        try {
          fs.mkdirSync(toWinLongPath(safeJoin(this.vaultPaths.filesDir, n.rel_path)), { recursive: true });
        } catch (_) {}
      } else {
        const diskPath = safeJoin(this.vaultPaths.filesDir, n.rel_path);
        const diskLp = toWinLongPath(diskPath);
        if (!fs.existsSync(diskLp)) {
          filesToFetch.push(n.rel_path);
        }
      }
    }

    if (filesToFetch.length === 0 || typeof this.meshNetwork?.ensureVaultFileAvailable !== 'function') {
      return;
    }

    const concurrency = Math.min(3, filesToFetch.length);
    let cursor = 0;
    const workers = Array.from({ length: concurrency }, async () => {
      while (cursor < filesToFetch.length) {
        const nextRel = filesToFetch[cursor];
        cursor += 1;
        try {
          await this.meshNetwork.ensureVaultFileAvailable(nextRel);
        } catch (_) {}
      }
    });
    await Promise.all(workers);
  }

  async saveCopyToDisk(relPath, destPath, actorUuid, unlockedSet) {
    const actor = this._getActorUuid(actorUuid);
    const rel = normalizeRelPath(relPath);
    if (!rel) {
      return { ok: false, code: 'NOT_FOUND', error: 'Invalid path' };
    }

    const acl = this.meshNetwork.computeEffectiveAcl(rel, actor, unlockedSet);
    if (!acl.canRead) {
      return { ok: false, code: 'LOCKED', blockingAncestor: acl.blockingAncestor };
    }

    const node = this.db.getVaultNode(rel);
    const srcPath = safeJoin(this.vaultPaths.filesDir, rel);
    const srcLp = toWinLongPath(srcPath);

    if (node && !node.is_dir && !fs.existsSync(srcLp)) {
      if (typeof this.meshNetwork?.ensureVaultFileAvailable === 'function') {
        await this.meshNetwork.ensureVaultFileAvailable(rel);
      }
    } else if (node && node.is_dir) {
      fs.mkdirSync(srcLp, { recursive: true });
      await this._ensureVaultSubtreeLocal(rel, actor, unlockedSet);
    }

    if (!fs.existsSync(srcLp)) {
      return { ok: false, code: 'NOT_FOUND', error: 'Source not found in Vault' };
    }

    const stat = fs.statSync(srcLp);
    const destLp = toWinLongPath(destPath);
    if (!stat.isDirectory()) {
      fs.mkdirSync(toWinLongPath(path.dirname(destPath)), { recursive: true });
      fs.copyFileSync(srcLp, destLp);
    } else {
      const copyTree = (curDisk, curRel, targetDisk) => {
        fs.mkdirSync(toWinLongPath(targetDisk), { recursive: true });
        const entries = fs.readdirSync(toWinLongPath(curDisk), { withFileTypes: true });
        for (const ent of entries) {
          const childRel = curRel ? `${curRel}/${ent.name}` : ent.name;
          const childAcl = this.meshNetwork.computeEffectiveAcl(childRel, actor, unlockedSet);
          if (!childAcl.canRead) continue;
          const childSrc = path.join(curDisk, ent.name);
          const childDst = path.join(targetDisk, ent.name);
          if (ent.isDirectory()) {
            copyTree(childSrc, childRel, childDst);
          } else if (ent.isFile()) {
            fs.copyFileSync(toWinLongPath(childSrc), toWinLongPath(childDst));
          }
        }
      };
      copyTree(srcPath, rel, destPath);
    }

    if (typeof this.db.addAuditLog === 'function') {
      this.db.addAuditLog({
        id: crypto.randomUUID(),
        eventType: 'VAULT_EXPORT_COPY',
        actorUuid: actor,
        actorName: this._resolveActorDisplayName(actor),
        targetPath: rel,
        details: JSON.stringify({ isDir: stat.isDirectory() }),
        createdAt: Date.now()
      });
    }

    return { ok: true, destPath };
  }

  _getExistingChildNamesLower(parentRel) {
    const set = new Set();
    const diskDir = safeJoin(this.vaultPaths.filesDir, parentRel);
    if (fs.existsSync(diskDir)) {
      for (const name of fs.readdirSync(diskDir)) {
        set.add(name.toLowerCase());
      }
    }
    const dbChildren = this.db.listVaultChildren(parentRel) || [];
    for (const child of dbChildren) {
      if (child && child.name) {
        set.add(String(child.name).toLowerCase());
      }
    }
    return set;
  }

  _collectOsTreeStats(osPath, acc = { files: 0, folders: 0, bytes: 0 }) {
    try {
      const lp = toWinLongPath(osPath);
      const lstat = fs.lstatSync(lp);
      if (lstat.isSymbolicLink()) return acc;
      if (lstat.isDirectory()) {
        acc.folders += 1;
        const children = fs.readdirSync(lp, { withFileTypes: true });
        for (const ent of children) {
          if (ent.isSymbolicLink()) continue;
          this._collectOsTreeStats(path.join(osPath, ent.name), acc);
        }
      } else if (lstat.isFile()) {
        acc.files += 1;
        acc.bytes += Number(lstat.size || 0);
      }
    } catch (_) {
      // Ignore unreadable entries during pre-scan
    }
    return acc;
  }

  async _importSingleOsPathRecursive(
    osPath,
    parentRel,
    targetName,
    conflictStrategy,
    actorUuid,
    importedList,
    tracker = null,
    unlockedSet = null
  ) {
    const lp = toWinLongPath(osPath);
    let stat;
    try {
      stat = fs.lstatSync(lp);
    } catch (err) {
      if (tracker) tracker.failedFiles.push({ path: osPath, error: err.message });
      return;
    }
    if (stat.isSymbolicLink()) {
      return;
    }

    const targetRel = parentRel ? `${parentRel}/${targetName}` : targetName;

    if (stat.isDirectory()) {
      await this._upsertAndBroadcastFolder(targetRel, actorUuid, unlockedSet);
      importedList.push(targetRel);

      let children = [];
      try {
        children = fs.readdirSync(lp, { withFileTypes: true });
      } catch (err) {
        if (tracker) tracker.failedFiles.push({ path: osPath, error: err.message });
        return;
      }

      const usedLower = new Set();
      for (const ent of children) {
        if (ent.isSymbolicLink()) continue;
        const childOsPath = path.join(osPath, ent.name);
        let safeChildName = sanitizeFileName(ent.name);
        if (usedLower.has(safeChildName.toLowerCase())) {
          safeChildName = makeUniqueName(usedLower, safeChildName, ent.isDirectory());
        }
        usedLower.add(safeChildName.toLowerCase());
        await this._importSingleOsPathRecursive(
          childOsPath,
          targetRel,
          safeChildName,
          conflictStrategy,
          actorUuid,
          importedList,
          tracker,
          unlockedSet
        );
      }
    } else if (stat.isFile()) {
      try {
        if (conflictStrategy === 'overwrite' && typeof this.meshNetwork?.assertNotUnderLiveEdit === 'function') {
          if (fs.existsSync(toWinLongPath(safeJoin(this.vaultPaths.filesDir, targetRel)))) {
            this.meshNetwork.assertNotUnderLiveEdit(targetRel, actorUuid);
          }
        }
        const writeRes = await this._atomicWriteFileToVault(osPath, targetRel);
        await this._upsertAndBroadcastFile(targetRel, {
          sha256: writeRes.sha256,
          size: writeRes.size,
          actorUuid,
          unlockedSet
        });
        importedList.push(targetRel);
        if (tracker) {
          tracker.processedFiles += 1;
          tracker.processedBytes += Number(writeRes.size || stat.size || 0);
          const now = Date.now();
          if (now - tracker.lastEmitAt > 120 || tracker.processedFiles === tracker.totalFiles) {
            tracker.lastEmitAt = now;
            const percent = tracker.totalBytes > 0
              ? Math.min(100, Math.round((tracker.processedBytes / tracker.totalBytes) * 100))
              : (tracker.totalFiles > 0 ? Math.min(100, Math.round((tracker.processedFiles / tracker.totalFiles) * 100)) : 100);
            this.emit('vault:upload-progress', {
              active: true,
              phase: 'importing',
              currentName: targetName,
              processedFiles: tracker.processedFiles,
              totalFiles: tracker.totalFiles,
              processedBytes: tracker.processedBytes,
              totalBytes: tracker.totalBytes,
              percent,
              errorCount: tracker.failedFiles.length
            });
          }
        }
      } catch (err) {
        if (err && (err.code === 'FILE_LOCKED_LIVE_EDIT' || err.code === 'FORBIDDEN' || err.code === 'LOCKED')) {
          throw err;
        }
        if (tracker) {
          tracker.failedFiles.push({ path: osPath, error: err?.message || 'Copy failed' });
        } else {
          throw err;
        }
      }
    }
  }

  async importOsPathsToVault(osPaths, targetParentPath = '', conflictStrategy = 'prompt', actorUuid, unlockedSet) {
    const actor = this._getActorUuid(actorUuid);
    const parentRel = normalizeRelPath(targetParentPath || '');
    const pathsList = Array.isArray(osPaths) ? osPaths.filter(Boolean) : [osPaths].filter(Boolean);

    if (parentRel) {
      const acl = this.meshNetwork.computeEffectiveAcl(parentRel, actor, unlockedSet);
      if (!acl.canWrite) {
        return {
          ok: false,
          code: acl.canRead ? 'FORBIDDEN' : 'LOCKED',
          blockingAncestor: acl.blockingAncestor,
          error: 'No write permission on target folder'
        };
      }
    }

    const validItems = [];
    for (const p of pathsList) {
      const lp = toWinLongPath(p);
      if (fs.existsSync(lp)) {
        const st = fs.lstatSync(lp);
        if (!st.isSymbolicLink()) {
          validItems.push({ osPath: p, name: sanitizeFileName(path.basename(p)), isDir: st.isDirectory() });
        }
      }
    }

    if (validItems.length === 0) {
      return { ok: false, code: 'NOT_FOUND', error: 'No valid source paths provided' };
    }

    const existingLower = this._getExistingChildNamesLower(parentRel);
    const conflicts = [];
    for (const item of validItems) {
      if (existingLower.has(item.name.toLowerCase())) {
        conflicts.push({
          osPath: item.osPath,
          name: item.name,
          existingRelPath: parentRel ? `${parentRel}/${item.name}` : item.name,
          isDir: item.isDir
        });
      }
    }

    if (conflicts.length > 0 && conflictStrategy === 'prompt') {
      return { ok: false, conflict: true, conflicts };
    }

    const treeStats = { files: 0, folders: 0, bytes: 0 };
    for (const item of validItems) {
      this._collectOsTreeStats(item.osPath, treeStats);
    }

    const tracker = {
      processedFiles: 0,
      totalFiles: treeStats.files,
      processedBytes: 0,
      totalBytes: treeStats.bytes,
      failedFiles: [],
      lastEmitAt: 0
    };

    if (treeStats.files > 1 || treeStats.folders > 0 || treeStats.bytes > 1024 * 1024) {
      this.emit('vault:upload-progress', {
        active: true,
        phase: 'importing',
        currentName: validItems[0].name,
        processedFiles: 0,
        totalFiles: tracker.totalFiles,
        processedBytes: 0,
        totalBytes: tracker.totalBytes,
        percent: 0,
        errorCount: 0
      });
    }

    const imported = [];
    for (const item of validItems) {
      let targetName = item.name;
      if (existingLower.has(targetName.toLowerCase())) {
        if (conflictStrategy === 'keep_both') {
          targetName = makeUniqueName(existingLower, item.name, item.isDir);
        }
      }
      existingLower.add(targetName.toLowerCase());
      await this._importSingleOsPathRecursive(
        item.osPath,
        parentRel,
        targetName,
        conflictStrategy,
        actor,
        imported,
        tracker,
        unlockedSet
      );
    }

    if (treeStats.files > 1 || treeStats.folders > 0 || treeStats.bytes > 1024 * 1024) {
      this.emit('vault:upload-progress', {
        active: false,
        phase: tracker.failedFiles.length > 0 && imported.length === 0 ? 'error' : 'done',
        currentName: validItems[validItems.length - 1]?.name || '',
        processedFiles: tracker.processedFiles,
        totalFiles: tracker.totalFiles,
        processedBytes: tracker.processedBytes,
        totalBytes: tracker.totalBytes,
        percent: 100,
        errorCount: tracker.failedFiles.length
      });
    }

    if (typeof this.meshNetwork?.emit === 'function') {
      this.meshNetwork.emit('vault:changed', { parentPath: parentRel, paths: imported });
    }

    if (imported.length === 0 && tracker.failedFiles.length > 0) {
      return {
        ok: false,
        error: tracker.failedFiles[0].error || 'Import failed',
        failedFiles: tracker.failedFiles
      };
    }

    return {
      ok: true,
      imported,
      failedFiles: tracker.failedFiles,
      totalFiles: tracker.totalFiles,
      totalBytes: tracker.totalBytes
    };
  }

  async saveStreamedFileAsChatBlob({ filePath, fileName, mime }) {
    this._ensureVaultDirs();
    const blobId = crypto.randomUUID();
    const originalName = String(fileName || 'file');
    const safeName = sanitizeFileName(originalName);
    const blobDir = path.join(this.vaultPaths.chatBlobsDir, blobId);
    fs.mkdirSync(toWinLongPath(blobDir), { recursive: true });
    const destFile = path.join(blobDir, safeName);
    const destLp = toWinLongPath(destFile);
    fs.copyFileSync(toWinLongPath(filePath), destLp);
    if (safeName.toLowerCase().endsWith('.zip')) {
      try { normalizeLegacyZipUtf8IfNeeded(destFile); } catch (_) {}
    }
    const { sha256, size } = await computeFileDigest(destLp);
    return {
      blobId,
      fileName: safeName,
      originalName,
      size,
      mime: mime || guessMime(safeName),
      sha256,
      isFolder: false,
      entryCount: 1,
      totalSize: size
    };
  }

  async saveBufferAsChatBlob({ buffer, fileName, mime }) {
    this._ensureVaultDirs();
    const blobId = crypto.randomUUID();
    const originalName = String(fileName || 'file');
    const safeName = sanitizeFileName(originalName);
    const blobDir = path.join(this.vaultPaths.chatBlobsDir, blobId);
    fs.mkdirSync(toWinLongPath(blobDir), { recursive: true });
    const destFile = path.join(blobDir, safeName);
    const destLp = toWinLongPath(destFile);
    fs.writeFileSync(destLp, buffer);
    let sha256;
    let size = buffer.length;
    if (safeName.toLowerCase().endsWith('.zip')) {
      let didNorm = false;
      try { didNorm = Boolean(normalizeLegacyZipUtf8IfNeeded(destFile)?.normalized); } catch (_) {}
      if (didNorm) {
        const refreshed = await computeFileDigest(destLp);
        sha256 = refreshed.sha256;
        size = refreshed.size;
      } else {
        sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
      }
    } else {
      sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    }
    return {
      blobId,
      fileName: safeName,
      originalName,
      size,
      mime: mime || guessMime(safeName),
      sha256,
      isFolder: false,
      entryCount: 1,
      totalSize: size
    };
  }

  async prepareDirectChatAttachment(osPath) {
    this._ensureVaultDirs();
    const osLp = toWinLongPath(osPath);
    if (!osPath || !fs.existsSync(osLp)) {
      throw new Error(`Attachment source does not exist: ${osPath}`);
    }
    const stat = fs.statSync(osLp);
    const blobId = crypto.randomUUID();
    const originalName = path.basename(osPath);
    const safeName = sanitizeFileName(originalName);
    const blobDir = path.join(this.vaultPaths.chatBlobsDir, blobId);
    fs.mkdirSync(toWinLongPath(blobDir), { recursive: true });

    if (!stat.isDirectory()) {
      const destFile = path.join(blobDir, safeName);
      const destLp = toWinLongPath(destFile);
      fs.copyFileSync(osLp, destLp);
      if (safeName.toLowerCase().endsWith('.zip')) {
        try { normalizeLegacyZipUtf8IfNeeded(destFile); } catch (_) {}
      }
      const { sha256, size } = await computeFileDigest(destLp);
      return {
        blobId,
        fileName: safeName,
        originalName,
        size,
        mime: guessMime(safeName),
        sha256,
        isFolder: false,
        entryCount: 1,
        totalSize: size
      };
    }

    const zipName = `${safeName}.zip`;
    const zipPath = path.join(blobDir, zipName);
    const { entryCount, totalSize } = await zipDirectoryFast(osPath, zipPath);
    const { sha256, size } = await computeFileDigest(toWinLongPath(zipPath));
    return {
      blobId,
      fileName: zipName,
      originalName,
      size,
      mime: 'application/zip',
      sha256,
      isFolder: true,
      entryCount,
      totalSize
    };
  }

  async prepareIndependentVaultCopyForChat(relPath, actorUuid, unlockedSet) {
    this._ensureVaultDirs();
    const actor = this._getActorUuid(actorUuid);
    const rel = normalizeRelPath(relPath);
    if (!rel) {
      return { ok: false, code: 'NOT_FOUND', error: 'Invalid vault path' };
    }

    const acl = this.meshNetwork.computeEffectiveAcl(rel, actor, unlockedSet);
    if (!acl.canRead) {
      return { ok: false, code: 'LOCKED', blockingAncestor: acl.blockingAncestor };
    }

    const node = this.db.getVaultNode(rel);
    const srcPath = safeJoin(this.vaultPaths.filesDir, rel);
    const srcLp = toWinLongPath(srcPath);
    if (node && !node.is_dir && !fs.existsSync(srcLp)) {
      if (typeof this.meshNetwork?.ensureVaultFileAvailable === 'function') {
        await this.meshNetwork.ensureVaultFileAvailable(rel);
      }
    } else if (node && node.is_dir) {
      fs.mkdirSync(srcLp, { recursive: true });
      await this._ensureVaultSubtreeLocal(rel, actor, unlockedSet);
    }
    if (!fs.existsSync(srcLp)) {
      return { ok: false, code: 'NOT_FOUND', error: 'Vault item not found on disk' };
    }

    const stat = fs.statSync(srcLp);
    if (!stat.isDirectory()) {
      const meta = await this.prepareDirectChatAttachment(srcPath);
      return { ok: true, ...meta };
    }

    const blobId = crypto.randomUUID();
    const originalName = path.basename(srcPath);
    const safeName = sanitizeFileName(originalName);
    const blobDir = path.join(this.vaultPaths.chatBlobsDir, blobId);
    fs.mkdirSync(toWinLongPath(blobDir), { recursive: true });
    const zipName = `${safeName}.zip`;
    const zipPath = path.join(blobDir, zipName);

    const { entryCount, totalSize } = await zipDirectoryFast(srcPath, zipPath, (childSubRel) => {
      const childFullRel = `${rel}/${childSubRel}`;
      const childAcl = this.meshNetwork.computeEffectiveAcl(childFullRel, actor, unlockedSet);
      return childAcl.canRead;
    });
    const { sha256, size } = await computeFileDigest(toWinLongPath(zipPath));

    return {
      ok: true,
      blobId,
      fileName: zipName,
      originalName,
      size,
      mime: 'application/zip',
      sha256,
      isFolder: true,
      entryCount,
      totalSize
    };
  }

  async _ensureBlobLocal(attachment) {
    if (!attachment || !attachment.blobId || !attachment.fileName) {
      throw new Error('Invalid attachment metadata');
    }
    if (typeof this.meshNetwork?.ensureChatBlobAvailable === 'function') {
      await this.meshNetwork.ensureChatBlobAvailable(attachment.blobId, attachment.fileName);
    }
    const blobDir = safeJoin(this.vaultPaths.chatBlobsDir, attachment.blobId);
    const blobFile = safeJoin(blobDir, attachment.fileName);
    if (!fs.existsSync(blobFile)) {
      throw new Error('Chat attachment blob not available locally');
    }
    return blobFile;
  }

  async openChatAttachment(attachment) {
    const blobFile = await this._ensureBlobLocal(attachment);
    const tempDir = path.join(os.tmpdir(), 'wm_' + crypto.randomBytes(3).toString('hex'));
    fs.mkdirSync(tempDir, { recursive: true });

    if (!attachment.isFolder) {
      const targetName = sanitizeFileName(attachment.originalName || attachment.fileName);
      const tempFile = path.join(tempDir, targetName);
      fs.copyFileSync(blobFile, tempFile);
      await this.openPathFn(tempFile);
      return { ok: true, isFolder: false, fileName: targetName, tempDir };
    }

    const entries = extractZipSafe(blobFile, tempDir);
    const sessionId = crypto.randomUUID();
    const rootName = sanitizeFileName(
      attachment.originalName || String(attachment.fileName).replace(/\.zip$/i, '')
    );
    this.extractedFolderSessions.set(sessionId, {
      sessionId,
      tempDir,
      rootName,
      entries
    });

    return {
      ok: true,
      isFolder: true,
      sessionId,
      rootName,
      entries,
      tempDir
    };
  }

  async openExtractedFolderEntry(sessionId, entryRelPath) {
    const extSession = this.extractedFolderSessions.get(sessionId);
    if (!extSession) {
      return { ok: false, error: 'Folder preview session not found' };
    }
    const norm = normalizeRelPath(entryRelPath);
    if (!norm) {
      return { ok: false, error: 'Invalid entry path' };
    }
    const targetFile = safeJoin(extSession.tempDir, norm);
    if (!fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
      return { ok: false, error: 'File not found in extracted archive' };
    }
    await this.openPathFn(targetFile);
    return { ok: true, fileName: path.basename(targetFile), tempDir: extSession.tempDir };
  }

  async saveChatAttachmentToDisk(attachment, targetPath) {
    const blobFile = await this._ensureBlobLocal(attachment);
    if (!attachment.isFolder) {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.copyFileSync(blobFile, targetPath);
      return { ok: true, targetPath };
    }
    extractZipSafe(blobFile, targetPath);
    return { ok: true, targetPath };
  }

  async saveChatAttachmentToVault(attachment, targetVaultFolder = '', conflictStrategy = 'prompt', actorUuid, unlockedSet) {
    const actor = this._getActorUuid(actorUuid);
    const parentRel = normalizeRelPath(targetVaultFolder || '');

    if (parentRel) {
      const acl = this.meshNetwork.computeEffectiveAcl(parentRel, actor, unlockedSet);
      if (!acl.canWrite) {
        return {
          ok: false,
          code: acl.canRead ? 'FORBIDDEN' : 'LOCKED',
          blockingAncestor: acl.blockingAncestor,
          error: 'No write permission on target Vault folder'
        };
      }
    }

    const blobFile = await this._ensureBlobLocal(attachment);
    const isFolder = Boolean(attachment.isFolder);
    let desiredName = sanitizeFileName(attachment.originalName || attachment.fileName);
    if (isFolder && desiredName.toLowerCase().endsWith('.zip') && !attachment.originalName) {
      desiredName = desiredName.slice(0, -4) || 'Folder';
    }

    const existingLower = this._getExistingChildNamesLower(parentRel);
    const hasCollision = existingLower.has(desiredName.toLowerCase());
    if (hasCollision && conflictStrategy === 'prompt') {
      return {
        ok: false,
        conflict: true,
        conflicts: [
          {
            name: desiredName,
            existingRelPath: parentRel ? `${parentRel}/${desiredName}` : desiredName,
            isDir: isFolder
          }
        ]
      };
    }

    const finalName = (hasCollision && conflictStrategy === 'keep_both')
      ? makeUniqueName(existingLower, desiredName, isFolder)
      : desiredName;
    const targetRel = parentRel ? `${parentRel}/${finalName}` : finalName;

    if (!isFolder) {
      if (conflictStrategy === 'overwrite' && typeof this.meshNetwork?.assertNotUnderLiveEdit === 'function') {
        if (fs.existsSync(safeJoin(this.vaultPaths.filesDir, targetRel))) {
          this.meshNetwork.assertNotUnderLiveEdit(targetRel, actor);
        }
      }
      const writeRes = await this._atomicWriteFileToVault(blobFile, targetRel);
      await this._upsertAndBroadcastFile(targetRel, {
        sha256: writeRes.sha256,
        size: writeRes.size,
        actorUuid: actor
      });

      if (typeof this.meshNetwork?.emit === 'function') {
        this.meshNetwork.emit('vault:changed', { parentPath: parentRel, paths: [targetRel] });
      }
      return { ok: true, relPath: targetRel };
    }

    // Extract folder zip safely into temp dir, then import into Vault
    const tempExtractDir = path.join(os.tmpdir(), 'wm_imp_' + crypto.randomBytes(3).toString('hex'));
    const imported = [];
    try {
      extractZipSafe(blobFile, tempExtractDir);
      await this._importSingleOsPathRecursive(tempExtractDir, parentRel, finalName, conflictStrategy, actor, imported);
    } finally {
      removeDirSafe(tempExtractDir);
    }

    if (typeof this.meshNetwork?.emit === 'function') {
      this.meshNetwork.emit('vault:changed', { parentPath: parentRel, paths: imported });
    }
    return { ok: true, relPath: targetRel, imported };
  }

  async getFilePreviewData(relPath, actorUuid, unlockedSet) {
    const actor = this._getActorUuid(actorUuid);
    const rel = normalizeRelPath(relPath);
    if (!rel) {
      return { ok: false, code: 'NOT_FOUND', error: 'Invalid path' };
    }

    const acl = this.meshNetwork.computeEffectiveAcl(rel, actor, unlockedSet);
    if (!acl.canRead) {
      return { ok: false, code: 'LOCKED', blockingAncestor: acl.blockingAncestor, effectiveAcl: acl };
    }

    const node = this.db.getVaultNode(rel);
    if (!node || node.is_deleted) {
      return { ok: false, code: 'NOT_FOUND', error: 'Item not found' };
    }

    const sanitizedNode = sanitizeNodeForPublic(node);
    if (node.is_dir) {
      const stats = typeof this.db.getVaultSubtreeStats === 'function'
        ? this.db.getVaultSubtreeStats(rel)
        : { totalSize: 0, fileCount: 0, folderCount: 0 };
      return {
        ok: true,
        kind: 'folder',
        mime: 'inode/directory',
        size: stats.totalSize,
        totalSize: stats.totalSize,
        fileCount: stats.fileCount,
        folderCount: stats.folderCount,
        node: {
          ...sanitizedNode,
          subtreeSize: stats.totalSize,
          fileCount: stats.fileCount,
          folderCount: stats.folderCount
        },
        effectiveAcl: acl
      };
    }

    const filePath = safeJoin(this.vaultPaths.filesDir, rel);
    const fileLp = toWinLongPath(filePath);
    if (!fs.existsSync(fileLp) && typeof this.meshNetwork?.ensureVaultFileAvailable === 'function') {
      await this.meshNetwork.ensureVaultFileAvailable(rel);
    }
    if (!fs.existsSync(fileLp)) {
      return { ok: false, code: 'NOT_FOUND', error: 'File still syncing or missing from disk' };
    }

    const stat = fs.statSync(fileLp);
    const mime = node.mime || guessMime(node.name);
    let kind = getPreviewKind(mime, node.name);

    let dataUrl;
    let text;
    let truncated = false;

    if (kind === 'image') {
      if (stat.size <= 15 * 1024 * 1024) {
        dataUrl = `data:${mime};base64,${fs.readFileSync(fileLp).toString('base64')}`;
      } else {
        kind = 'unsupported';
      }
    } else if (kind === 'pdf') {
      if (stat.size <= 25 * 1024 * 1024) {
        dataUrl = `data:application/pdf;base64,${fs.readFileSync(fileLp).toString('base64')}`;
      } else {
        kind = 'unsupported';
      }
    } else if (kind === 'text') {
      const maxBytes = 512 * 1024;
      if (stat.size <= maxBytes) {
        text = fs.readFileSync(fileLp, 'utf8');
      } else {
        const fd = fs.openSync(fileLp, 'r');
        try {
          const buf = Buffer.alloc(maxBytes);
          const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
          text = buf.slice(0, bytesRead).toString('utf8');
          truncated = true;
        } finally {
          fs.closeSync(fd);
        }
      }
    } else if (kind === 'audio' || kind === 'video') {
      if (stat.size <= 35 * 1024 * 1024) {
        dataUrl = `data:${mime};base64,${fs.readFileSync(fileLp).toString('base64')}`;
      } else {
        kind = 'unsupported';
      }
    }

    return {
      ok: true,
      kind,
      dataUrl,
      text,
      truncated,
      mime,
      size: stat.size,
      node: sanitizedNode,
      effectiveAcl: acl
    };
  }
}

module.exports = {
  SandboxManager,
  guessMime,
  getPreviewKind,
  sanitizeFileName,
  normalizeRelPath,
  safeJoin,
  toWinLongPath,
  sanitizeNodeForPublic,
  createUtf8ZipArchive,
  decodeZipEntryName,
  normalizeLegacyZipUtf8IfNeeded,
  zipDirectoryFast,
  extractZipSafe
};
