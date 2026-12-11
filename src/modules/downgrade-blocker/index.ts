import { saveConfigValue, type SuiteConfig } from '../../core/config';
import { pageWin } from '../../core/window';
import { onNamespaceExport, type NamespaceObj } from '../../core/bard-namespace';

interface ModelInfo {
  id: string;
  title: string;
  category: string | number | null;
}

interface BlockerLogEntry {
  ts: string;
  type: string;
  detail: unknown;
}

type HookedFn = Function & { __gb_hooked?: boolean };
type ExtendedXhr = XMLHttpRequest & { __gb_url?: string };

const AUTO_BLOCK_REASONS = new Set([2, 3, 4, 6, 7, 8]);
const ARROW_CALL_RE = /\.[a-zA-Z0-9_$]+\(\(\)=>/;

export function initDowngradeBlocker(config: SuiteConfig): void {
  const state = {
    models: new Map<string, ModelInfo>(),
    hooked: new Map<string, string>(),
    props: {
      serviceClass: null as string | null,
      modeIdProp: 'u7',
      reasonProp: 'Ba',
      depthProp: 'Ia',
      qoaMethod: 'Qoa',
      setterMethod: 'LJ',
      uaProp: 'Ua',
    },
    logs: [] as BlockerLogEntry[],
  };

  function log(type: string, detail: unknown, trace = false): void {
    state.logs.push({ ts: new Date().toISOString(), type, detail });
    if (state.logs.length > 300) state.logs.shift();
    __DEBUG__ && console.log(`[GeminiBlocker][${type}]`, detail);
    if (__DEBUG__ && trace) console.trace(`[GeminiBlocker][TRACE][${type}]`);
  }

  function isBlockedReason(reason: number | undefined, inQoa: number): boolean {
    if (!config.guardEnabled) return false;
    if (reason === 1) return false;
    if (reason !== undefined && AUTO_BLOCK_REASONS.has(reason)) return true;
    if (reason === 5 && config.blockReason5) return true;
    if (reason === undefined && inQoa > 0) return true;
    return false;
  }

  function recordManualSelection(curId: string, newModeId: string): void {
    if (newModeId && newModeId !== curId) {
      const info = state.models.get(newModeId);
      config.lockedModelId = newModeId;
      config.lockedCategory = typeof info?.category === 'string' ? info.category : null;
      saveConfigValue('lockedModelId', config.lockedModelId);
      saveConfigValue('lockedCategory', config.lockedCategory);
      log('MANUAL_MODEL_SELECT', { from: curId, to: newModeId, title: info?.title });
    }
  }

  function inspectSingleModeService(cls: Function, key: string, src: string): boolean {
    if (state.props.serviceClass || !cls.prototype) return false;
    if (
      !src.includes('THINKING_LEVEL_UNSPECIFIED') ||
      !src.includes('MODE_CATEGORY_FAST') ||
      !src.includes('modeVariantId')
    ) {
      return false;
    }

    state.props.serviceClass = key;

    const qoaMatch = src.match(
      /([a-zA-Z0-9_$]+)\([a-zA-Z0-9_$]+,[a-zA-Z0-9_$]+\)\{this\.([a-zA-Z0-9_$]+)\+\+;var [a-zA-Z0-9_$]+=this\.([a-zA-Z0-9_$]+);/
    );
    if (qoaMatch) {
      state.props.qoaMethod = qoaMatch[1];
      state.props.depthProp = qoaMatch[2];
      state.props.reasonProp = qoaMatch[3];
    }

    const uaMatch = src.match(
      /this\.([a-zA-Z0-9_$]+)\.pipe\([^)]{0,60}\?this\.[a-zA-Z0-9_$]+:this\.([a-zA-Z0-9_$]+)\)/
    );
    if (uaMatch) {
      state.props.uaProp = uaMatch[1];
      state.props.modeIdProp = uaMatch[2];
    }

    const proto = cls.prototype as Record<string, unknown>;
    for (const prop of Object.getOwnPropertyNames(proto)) {
      if (prop === 'constructor') continue;
      const desc = Object.getOwnPropertyDescriptor(proto, prop);
      if (!desc || typeof desc.value !== 'function' || (desc.value as HookedFn).__gb_hooked) {
        continue;
      }

      let mSrc = '';
      try {
        mSrc = Function.prototype.toString.call(desc.value);
      } catch {
        continue;
      }
      if (mSrc.length >= 240 || !mSrc.includes('.next(void 0)')) continue;

      const modeIdMatch = mSrc.match(
        /this\.[a-zA-Z0-9_$]+\.next\(void 0\)[\s\S]*?this\.([a-zA-Z0-9_$]+)\.next\([a-zA-Z0-9_$]+\)/
      );
      if (!modeIdMatch) continue;

      state.props.setterMethod = prop;
      state.props.modeIdProp = modeIdMatch[1];

      const orig = desc.value as (this: Record<string, unknown>, id: string) => unknown;
      const symLabel = `${key}.prototype.${prop}`;
      const wrapped: HookedFn = function (this: Record<string, unknown>, newModeId: string) {
        const modeSubject = this?.[state.props.modeIdProp] as { value?: string } | undefined;
        const curId = modeSubject?.value;
        const reason = this?.[state.props.reasonProp] as number | undefined;
        const inQoa = (this?.[state.props.depthProp] as number | undefined) || 0;

        if (!curId) {
          return orig.call(this, newModeId);
        }

        const isManual = reason === 1 || (reason === undefined && inQoa === 0);
        if (isManual) {
          recordManualSelection(curId, newModeId);
          return orig.call(this, newModeId);
        }

        if (newModeId !== curId && isBlockedReason(reason, inQoa)) {
          log(
            'BLOCKED_WL_AUTO_SWITCH',
            {
              sym: symLabel,
              reason,
              inQoa,
              kept: curId,
              blockedTarget: newModeId,
              blockedTitle: state.models.get(newModeId)?.title,
            },
            true
          );
          return;
        }

        return orig.call(this, newModeId);
      };
      wrapped.__gb_hooked = true;
      proto[prop] = wrapped;
      state.hooked.set('wL_CoreModeSetter', symLabel);
      log('HOOKED_SYMBOL', {
        role: 'wL_CoreModeSetter',
        symbol: symLabel,
        props: { ...state.props },
      });
      break;
    }

    return true;
  }

  interface FingerprintRule {
    role: string;
    match: (src: string) => boolean;
    wrap: (orig: Function, sym: string) => HookedFn;
  }

  const FINGERPRINTS: FingerprintRule[] = [
    {
      role: 'Lpe_QuotaFallback',
      match: (s) => s.includes('is quota-disabled. Falling back to'),
      wrap: (orig, sym) =>
        function (this: unknown, ...args: unknown[]) {
          if (config.guardEnabled) {
            log(
              'BLOCKED_LPE_QUOTA_FALLBACK',
              { sym, source: args[5], targetCat: args[2] },
              true
            );
            return false;
          }
          return orig.apply(this, args);
        },
    },
    {
      role: 'IQe_ForceFast',
      match: (s) =>
        s.length < 180 &&
        s.includes('"MODE_CATEGORY_FAST")') &&
        ARROW_CALL_RE.test(s),
      wrap: (orig, sym) =>
        function (this: unknown, ...args: unknown[]) {
          if (config.guardEnabled) {
            log('BLOCKED_IQE_FORCE_FAST', { sym }, true);
            return;
          }
          return orig.apply(this, args);
        },
    },
    {
      role: 'Vpe_ResetDefault',
      match: (s) =>
        s.length < 180 &&
        s.includes('.subscribe(') &&
        s.includes(',6)})') &&
        ARROW_CALL_RE.test(s),
      wrap: (orig, sym) =>
        function (this: unknown, ...args: unknown[]) {
          if (config.guardEnabled) {
            log('BLOCKED_VPE_RESET_DEFAULT', { sym }, true);
            return;
          }
          return orig.apply(this, args);
        },
    },
    {
      role: 'QVn_ForceUaFast',
      match: (s) =>
        s.length < 120 &&
        s.includes(`.${state.props.uaProp}.next(`) &&
        s.includes(',6,'),
      wrap: (orig, sym) =>
        function (this: unknown, svc: unknown, flag: unknown) {
          if (config.guardEnabled && flag === true) {
            log('BLOCKED_QVN_UA_FORCE_FAST', { sym }, true);
            return orig.call(this, svc, false);
          }
          return orig.call(this, svc, flag);
        },
    },
    {
      role: 'Tpe_SetByCategory',
      match: (s) =>
        s.length < 220 &&
        s.includes('.modeCategory)') &&
        s.includes('.modeVariantId)') &&
        s.includes('.next('),
      wrap: (orig, sym) =>
        function (
          this: unknown,
          svc: Record<string, unknown> | undefined,
          modeObj: { id?: string; modeCategory?: string } | undefined,
          reason: number | undefined
        ) {
          const curId = (svc?.[state.props.modeIdProp] as { value?: string } | undefined)
            ?.value;
          const inQoa = (svc?.[state.props.depthProp] as number | undefined) || 0;
          if (curId && isBlockedReason(reason, inQoa)) {
            log(
              'BLOCKED_TPE_CATEGORY_SWITCH',
              {
                sym,
                reason,
                from: curId,
                to: modeObj?.id,
                toCat: modeObj?.modeCategory,
              },
              true
            );
            return;
          }
          return orig.call(this, svc, modeObj, reason);
        },
    },
  ];

  const TOTAL_HOOK_TARGETS = FINGERPRINTS.length + 1;

  const inspectedFns = new WeakSet<Function>();

  function inspectExport(val: unknown, key: string, ns: NamespaceObj): void {
    if (state.hooked.size >= TOTAL_HOOK_TARGETS) return;
    if (typeof val !== 'function') return;
    const fn = val as HookedFn;
    if (fn.__gb_hooked || inspectedFns.has(fn)) return;
    inspectedFns.add(fn);

    let src = '';
    try {
      src = Function.prototype.toString.call(fn);
    } catch {
      return;
    }

    if (!state.props.serviceClass && src.length > 200) {
      const prevUaProp = state.props.uaProp;
      if (inspectSingleModeService(fn, key, src)) {
        // 仅当 uaProp 发生变化且尚未捕获 QVn 时，补充扫描一次已有导出
        if (state.props.uaProp !== prevUaProp && !state.hooked.has('QVn_ForceUaFast')) {
          const qvnRule = FINGERPRINTS.find((f) => f.role === 'QVn_ForceUaFast');
          if (qvnRule) {
            for (const k of Object.keys(ns)) {
              const cand = ns[k] as HookedFn | undefined;
              if (typeof cand !== 'function' || cand.__gb_hooked) continue;
              try {
                if (qvnRule.match(Function.prototype.toString.call(cand))) {
                  const wrapped = qvnRule.wrap(cand, k);
                  wrapped.__gb_hooked = true;
                  ns[k] = wrapped;
                  state.hooked.set(qvnRule.role, k);
                  log('HOOKED_SYMBOL', { role: qvnRule.role, symbol: k });
                  break;
                }
              } catch {
                // ignore
              }
            }
          }
        }
        return;
      }
    }

    for (const fp of FINGERPRINTS) {
      if (state.hooked.has(fp.role)) continue;
      if (fp.match(src)) {
        const wrapped = fp.wrap(fn, key);
        wrapped.__gb_hooked = true;
        ns[key] = wrapped;
        state.hooked.set(fp.role, key);
        log('HOOKED_SYMBOL', { role: fp.role, symbol: key });
        break;
      }
    }
  }

  // 订阅统一 Proxy 单导出增量事件：每个导出仅检查一次，全部命中后自动退订
  let unsubscribeExport: (() => void) | null = null;
  unsubscribeExport = onNamespaceExport((val, key, ns) => {
    inspectExport(val, key, ns);
    if (state.hooked.size >= TOTAL_HOOK_TARGETS) {
      unsubscribeExport?.();
    }
  });
  if (state.hooked.size >= TOTAL_HOOK_TARGETS) {
    unsubscribeExport();
  }

  // ========== 协议层解析与兜底拦截 ==========
  function extractBatch(raw: string, rpcId: string): unknown {
    try {
      const idx = raw.indexOf(`"wrb.fr","${rpcId}"`);
      if (idx === -1) return null;
      const s = raw.lastIndexOf('\n', idx);
      const e = raw.indexOf('\n', idx);
      const arr = JSON.parse(raw.slice(s + 1, e === -1 ? undefined : e)) as unknown[];
      const item = arr.find(
        (x): x is unknown[] => Array.isArray(x) && x[0] === 'wrb.fr' && x[1] === rpcId
      );
      return item && typeof item[2] === 'string' ? JSON.parse(item[2]) : null;
    } catch {
      return null;
    }
  }

  function learnOtAQ7b(raw: string): void {
    const data = extractBatch(raw, 'otAQ7b');
    if (!Array.isArray(data) || !Array.isArray(data[15])) return;
    for (const m of data[15] as unknown[]) {
      if (Array.isArray(m) && typeof m[0] === 'string') {
        state.models.set(m[0], {
          id: m[0],
          title: String(m[2] || m[1] || m[0]),
          category: typeof m[17] === 'string' || typeof m[17] === 'number' ? m[17] : null,
        });
      }
    }
    log('MODELS_LEARNED', Array.from(state.models.values()));
  }

  function sanitizeVxUbXb(raw: string, modify = config.guardEnabled): string {
    const data = extractBatch(raw, 'VxUbXb');
    const hasSignal =
      Array.isArray(data) &&
      ((Array.isArray(data[0]) && data[0].length > 0) ||
        (Array.isArray(data[5]) && data[5].length > 0) ||
        (Array.isArray(data[9]) && data[9].length > 0));
    if (!hasSignal) return raw;
    log('VXUBXB_SIGNAL_INTERCEPTED', { raw: data, blocked: modify });
    if (!modify) return raw;
    return raw.replace(
      /\["wrb\.fr","VxUbXb",".*?",null,null,null,"generic"\]/,
      '["wrb.fr","VxUbXb","[null,null,null,0,null,null,0,false,false]",null,null,null,"generic"]'
    );
  }

  function guardHeader(val: string, url: string): string {
    if (!config.guardEnabled || !config.lockedModelId || !config.lockedCategory) return val;
    try {
      const arr = JSON.parse(val) as unknown[];
      if (Array.isArray(arr) && typeof arr[14] === 'string' && arr[4] && arr[4] !== config.lockedModelId) {
        log('HEADER_REWRITTEN', { url, from: arr[4], to: config.lockedModelId }, true);
        arr[4] = config.lockedModelId;
        if (config.lockedCategory) arr[14] = config.lockedCategory;
        return JSON.stringify(arr);
      }
    } catch {
      // ignore invalid JSON header
    }
    return val;
  }

  // Hook XHR
  const origOpen = pageWin.XMLHttpRequest.prototype.open;
  const origSetHeader = pageWin.XMLHttpRequest.prototype.setRequestHeader;
  const origSend = pageWin.XMLHttpRequest.prototype.send;

  const pendingReads = new WeakMap<XMLHttpRequest, EventListener>();
  function releaseRead(xhr: XMLHttpRequest): void {
    const listener = pendingReads.get(xhr);
    if (listener) {
      xhr.removeEventListener('readystatechange', listener);
      pendingReads.delete(xhr);
    }
  }

  pageWin.XMLHttpRequest.prototype.open = function (
    this: ExtendedXhr,
    method: string,
    url: string | URL,
    ...rest: unknown[]
  ) {
    this.__gb_url = String(url || '');
    const result = (origOpen as Function).call(this, method, url, ...rest);
    releaseRead(this);
    return result;
  };

  pageWin.XMLHttpRequest.prototype.setRequestHeader = function (
    this: ExtendedXhr,
    k: string,
    v: string
  ) {
    if (String(k).toLowerCase() === 'x-goog-ext-525001261-jspb') {
      v = guardHeader(v, this.__gb_url || '');
    }
    return origSetHeader.call(this, k, v);
  };

  pageWin.XMLHttpRequest.prototype.send = function (
    this: ExtendedXhr,
    body?: Document | XMLHttpRequestBodyInit | null
  ) {
    const url = this.__gb_url || '';
    if (
      config.guardEnabled &&
      config.lockedModelId &&
      url.includes('rpcids=L5adhe') &&
      typeof body === 'string'
    ) {
      const dec = decodeURIComponent(body);
      for (const id of state.models.keys()) {
        if (id !== config.lockedModelId && dec.includes(id)) {
          log('L5ADHE_PREF_REWRITTEN', { from: id, to: config.lockedModelId }, true);
          body = body.replaceAll(id, config.lockedModelId);
        }
      }
    }

    const isOtAQ7b = url.includes('rpcids=otAQ7b');
    const isVxUbXb = !isOtAQ7b && url.includes('rpcids=VxUbXb');
    if (isOtAQ7b || isVxUbXb) {
      const listener = () => {
        if (this.readyState !== 4) return;
        releaseRead(this);
        try {
          const text = this.responseText;
          if (!text) return;
          if (isOtAQ7b) {
            learnOtAQ7b(text);
          } else {
            // Preserve native response getters so reused XHR instances never return stale bodies.
            sanitizeVxUbXb(text, false);
          }
        } catch {
          // ignore binary/non-text XHR responses
        }
      };
      releaseRead(this);
      pendingReads.set(this, listener);
      this.addEventListener('readystatechange', listener);
    }

    return origSend.call(this, body);
  };

  // Hook fetch（非目标请求零分配直接透传）
  const origFetch = pageWin.fetch;
  if (typeof origFetch === 'function') {
    const TARGET_HEADER = 'x-goog-ext-525001261-jspb';
    pageWin.fetch = function (
      this: unknown,
      input: RequestInfo | URL,
      init?: RequestInit
    ): Promise<Response> {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input?.url || '';
      const hdrs = init?.headers;
      if (hdrs && config.guardEnabled && config.lockedModelId) {
        let needsCheck = false;
        if (hdrs instanceof Headers) {
          needsCheck = hdrs.has(TARGET_HEADER);
        } else if (Array.isArray(hdrs)) {
          for (let i = 0; i < hdrs.length; i++) {
            if (hdrs[i][0].toLowerCase() === TARGET_HEADER) {
              needsCheck = true;
              break;
            }
          }
        } else {
          for (const k in hdrs) {
            if (k.toLowerCase() === TARGET_HEADER) {
              needsCheck = true;
              break;
            }
          }
        }
        if (needsCheck) {
          const h = new Headers(hdrs);
          const headerVal = h.get(TARGET_HEADER);
          if (headerVal !== null) {
            h.set(TARGET_HEADER, guardHeader(headerVal, url));
            init = { ...init, headers: h };
          }
        }
      }

      const isOtAQ7b = url.includes('rpcids=otAQ7b');
      const promise = origFetch.call(this, input, init);
      if (!isOtAQ7b) return promise;

      return promise.then(async (resp) => {
        const text = await resp.clone().text();
        learnOtAQ7b(text);
        return resp;
      });
    };
  }

  // 暴露调试控制句柄
  pageWin.__GEMINI_BLOCKER__ = {
    status: () => ({
      enabled: config.guardEnabled,
      blockReason5: config.blockReason5,
      lockedModelId: config.lockedModelId,
      lockedTitle: config.lockedModelId
        ? state.models.get(config.lockedModelId)?.title || null
        : null,
      detectedProps: { ...state.props },
      hookedSymbols: Object.fromEntries(state.hooked),
      logCount: state.logs.length,
    }),
    toggle: () => {
      config.guardEnabled = !config.guardEnabled;
      saveConfigValue('guardEnabled', config.guardEnabled);
      log('TOGGLED', { enabled: config.guardEnabled });
    },
    setBlockReason5: (v: boolean) => {
      config.blockReason5 = !!v;
      saveConfigValue('blockReason5', config.blockReason5);
      log('SET_BLOCK_REASON_5', { blockReason5: config.blockReason5 });
    },
    exportLogs: () => {
      const out = JSON.stringify(
        { status: pageWin.__GEMINI_BLOCKER__?.status(), logs: state.logs },
        null,
        2
      );
      console.log(out);
      return out;
    },
  };
}
