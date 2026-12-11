import { getBardNamespace } from './bard-namespace';

export interface IvyComponentDef {
  type?: unknown;
  inputs?: Record<string, string | unknown[]>;
  outputs?: Record<string, string>;
  [key: string]: unknown;
}

export interface IvyComponentMeta {
  Ctor: Function & Record<string, unknown>;
  cmpDef: IvyComponentDef;
  selector: string;
  factoryKey: string | null;
}

let cachedLViewMap: Map<number, unknown[]> | null = null;

/**
 * 从组件实例反查其 Angular Ivy 静态组件定义 (ɵcmp)
 */
export function getComponentDef(instance: unknown): IvyComponentDef | null {
  if (!instance || typeof instance !== 'object') return null;
  const ctor = (instance as { constructor?: Record<string, unknown> }).constructor;
  if (!ctor) return null;
  for (const k of Object.keys(ctor)) {
    const def = ctor[k] as IvyComponentDef | undefined;
    if (def && typeof def === 'object' && def.inputs && def.outputs) {
      return def;
    }
  }
  return null;
}

/**
 * 从构造函数静态属性中按选择器集合匹配 Angular Ivy 组件定义与工厂函数名
 */
export function findIvyComponentBySelectors(
  Ctor: unknown,
  targetSelectors: Set<string>
): IvyComponentMeta | null {
  if (typeof Ctor !== 'function') return null;
  const ctorRec = Ctor as Function & Record<string, unknown>;

  const keys = Object.keys(ctorRec);
  if (keys.length === 0) return null;

  let cmpDef: IvyComponentDef | null = null;
  let selector: string | null = null;

  for (const key of keys) {
    const val = ctorRec[key] as IvyComponentDef | undefined;
    if (!val || typeof val !== 'object' || val.type !== Ctor) continue;

    for (const prop of Object.values(val)) {
      if (
        Array.isArray(prop) &&
        Array.isArray(prop[0]) &&
        typeof prop[0][0] === 'string' &&
        targetSelectors.has(prop[0][0])
      ) {
        cmpDef = val;
        selector = prop[0][0];
        break;
      }
    }
    if (cmpDef) break;
  }

  if (!cmpDef || !selector) return null;

  let factoryKey: string | null = null;
  for (const key of keys) {
    const fn = ctorRec[key];
    if (typeof fn !== 'function') continue;
    const src = Function.prototype.toString.call(fn);
    if (/new\s*\(/.test(src)) {
      factoryKey = key;
      break;
    }
  }

  return { Ctor: ctorRec, cmpDef, selector, factoryKey };
}

/**
 * 兼容 Angular Ivy 编译期元数据（inputs[publicName] = [propKey, flags, transform]）与旧格式
 */
export function getInputPropName(
  def: IvyComponentDef | null | undefined,
  publicName: string
): string | null {
  if (!def || !def.inputs || typeof def.inputs !== 'object') return null;
  if (Object.prototype.hasOwnProperty.call(def.inputs, publicName)) {
    const entry = def.inputs[publicName];
    if (Array.isArray(entry) && typeof entry[0] === 'string') return entry[0];
    if (typeof entry === 'string') return entry;
  }
  for (const [propKey, val] of Object.entries(def.inputs)) {
    if (val === publicName) return propKey;
    if (Array.isArray(val) && val.includes(publicName)) return propKey;
  }
  return null;
}

/**
 * 兼容 Angular Ivy 编译期元数据（outputs[publicName] = propKey）与旧格式
 */
export function getOutputPropName(
  def: IvyComponentDef | null | undefined,
  publicName: string
): string | null {
  if (!def || !def.outputs || typeof def.outputs !== 'object') return null;
  if (Object.prototype.hasOwnProperty.call(def.outputs, publicName)) {
    const entry = def.outputs[publicName];
    if (typeof entry === 'string') return entry;
  }
  for (const [propKey, val] of Object.entries(def.outputs)) {
    if (val === publicName) return propKey;
  }
  return null;
}

/**
 * 安全读取 Signal / Getter 函数或普通属性
 */
export function readSignalOrValue<T = unknown>(
  obj: unknown,
  key: string | null | undefined
): T | undefined {
  if (!obj || typeof obj !== 'object' || !key) return undefined;
  try {
    const v = (obj as Record<string, unknown>)[key];
    return (typeof v === 'function' ? (v as () => unknown).call(obj) : v) as T;
  } catch {
    return undefined;
  }
}

export function findLViewMap(sampleId: number): Map<number, unknown[]> | null {
  if (cachedLViewMap && cachedLViewMap.has(sampleId)) return cachedLViewMap;
  const ns = getBardNamespace();
  if (!ns || typeof ns !== 'object') return null;
  for (const key of Object.keys(ns)) {
    try {
      const val = ns[key];
      if (val instanceof Map && val.has(sampleId)) {
        const entry = val.get(sampleId);
        if (Array.isArray(entry)) {
          cachedLViewMap = val as Map<number, unknown[]>;
          return cachedLViewMap;
        }
      }
    } catch {
      // ignore inaccessible properties
    }
  }
  return null;
}

export function getLViewFromElement(el: Element | null): unknown[] | null {
  let cur: Element | null = el;
  while (cur) {
    const ctx = cur.__ngContext__;
    if (typeof ctx === 'number') {
      const map = findLViewMap(ctx);
      if (map) {
        const lv = map.get(ctx);
        if (Array.isArray(lv)) return lv;
      }
    } else if (Array.isArray(ctx)) {
      return ctx;
    } else if (ctx && typeof ctx === 'object') {
      for (const v of Object.values(ctx as Record<string, unknown>)) {
        if (Array.isArray(v)) return v;
      }
    }
    cur = cur.parentElement;
  }
  return null;
}
