export interface ProtoField {
  fieldNum: number;
  wireType: number;
  varint?: bigint;
  bytes?: Uint8Array;
}

export interface ProtoPatchResult {
  value: string;
  changed: boolean;
  fromModel?: string;
  fromCategory?: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const HEADER_PARAM_RE = /([?&](?:\$|%24)httpHeaders=)([^&]*)/;
const BIN_HEADER_LINE_RE = /(^|\r?\n)(x-goog-ext-525001261-bin:)([^\r\n]*)/i;
const REQ_DATA_PARAM_RE = /((?:^|&)req\d+___data__=)([^&]*)/g;

export function decodeBase64(b64: string): {
  bytes: Uint8Array;
  urlSafe: boolean;
  padded: boolean;
} | null {
  try {
    const urlSafe = b64.includes('-') || b64.includes('_');
    const padded = b64.includes('=');
    let std = urlSafe ? b64.replace(/-/g, '+').replace(/_/g, '/') : b64;
    const rem = std.length % 4;
    if (rem === 1) return null;
    if (rem > 0) std += '='.repeat(4 - rem);
    const bin = atob(std);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return { bytes, urlSafe, padded };
  } catch {
    return null;
  }
}

export function encodeBase64(bytes: Uint8Array, urlSafe = false, padded = true): string {
  let bin = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    bin += String.fromCharCode(...slice);
  }
  let out = btoa(bin);
  if (urlSafe) {
    out = out.replace(/\+/g, '-').replace(/\//g, '_');
  }
  if (!padded) {
    out = out.replace(/=+$/, '');
  }
  return out;
}

function readVarint(buf: Uint8Array, pos: number): [bigint, number] | null {
  let val = 0n;
  let shift = 0n;
  let i = pos;
  while (i < buf.length && shift <= 63n) {
    const b = buf[i++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return [val, i];
    }
    shift += 7n;
  }
  return null;
}

function writeVarint(val: bigint, out: number[]): void {
  let v = val < 0n ? BigInt.asUintN(64, val) : val;
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
}

export function parseProtoFields(buf: Uint8Array): ProtoField[] | null {
  const fields: ProtoField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const tagRes = readVarint(buf, pos);
    if (!tagRes) return null;
    const [tagBig, nextPos] = tagRes;
    pos = nextPos;
    const tag = Number(tagBig);
    const fieldNum = tag >>> 3;
    const wireType = tag & 7;
    if (fieldNum <= 0) return null;

    if (wireType === 0) {
      const valRes = readVarint(buf, pos);
      if (!valRes) return null;
      fields.push({ fieldNum, wireType, varint: valRes[0] });
      pos = valRes[1];
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) return null;
      fields.push({ fieldNum, wireType, bytes: buf.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wireType === 2) {
      const lenRes = readVarint(buf, pos);
      if (!lenRes) return null;
      const len = Number(lenRes[0]);
      pos = lenRes[1];
      if (len < 0 || pos + len > buf.length) return null;
      fields.push({ fieldNum, wireType, bytes: buf.subarray(pos, pos + len) });
      pos += len;
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) return null;
      fields.push({ fieldNum, wireType, bytes: buf.subarray(pos, pos + 4) });
      pos += 4;
    } else {
      return null;
    }
  }
  return fields;
}

export function encodeProtoFields(fields: ProtoField[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  let totalLen = 0;

  for (const f of fields) {
    const header: number[] = [];
    const tag = (BigInt(f.fieldNum) << 3n) | BigInt(f.wireType);
    writeVarint(tag, header);

    if (f.wireType === 0) {
      writeVarint(f.varint ?? 0n, header);
      const hArr = new Uint8Array(header);
      chunks.push(hArr);
      totalLen += hArr.length;
    } else if (f.wireType === 2) {
      const payload = f.bytes ?? new Uint8Array(0);
      writeVarint(BigInt(payload.length), header);
      const hArr = new Uint8Array(header);
      chunks.push(hArr, payload);
      totalLen += hArr.length + payload.length;
    } else {
      const payload = f.bytes ?? new Uint8Array(0);
      const hArr = new Uint8Array(header);
      chunks.push(hArr, payload);
      totalLen += hArr.length + payload.length;
    }
  }

  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function patchProtoPath(
  buf: Uint8Array,
  path: number[],
  updater: (fields: ProtoField[]) => boolean
): { bytes: Uint8Array; changed: boolean } | null {
  const fields = parseProtoFields(buf);
  if (!fields) return null;

  if (path.length === 0) {
    const changed = updater(fields);
    if (!changed) return { bytes: buf, changed: false };
    return { bytes: encodeProtoFields(fields), changed: true };
  }

  const [head, ...tail] = path;
  let anyChanged = false;
  for (const f of fields) {
    if (f.fieldNum === head && f.wireType === 2 && f.bytes) {
      const res = patchProtoPath(f.bytes, tail, updater);
      if (res && res.changed) {
        f.bytes = res.bytes;
        anyChanged = true;
      }
    }
  }

  if (!anyChanged) return { bytes: buf, changed: false };
  return { bytes: encodeProtoFields(fields), changed: true };
}

/**
 * 改写 x-goog-ext-525001261-bin (Protobuf 二进制头):
 * - field 5 (string): 模型 ID
 * - field 15 (varint): 模型分类 (e.g. Neon = 3)
 */
export function patchClientInfoBin(
  b64: string,
  targetModelId: string,
  targetCategory: number | null
): ProtoPatchResult | null {
  const decoded = decodeBase64(b64);
  if (!decoded) return null;

  let fromModel: string | undefined;
  let fromCategory: number | undefined;

  const res = patchProtoPath(decoded.bytes, [], (fields) => {
    let changed = false;
    let hasModelField = false;
    let hasCategoryField = false;

    for (const f of fields) {
      if (f.fieldNum === 5 && f.wireType === 2 && f.bytes) {
        hasModelField = true;
        const cur = textDecoder.decode(f.bytes);
        fromModel = cur;
        if (cur !== targetModelId) {
          f.bytes = textEncoder.encode(targetModelId);
          changed = true;
        }
      } else if (f.fieldNum === 15 && f.wireType === 0 && f.varint !== undefined) {
        hasCategoryField = true;
        fromCategory = Number(f.varint);
        if (targetCategory !== null && fromCategory !== targetCategory) {
          f.varint = BigInt(targetCategory);
          changed = true;
        }
      }
    }

    if (hasModelField && !hasCategoryField && targetCategory !== null) {
      fields.push({ fieldNum: 15, wireType: 0, varint: BigInt(targetCategory) });
      changed = true;
    }

    return changed;
  });

  if (!res) return null;
  if (!res.changed) {
    return { value: b64, changed: false, fromModel, fromCategory };
  }

  return {
    value: encodeBase64(res.bytes, decoded.urlSafe, decoded.padded),
    changed: true,
    fromModel,
    fromCategory,
  };
}

/**
 * 改写 /v1/processSession 会话初始化帧 reqN___data__ (Protobuf 二进制载荷):
 * - field 1 -> field 1 -> field 2 (string): 模型 ID
 * - field 1 -> field 8 -> field 5 -> field 1 -> field 80 (varint): 模型分类
 */
export function patchProcessSessionPayload(
  b64: string,
  targetModelId: string,
  targetCategory: number | null
): ProtoPatchResult | null {
  const decoded = decodeBase64(b64);
  if (!decoded) return null;

  const topFields = parseProtoFields(decoded.bytes);
  if (!topFields) return null;
  const hasInitFrame = topFields.some((f) => f.fieldNum === 1 && f.wireType === 2);
  if (!hasInitFrame) {
    return { value: b64, changed: false };
  }

  let currentBytes = decoded.bytes;
  let anyChanged = false;
  let fromModel: string | undefined;
  let fromCategory: number | undefined;

  const modelRes = patchProtoPath(currentBytes, [1, 1], (fields) => {
    let changed = false;
    for (const f of fields) {
      if (f.fieldNum === 2 && f.wireType === 2 && f.bytes) {
        const cur = textDecoder.decode(f.bytes);
        if (cur.length > 0) {
          fromModel = cur;
          if (cur !== targetModelId) {
            f.bytes = textEncoder.encode(targetModelId);
            changed = true;
          }
        }
      }
    }
    return changed;
  });

  if (modelRes && modelRes.changed) {
    currentBytes = modelRes.bytes;
    anyChanged = true;
  }

  if (targetCategory !== null) {
    const catRes = patchProtoPath(currentBytes, [1, 8, 5, 1], (fields) => {
      let changed = false;
      let found80 = false;
      for (const f of fields) {
        if (f.fieldNum === 80 && f.wireType === 0 && f.varint !== undefined) {
          found80 = true;
          fromCategory = Number(f.varint);
          if (fromCategory !== targetCategory) {
            f.varint = BigInt(targetCategory);
            changed = true;
          }
        }
      }
      // proto3 默认值 0 会省略字段 80；若外层存在模型字段但缺 80，补写目标分类
      if (!found80 && fromModel !== undefined) {
        fields.push({ fieldNum: 80, wireType: 0, varint: BigInt(targetCategory) });
        changed = true;
      }
      return changed;
    });

    if (catRes && catRes.changed) {
      currentBytes = catRes.bytes;
      anyChanged = true;
    }
  }

  if (!anyChanged) {
    return { value: b64, changed: false, fromModel, fromCategory };
  }

  return {
    value: encodeBase64(currentBytes, decoded.urlSafe, decoded.padded),
    changed: true,
    fromModel,
    fromCategory,
  };
}

/**
 * 改写 processSession 握手 URL 中 $httpHeaders 内的 x-goog-ext-525001261-bin，
 * 仅替换目标参数值，保留其余 query 参数原始编码（避免空格被改为 +）。
 */
export function rewriteProcessSessionUrlHeaders(
  url: string,
  targetModelId: string,
  targetCategory: number | null
): {
  url: string;
  changed: boolean;
  fromModel?: string;
  fromCategory?: number;
} {
  const match = HEADER_PARAM_RE.exec(url);
  if (!match) return { url, changed: false };

  let decodedHeaders: string;
  try {
    decodedHeaders = decodeURIComponent(match[2]);
  } catch {
    return { url, changed: false };
  }

  const binMatch = BIN_HEADER_LINE_RE.exec(decodedHeaders);
  if (!binMatch || !binMatch[3]) return { url, changed: false };

  const patched = patchClientInfoBin(binMatch[3].trim(), targetModelId, targetCategory);
  if (!patched || !patched.changed) {
    return {
      url,
      changed: false,
      fromModel: patched?.fromModel,
      fromCategory: patched?.fromCategory,
    };
  }

  const nextHeaders =
    decodedHeaders.slice(0, binMatch.index) +
    binMatch[1] +
    binMatch[2] +
    patched.value +
    decodedHeaders.slice(binMatch.index + binMatch[0].length);

  const nextUrl =
    url.slice(0, match.index) +
    match[1] +
    encodeURIComponent(nextHeaders) +
    url.slice(match.index + match[0].length);

  return {
    url: nextUrl,
    changed: true,
    fromModel: patched.fromModel,
    fromCategory: patched.fromCategory,
  };
}

/**
 * 改写 processSession POST 表单体中的 reqN___data__，仅替换命中项。
 */
export function rewriteProcessSessionBody(
  body: string,
  targetModelId: string,
  targetCategory: number | null
): {
  body: string;
  changed: boolean;
  fromModel?: string;
  fromCategory?: number;
} {
  if (!body.includes('___data__=')) {
    return { body, changed: false };
  }

  let anyChanged = false;
  let fromModel: string | undefined;
  let fromCategory: number | undefined;

  const nextBody = body.replace(REQ_DATA_PARAM_RE, (full, prefix: string, encodedVal: string) => {
    let rawB64: string;
    try {
      rawB64 = decodeURIComponent(encodedVal.replace(/\+/g, '%2B'));
    } catch {
      return full;
    }

    const patched = patchProcessSessionPayload(rawB64, targetModelId, targetCategory);
    if (!patched || !patched.changed) return full;

    anyChanged = true;
    fromModel = patched.fromModel;
    fromCategory = patched.fromCategory;
    return `${prefix}${encodeURIComponent(patched.value)}`;
  });

  return { body: nextBody, changed: anyChanged, fromModel, fromCategory };
}
