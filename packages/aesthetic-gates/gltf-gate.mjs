#!/usr/bin/env node
// A 档确定性 glTF 2.0 / GLB 合法性门禁（MIT，零 GPL）。
// 若 PATH 可见 KhronosGroup/glTF-Validator（Apache-2.0 `gltf_validator`）则自动调用并合并结果；
// 同时始终运行内置严格 GLB 二进制头/chunk framing 与 glTF 2.0 JSON 不变量校验器，确保任意环境零假绿。
// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 北冥引擎 Beiming Engine

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const EXIT_OK = 0;
const EXIT_FAIL = 4;
const EXIT_USAGE = 2;
const MAX_EXTERNAL_BUFFER_BYTES = 256 * 1024 * 1024; // 256 MiB

const GLB_MAGIC = 0x46546c67; // "glTF"
const CHUNK_JSON = 0x4e4f534a; // "JSON"
const CHUNK_BIN = 0x004e4942; // "BIN\0"

const COMPONENT_SIZES = Object.freeze({
  5120: 1, // BYTE
  5121: 1, // UNSIGNED_BYTE
  5122: 2, // SHORT
  5123: 2, // UNSIGNED_SHORT
  5125: 4, // UNSIGNED_INT
  5126: 4, // FLOAT
});

const ACCESSOR_TYPE_COUNTS = Object.freeze({
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
});

const VALID_BUFFER_VIEW_TARGETS = new Set([34962, 34963]); // ARRAY_BUFFER, ELEMENT_ARRAY_BUFFER
const VALID_INDEX_COMPONENTS = new Set([5121, 5123, 5125]);

export function detectGltfValidator() {
  const r = spawnSync('gltf_validator', ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  if (r.error && r.error.code === 'ENOENT') {
    return { available: false, binary: null, version: null };
  }
  const text = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
  const firstLine = text.split(/\r?\n/)[0] || '';
  return { available: !r.error, binary: 'gltf_validator', version: firstLine || null };
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function validateExternalBufferUri(uri, kind = 'buffer') {
  const upper = kind.toUpperCase();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(uri)) return { ok: false, code: `UNSAFE_${upper}_URI`, message: `disallowed URI scheme in external ${kind} uri: ${uri.slice(0, 64)}` };
  let decoded;
  try { decoded = decodeURIComponent(uri); } catch { return { ok: false, code: `INVALID_${upper}_URI`, message: `${kind} uri contains invalid percent-encoding` }; }
  if (decoded.includes('\0')) return { ok: false, code: `UNSAFE_${upper}_URI`, message: `${kind} uri contains null byte` };
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded)) return { ok: false, code: `UNSAFE_${upper}_URI`, message: `disallowed URI scheme in decoded ${kind} uri: ${decoded.slice(0, 64)}` };
  if (path.isAbsolute(uri) || path.isAbsolute(decoded) || decoded.startsWith('/') || decoded.startsWith('\\') || /^[a-zA-Z]:[\\/]/.test(decoded)) {
    return { ok: false, code: `UNSAFE_${upper}_URI`, message: `absolute path is not allowed in external ${kind} uri: ${uri.slice(0, 64)}` };
  }
  if (decoded.split(/[\\/]+/).includes('..')) return { ok: false, code: `UNSAFE_${upper}_URI`, message: `path traversal ("..") is not allowed in external ${kind} uri: ${uri.slice(0, 64)}` };
  return { ok: true, decoded };
}

// 统一校验外部 buffer/image URI 的词法边界与 realpath 目录约束（SSOT），返回安全绝对路径或 null。
function resolveSafeExternalUri(uri, kind, baseDir, ptr, pushErr) {
  const upper = kind.toUpperCase();
  const uriCheck = validateExternalBufferUri(uri, kind);
  if (!uriCheck.ok) { pushErr(uriCheck.code, `${ptr}/uri`, uriCheck.message); return null; }
  if (!baseDir) return null;
  const resolved = path.resolve(baseDir, uriCheck.decoded);
  let realBase, realResolved;
  try {
    realBase = fs.realpathSync(baseDir);
    realResolved = fs.realpathSync(resolved);
  } catch {
    let isSymlink = false;
    try { isSymlink = fs.lstatSync(resolved).isSymbolicLink(); } catch { /* not a symlink */ }
    pushErr(isSymlink ? `UNSAFE_${upper}_URI` : `MISSING_EXTERNAL_${upper}`, `${ptr}/uri`, isSymlink ? `external ${kind} symlink target is missing or unreadable: ${uri}` : `referenced ${kind} file does not exist: ${uri}`);
    return null;
  }
  const basePrefix = realBase.endsWith(path.sep) ? realBase : realBase + path.sep;
  if (realResolved === realBase || !realResolved.startsWith(basePrefix)) {
    pushErr(`UNSAFE_${upper}_URI`, `${ptr}/uri`, `external ${kind} path escapes base directory: ${uri}`);
    return null;
  }
  return realResolved;
}

const BASE64_PAYLOAD_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function decodeDataUriLength(uri) {
  const m = /^data:[^;,]*;base64,([A-Za-z0-9+/=\s]*)$/i.exec(uri);
  if (!m) return null;
  const payload = m[1].replace(/\s+/g, '');
  if (!payload.length || payload.length % 4 !== 0 || !BASE64_PAYLOAD_RE.test(payload)) return null;
  try { return Buffer.from(payload, 'base64').byteLength; } catch { return null; }
}

function validateJsonInvariants(gltf, { binChunkLength = null, baseDir = null } = {}) {
  const errors = [];
  const warnings = [];
  const pushErr = (code, pointer, message) => errors.push({ code, pointer, message, source: 'builtin' });

  if (!isPlainObject(gltf)) {
    pushErr('INVALID_ROOT', '/', 'glTF root document must be a JSON object');
    return { errors, warnings };
  }

  // asset.version is strictly required and must equal "2.0"
  if (!isPlainObject(gltf.asset)) {
    pushErr('MISSING_ASSET', '/asset', 'required top-level "asset" object is missing');
  } else if (typeof gltf.asset.version !== 'string') {
    pushErr('MISSING_ASSET_VERSION', '/asset/version', 'required "asset.version" string is missing');
  } else if (gltf.asset.version !== '2.0') {
    pushErr('UNSUPPORTED_ASSET_VERSION', '/asset/version', `expected asset.version "2.0", got "${gltf.asset.version}"`);
  }

  // buffers
  const buffers = [];
  if (gltf.buffers !== undefined) {
    if (!Array.isArray(gltf.buffers)) {
      pushErr('INVALID_BUFFERS', '/buffers', '"buffers" must be an array');
    } else {
      for (let i = 0; i < gltf.buffers.length; i++) {
        const b = gltf.buffers[i];
        const ptr = `/buffers/${i}`;
        if (!isPlainObject(b)) {
          pushErr('INVALID_BUFFER', ptr, 'buffer entry must be an object');
          buffers.push(null);
          continue;
        }
        if (!Number.isSafeInteger(b.byteLength) || b.byteLength < 1) {
          pushErr('INVALID_BUFFER_BYTE_LENGTH', `${ptr}/byteLength`, `buffer byteLength must be a positive integer, got ${JSON.stringify(b.byteLength)}`);
        }
        if (b.uri !== undefined) {
          if (typeof b.uri !== 'string' || !b.uri.length) {
            pushErr('INVALID_BUFFER_URI', `${ptr}/uri`, 'buffer uri must be a non-empty string');
          } else if (/^data:/i.test(b.uri)) {
            const actualLen = decodeDataUriLength(b.uri);
            if (actualLen === null) {
              pushErr('INVALID_DATA_URI', `${ptr}/uri`, 'buffer data URI is not valid base64');
            } else if (Number.isSafeInteger(b.byteLength) && actualLen < b.byteLength) {
              pushErr('BUFFER_DATA_TRUNCATED', `${ptr}/byteLength`, `data URI decodes to ${actualLen} bytes, less than declared byteLength ${b.byteLength}`);
            }
          } else {
            const realResolved = resolveSafeExternalUri(b.uri, 'buffer', baseDir, ptr, pushErr);
            if (realResolved !== null) {
              let fd = null;
              try {
                const st = fs.statSync(realResolved);
                if (!st.isFile()) {
                  pushErr('INVALID_EXTERNAL_BUFFER', `${ptr}/uri`, `referenced buffer path is not a regular file: ${b.uri}`);
                } else {
                  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0);
                  fd = fs.openSync(realResolved, flags);
                  const fst = fs.fstatSync(fd);
                  if (!fst.isFile()) {
                    pushErr('INVALID_EXTERNAL_BUFFER', `${ptr}/uri`, `referenced buffer path is not a regular file: ${b.uri}`);
                  } else if (fst.size > MAX_EXTERNAL_BUFFER_BYTES) {
                    pushErr('BUFFER_FILE_TOO_LARGE', `${ptr}/byteLength`, `buffer file size (${fst.size}) exceeds max allowed (${MAX_EXTERNAL_BUFFER_BYTES})`);
                  } else if (Number.isSafeInteger(b.byteLength) && fst.size < b.byteLength) {
                    pushErr('BUFFER_FILE_TRUNCATED', `${ptr}/byteLength`, `buffer file size (${fst.size}) is smaller than declared byteLength (${b.byteLength})`);
                  }
                }
              } catch (err) {
                pushErr('MISSING_EXTERNAL_BUFFER', `${ptr}/uri`, `failed to inspect buffer file: ${err.message}`);
              } finally {
                if (fd !== null) fs.closeSync(fd);
              }
            }
          }
        } else if (i === 0 && binChunkLength !== null) {
          if (Number.isSafeInteger(b.byteLength) && b.byteLength > binChunkLength) {
            pushErr('GLB_BUFFER_OVERFLOW', `${ptr}/byteLength`, `buffer[0].byteLength (${b.byteLength}) exceeds GLB BIN chunk length (${binChunkLength})`);
          }
        } else {
          pushErr('MISSING_BUFFER_URI', `${ptr}/uri`, i >= 1 && binChunkLength !== null ? `GLB buffer[${i}] must declare a "uri" (only buffer[0] may omit uri)` : 'non-GLB buffer must declare a "uri"');
        }
        buffers.push(b);
      }
    }
  }

  // bufferViews
  const bufferViews = [];
  if (gltf.bufferViews !== undefined) {
    if (!Array.isArray(gltf.bufferViews)) {
      pushErr('INVALID_BUFFER_VIEWS', '/bufferViews', '"bufferViews" must be an array');
    } else {
      for (let i = 0; i < gltf.bufferViews.length; i++) {
        const bv = gltf.bufferViews[i];
        const ptr = `/bufferViews/${i}`;
        if (!isPlainObject(bv)) {
          pushErr('INVALID_BUFFER_VIEW', ptr, 'bufferView entry must be an object');
          bufferViews.push(null);
          continue;
        }
        if (!Number.isSafeInteger(bv.buffer) || bv.buffer < 0 || bv.buffer >= buffers.length || !buffers[bv.buffer]) {
          pushErr('BUFFER_VIEW_BAD_BUFFER', `${ptr}/buffer`, `bufferView references invalid buffer index ${JSON.stringify(bv.buffer)}`);
        }
        if (!Number.isSafeInteger(bv.byteLength) || bv.byteLength < 1) {
          pushErr('BUFFER_VIEW_BAD_LENGTH', `${ptr}/byteLength`, `bufferView byteLength must be a positive integer, got ${JSON.stringify(bv.byteLength)}`);
        }
        const offset = bv.byteOffset === undefined ? 0 : bv.byteOffset;
        if (!Number.isSafeInteger(offset) || offset < 0) {
          pushErr('BUFFER_VIEW_BAD_OFFSET', `${ptr}/byteOffset`, `bufferView byteOffset must be a non-negative integer, got ${JSON.stringify(bv.byteOffset)}`);
        } else if (
          Number.isSafeInteger(bv.buffer) && buffers[bv.buffer] &&
          Number.isSafeInteger(buffers[bv.buffer].byteLength) &&
          Number.isSafeInteger(bv.byteLength) && bv.byteLength > 0 &&
          offset + bv.byteLength > buffers[bv.buffer].byteLength
        ) {
          pushErr(
            'BUFFER_VIEW_OUT_OF_BOUNDS',
            ptr,
            `bufferView [${offset}, ${offset + bv.byteLength}) exceeds buffer[${bv.buffer}].byteLength (${buffers[bv.buffer].byteLength})`,
          );
        }
        if (bv.byteStride !== undefined) {
          if (!Number.isSafeInteger(bv.byteStride) || bv.byteStride < 4 || bv.byteStride > 252 || bv.byteStride % 4 !== 0) {
            pushErr('BUFFER_VIEW_BAD_STRIDE', `${ptr}/byteStride`, `bufferView byteStride must be a multiple of 4 in [4, 252], got ${JSON.stringify(bv.byteStride)}`);
          }
        }
        if (bv.target !== undefined && !VALID_BUFFER_VIEW_TARGETS.has(bv.target)) {
          pushErr('BUFFER_VIEW_BAD_TARGET', `${ptr}/target`, `unsupported bufferView target ${JSON.stringify(bv.target)}`);
        }
        bufferViews.push(bv);
      }
    }
  }

  // accessors
  const accessors = [];
  if (gltf.accessors !== undefined) {
    if (!Array.isArray(gltf.accessors)) {
      pushErr('INVALID_ACCESSORS', '/accessors', '"accessors" must be an array');
    } else {
      for (let i = 0; i < gltf.accessors.length; i++) {
        const acc = gltf.accessors[i];
        const ptr = `/accessors/${i}`;
        if (!isPlainObject(acc)) {
          pushErr('INVALID_ACCESSOR', ptr, 'accessor entry must be an object');
          accessors.push(null);
          continue;
        }
        const compSize = COMPONENT_SIZES[acc.componentType];
        if (!compSize) {
          pushErr('ACCESSOR_BAD_COMPONENT_TYPE', `${ptr}/componentType`, `invalid accessor componentType ${JSON.stringify(acc.componentType)}`);
        }
        const typeCount = ACCESSOR_TYPE_COUNTS[acc.type];
        if (!typeCount) {
          pushErr('ACCESSOR_BAD_TYPE', `${ptr}/type`, `invalid accessor type ${JSON.stringify(acc.type)}`);
        }
        if (!Number.isSafeInteger(acc.count) || acc.count < 1) {
          pushErr('ACCESSOR_BAD_COUNT', `${ptr}/count`, `accessor count must be a positive integer, got ${JSON.stringify(acc.count)}`);
        }
        if (acc.min !== undefined && (!Array.isArray(acc.min) || (typeCount && acc.min.length !== typeCount))) {
          pushErr('ACCESSOR_BAD_MIN', `${ptr}/min`, `accessor min must be an array of length ${typeCount ?? '?'}`);
        }
        if (acc.max !== undefined && (!Array.isArray(acc.max) || (typeCount && acc.max.length !== typeCount))) {
          pushErr('ACCESSOR_BAD_MAX', `${ptr}/max`, `accessor max must be an array of length ${typeCount ?? '?'}`);
        }
        if (acc.bufferView !== undefined) {
          if (!Number.isSafeInteger(acc.bufferView) || acc.bufferView < 0 || acc.bufferView >= bufferViews.length || !bufferViews[acc.bufferView]) {
            pushErr('ACCESSOR_BAD_BUFFER_VIEW', `${ptr}/bufferView`, `accessor references invalid bufferView index ${JSON.stringify(acc.bufferView)}`);
          } else {
            const bv = bufferViews[acc.bufferView];
            const offset = acc.byteOffset === undefined ? 0 : acc.byteOffset;
            if (!Number.isSafeInteger(offset) || offset < 0) {
              pushErr('ACCESSOR_BAD_OFFSET', `${ptr}/byteOffset`, `accessor byteOffset must be a non-negative integer, got ${JSON.stringify(acc.byteOffset)}`);
            } else if (compSize && typeCount && Number.isSafeInteger(acc.count) && acc.count > 0 && Number.isSafeInteger(bv.byteLength)) {
              if (offset % compSize !== 0) {
                pushErr('ACCESSOR_UNALIGNED_OFFSET', `${ptr}/byteOffset`, `accessor byteOffset (${offset}) is not aligned to component size (${compSize})`);
              }
              const elemBytes = compSize * typeCount;
              const stride = bv.byteStride || elemBytes;
              if (stride < elemBytes) {
                pushErr('ACCESSOR_STRIDE_TOO_SMALL', `${ptr}/bufferView`, `bufferView byteStride (${stride}) is smaller than element size (${elemBytes})`);
              }
              const required = offset + (acc.count - 1) * stride + elemBytes;
              if (required > bv.byteLength) {
                pushErr('ACCESSOR_OUT_OF_BOUNDS', ptr, `accessor requires ${required} bytes, exceeding bufferView[${acc.bufferView}].byteLength (${bv.byteLength})`);
              }
            }
          }
        }
        accessors.push(acc);
      }
    }
  }

  // meshes & primitives
  if (gltf.meshes !== undefined) {
    if (!Array.isArray(gltf.meshes)) {
      pushErr('INVALID_MESHES', '/meshes', '"meshes" must be an array');
    } else {
      for (let m = 0; m < gltf.meshes.length; m++) {
        const mesh = gltf.meshes[m];
        const mPtr = `/meshes/${m}`;
        if (!isPlainObject(mesh) || !Array.isArray(mesh.primitives) || mesh.primitives.length === 0) {
          pushErr('INVALID_MESH_PRIMITIVES', `${mPtr}/primitives`, 'mesh must contain a non-empty primitives array');
          continue;
        }
        for (let p = 0; p < mesh.primitives.length; p++) {
          const prim = mesh.primitives[p];
          const pPtr = `${mPtr}/primitives/${p}`;
          if (!isPlainObject(prim) || !isPlainObject(prim.attributes)) {
            pushErr('MISSING_PRIMITIVE_ATTRIBUTES', `${pPtr}/attributes`, 'primitive must define an attributes object');
            continue;
          }
          if (prim.attributes.POSITION === undefined) {
            pushErr('MISSING_POSITION_ATTRIBUTE', `${pPtr}/attributes/POSITION`, 'primitive is missing required POSITION attribute');
          }
          for (const [attrName, accIdx] of Object.entries(prim.attributes)) {
            if (!Number.isSafeInteger(accIdx) || accIdx < 0 || accIdx >= accessors.length || !accessors[accIdx]) {
              pushErr('BAD_ATTRIBUTE_ACCESSOR', `${pPtr}/attributes/${attrName}`, `attribute ${attrName} references invalid accessor ${JSON.stringify(accIdx)}`);
            }
          }
          if (prim.indices !== undefined) {
            if (!Number.isSafeInteger(prim.indices) || prim.indices < 0 || prim.indices >= accessors.length || !accessors[prim.indices]) {
              pushErr('BAD_INDICES_ACCESSOR', `${pPtr}/indices`, `indices references invalid accessor ${JSON.stringify(prim.indices)}`);
            } else {
              const idxAcc = accessors[prim.indices];
              if (idxAcc.type !== 'SCALAR' || !VALID_INDEX_COMPONENTS.has(idxAcc.componentType)) {
                pushErr('INVALID_INDICES_FORMAT', `${pPtr}/indices`, `indices accessor must be SCALAR unsigned integer, got ${idxAcc.type}/${idxAcc.componentType}`);
              }
            }
          }
        }
      }
    }
  }

  // images（复用外部 URI 安全边界，防越界路径/协议/目录外 symlink 传给外部 gltf_validator --validate-resources）
  if (gltf.images !== undefined) {
    if (!Array.isArray(gltf.images)) {
      pushErr('INVALID_IMAGES', '/images', '"images" must be an array');
    } else {
      for (let i = 0; i < gltf.images.length; i++) {
        const img = gltf.images[i];
        const ptr = `/images/${i}`;
        if (!isPlainObject(img)) { pushErr('INVALID_IMAGE', ptr, 'image entry must be an object'); continue; }
        if (img.uri === undefined) continue;
        if (typeof img.uri !== 'string' || !img.uri.length) pushErr('INVALID_IMAGE_URI', `${ptr}/uri`, 'image uri must be a non-empty string');
        else if (/^data:/i.test(img.uri)) {
          if (decodeDataUriLength(img.uri) === null) pushErr('INVALID_DATA_URI', `${ptr}/uri`, 'image data URI is not valid base64');
        } else {
          const realResolved = resolveSafeExternalUri(img.uri, 'image', baseDir, ptr, pushErr);
          if (realResolved !== null) {
            try { if (!fs.statSync(realResolved).isFile()) pushErr('INVALID_EXTERNAL_IMAGE', `${ptr}/uri`, `referenced image path is not a regular file: ${img.uri}`); }
            catch (err) { pushErr('MISSING_EXTERNAL_IMAGE', `${ptr}/uri`, `failed to inspect image file: ${err.message}`); }
          }
        }
      }
    }
  }

  return { errors, warnings };
}

function parseGlbBuffer(buf) {
  const errors = [];
  const pushErr = (code, pointer, message) => errors.push({ code, pointer, message, source: 'builtin-glb' });

  if (buf.byteLength < 12) {
    pushErr('GLB_HEADER_TRUNCATED', '/', `GLB buffer length (${buf.byteLength}) is smaller than 12-byte header`);
    return { errors, gltf: null, binChunkLength: null };
  }
  const magic = buf.readUInt32LE(0);
  if (magic !== GLB_MAGIC) {
    pushErr('GLB_BAD_MAGIC', '/', `invalid GLB magic 0x${magic.toString(16)}, expected 0x${GLB_MAGIC.toString(16)}`);
    return { errors, gltf: null, binChunkLength: null };
  }
  const version = buf.readUInt32LE(4);
  if (version !== 2) {
    pushErr('GLB_BAD_VERSION', '/', `unsupported GLB version ${version}, expected 2`);
    return { errors, gltf: null, binChunkLength: null };
  }
  const declaredLength = buf.readUInt32LE(8);
  if (declaredLength !== buf.byteLength) {
    pushErr('GLB_LENGTH_MISMATCH', '/', `GLB header length (${declaredLength}) does not match actual byte length (${buf.byteLength})`);
  }
  if (declaredLength % 4 !== 0) {
    pushErr('GLB_UNALIGNED_LENGTH', '/', `GLB length (${declaredLength}) is not 4-byte aligned`);
  }

  const limit = Math.min(declaredLength, buf.byteLength);
  let offset = 12;
  let gltf = null;
  let binChunkLength = null;
  let chunkIndex = 0;

  while (offset < limit) {
    if (offset + 8 > limit) {
      pushErr('GLB_CHUNK_HEADER_TRUNCATED', `/chunks/${chunkIndex}`, `chunk header truncated at byte offset ${offset}`);
      break;
    }
    const chunkLen = buf.readUInt32LE(offset);
    const chunkType = buf.readUInt32LE(offset + 4);
    offset += 8;
    if (chunkLen % 4 !== 0) {
      pushErr('GLB_CHUNK_UNALIGNED', `/chunks/${chunkIndex}`, `chunk length (${chunkLen}) is not 4-byte aligned`);
    }
    if (offset + chunkLen > limit) {
      pushErr('GLB_CHUNK_OVERFLOW', `/chunks/${chunkIndex}`, `chunk payload [${offset}, ${offset + chunkLen}) exceeds GLB boundary (${limit})`);
      break;
    }
    const payload = buf.subarray(offset, offset + chunkLen);
    if (chunkIndex === 0 && chunkType !== CHUNK_JSON) {
      pushErr('GLB_FIRST_CHUNK_NOT_JSON', '/chunks/0', `first GLB chunk must be JSON (0x${CHUNK_JSON.toString(16)}), got 0x${chunkType.toString(16)}`);
    } else if (chunkType === CHUNK_JSON) {
      if (gltf !== null) {
        pushErr('GLB_DUPLICATE_JSON_CHUNK', `/chunks/${chunkIndex}`, 'GLB contains more than one JSON chunk');
      } else {
        try {
          gltf = JSON.parse(payload.toString('utf8'));
        } catch (err) {
          pushErr('GLB_INVALID_JSON', `/chunks/${chunkIndex}`, `failed to parse GLB JSON chunk: ${err.message}`);
        }
      }
    } else if (chunkType === CHUNK_BIN) {
      if (binChunkLength !== null) {
        pushErr('GLB_DUPLICATE_BIN_CHUNK', `/chunks/${chunkIndex}`, 'GLB contains more than one BIN chunk');
      }
      binChunkLength = chunkLen;
    }
    offset += chunkLen;
    chunkIndex++;
  }

  if (gltf === null && !errors.some(e => e.code === 'GLB_INVALID_JSON')) {
    pushErr('GLB_MISSING_JSON_CHUNK', '/', 'GLB container is missing required JSON chunk');
  }
  return { errors, gltf, binChunkLength };
}

export function validateGltfBuffer(input, { format = 'auto', baseDir = null } = {}) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const resolvedFormat = format === 'auto'
    ? (buf.byteLength >= 4 && buf.readUInt32LE(0) === GLB_MAGIC ? 'glb' : 'gltf')
    : format.toLowerCase();

  let errors = [];
  let warnings = [];
  let gltf = null;
  let binChunkLength = null;

  if (resolvedFormat === 'glb') {
    const parsed = parseGlbBuffer(buf);
    errors = parsed.errors;
    gltf = parsed.gltf;
    binChunkLength = parsed.binChunkLength;
  } else {
    try {
      gltf = JSON.parse(buf.toString('utf8'));
    } catch (err) {
      errors.push({ code: 'GLTF_INVALID_JSON', pointer: '/', message: `invalid glTF JSON: ${err.message}`, source: 'builtin' });
    }
  }

  if (gltf !== null) {
    const checked = validateJsonInvariants(gltf, { binChunkLength, baseDir });
    errors = errors.concat(checked.errors);
    warnings = warnings.concat(checked.warnings);
  }

  return {
    gate: 'gltf-gate',
    format: resolvedFormat,
    backend: 'builtin-gltf2',
    pass: errors.length === 0,
    numErrors: errors.length,
    numWarnings: warnings.length,
    errors,
    warnings,
  };
}

function runExternalGltfValidator(filePath) {
  const r = spawnSync('gltf_validator', ['--stdout', '--validate-resources', filePath], {
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.error && r.error.code === 'ENOENT') {
    return { ran: false, errors: [], warnings: [], version: null };
  }
  if (r.error) {
    return {
      ran: true,
      errors: [{ code: 'VALIDATOR_EXEC_ERROR', pointer: '/', message: String(r.error.message || r.error), source: 'gltf_validator' }],
      warnings: [],
      version: null,
    };
  }
  let report;
  try {
    report = JSON.parse(r.stdout || '{}');
  } catch (err) {
    return {
      ran: true,
      errors: [{
        code: 'VALIDATOR_BAD_OUTPUT',
        pointer: '/',
        message: `gltf_validator exited ${r.status} without valid JSON report: ${(r.stderr || '').trim().slice(0, 200)}`,
        source: 'gltf_validator',
      }],
      warnings: [],
      version: null,
    };
  }
  const messages = Array.isArray(report?.issues?.messages) ? report.issues.messages : [];
  const errors = messages
    .filter(m => m.severity === 0)
    .map(m => ({ code: m.code || 'GLTF_VALIDATOR_ERROR', pointer: m.pointer || '/', message: m.message || '', source: 'gltf_validator' }));
  const warnings = messages
    .filter(m => m.severity === 1)
    .map(m => ({ code: m.code || 'GLTF_VALIDATOR_WARNING', pointer: m.pointer || '/', message: m.message || '', source: 'gltf_validator' }));
  if (r.status !== 0 && errors.length === 0) {
    errors.push({ code: 'VALIDATOR_NONZERO_EXIT', pointer: '/', message: `gltf_validator returned exit code ${r.status}`, source: 'gltf_validator' });
  }
  return { ran: true, errors, warnings, version: report?.validatorVersion || null };
}

const UNSAFE_RESOURCE_CODES = new Set([
  'UNSAFE_BUFFER_URI', 'INVALID_BUFFER_URI', 'INVALID_EXTERNAL_BUFFER', 'MISSING_EXTERNAL_BUFFER',
  'UNSAFE_IMAGE_URI', 'INVALID_IMAGE_URI', 'INVALID_EXTERNAL_IMAGE', 'MISSING_EXTERNAL_IMAGE', 'INVALID_DATA_URI',
]);

// runExternal 可注入：外部验证器的调用与否要能在无 PATH 桩的平台上（Windows）做确定性断言。
export function validateGltfFile(filePath, { useExternal = true, runExternal = runExternalGltfValidator, maxWarnings = null } = {}) {
  if (maxWarnings !== null && (!Number.isSafeInteger(maxWarnings) || maxWarnings < 0)) throw new RangeError('maxWarnings must be a non-negative safe integer or null');
  const abs = path.resolve(filePath), ext = path.extname(abs).toLowerCase(), format = ext === '.glb' ? 'glb' : 'gltf';
  const builtin = validateGltfBuffer(fs.readFileSync(abs), { format, baseDir: path.dirname(abs) });
  // 越界/危险 uri（buffers 与 images）一旦过完内置校验，就不再交给外部验证器解析资源：它对路径的约束比本门禁松。
  const external = useExternal && !builtin.errors.some(e => UNSAFE_RESOURCE_CODES.has(e.code)) ? runExternal(abs) : { ran: false, errors: [], warnings: [], version: null };
  const errors = builtin.errors.concat(external.errors), warnings = builtin.warnings.concat(external.warnings);
  if (maxWarnings !== null && warnings.length > maxWarnings) errors.push({ code: 'WARNINGS_EXCEEDED', pointer: '/', message: `glTF warning count (${warnings.length}) exceeds maxWarnings (${maxWarnings})`, source: 'builtin' });
  const backend = external.ran ? `builtin-gltf2+gltf_validator(${external.version || 'unknown'})` : 'builtin-gltf2';
  return { gate: 'gltf-gate', file: abs, format, backend, pass: errors.length === 0, numErrors: errors.length, numWarnings: warnings.length, errors, warnings };
}

function main(argv) {
  const args = argv.slice(2);
  if (args.includes('--help') || args.includes('-h') || args.length === 0) {
    process.stdout.write('Usage: node packages/aesthetic-gates/gltf-gate.mjs <asset.gltf|glb> [--json] [--no-external]\n');
    return args.length === 0 ? EXIT_USAGE : EXIT_OK;
  }
  const jsonOut = args.includes('--json');
  const useExternal = !args.includes('--no-external');
  const file = args.find(a => !a.startsWith('-'));
  if (!file) {
    process.stderr.write('Missing glTF/GLB file path\n');
    return EXIT_USAGE;
  }
  let res;
  try {
    res = validateGltfFile(file, { useExternal });
  } catch (err) {
    res = { gate: 'gltf-gate', file: path.resolve(file), pass: false, numErrors: 1, numWarnings: 0, errors: [{ code: 'LOAD_ERROR', pointer: '/', message: String(err.message || err), source: 'builtin' }], warnings: [] };
  }
  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(`[gltf-gate] ${res.pass ? 'PASS' : 'FAIL'} ${res.file} (${res.backend}, errors=${res.numErrors}, warnings=${res.numWarnings})\n`);
    for (const e of res.errors) process.stdout.write(`  - [${e.code}] ${e.pointer}: ${e.message}\n`);
  }
  return res.pass ? EXIT_OK : EXIT_FAIL;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv);
}
