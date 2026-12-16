import type { SuiteConfig } from '../../core/config';
import { createLogger } from '../../core/logger';
import { onNamespaceExport } from '../../core/bard-namespace';
import {
  findIvyComponentBySelectors,
  getInputPropName,
  getLViewFromElement,
  readSignalOrValue,
  type IvyComponentMeta,
} from '../../core/angular-ivy';

interface BobbinActionPayload {
  verb?: string;
  taskId?: string;
  value?: string;
}

interface ActionItem {
  label?: string;
  isDisabled?: boolean;
  userQuery?: string;
  output?: unknown;
  [key: string]: unknown;
}

interface ConfirmationCardMeta extends IvyComponentMeta {
  factoryKey: string;
  confirmMethodKey: string;
  disabledMethodKey: string | null;
  agentAuthPropKey: string | null;
}

interface RawConfirmationResult {
  requiresAgentAuthentication?: boolean;
  headerText?: string;
  bodyText?: string;
  collapsedDetails?: Array<{ headerText?: string; bodyText?: string }>;
  subagentConversationId?: string;
  [key: string]: unknown;
}

interface WatchedCard {
  inst: Record<string, unknown>;
  meta: ConfirmationCardMeta;
  hostEl?: Element;
  recheck: () => void;
}

const TARGET_SELECTOR_LIST = [
  'remy-confirmation-card',
  'remy-confirmation-card-v2',
] as const;

const TARGET_SELECTORS = new Set<string>(TARGET_SELECTOR_LIST);

const AUTO_ALLOW_OPTIONS = {
  delayMs: 250,
  allowLabelRegex: /^(允许|允许一次|Allow|Allow once|确认|Confirm|继续|Continue|批准|Approve)$/i,
  fallbackToFirstPrimary: false,
  skipAgentAuth: true,
  blockPatterns: [
    /\brm\s+-rf\s+\/(\s|$)/i,
    /\bmkfs\./i,
    /\bdd\s+if=/i,
    /\bformat\s+[a-z]:/i,
  ],
  debug: true,
};

const logger = createLogger('AutoAllow', AUTO_ALLOW_OPTIONS.debug);

function getBobbinAction(action: ActionItem | null | undefined): BobbinActionPayload | null {
  if (!action || typeof action !== 'object') return null;
  for (const val of Object.values(action)) {
    if (
      val &&
      typeof val === 'object' &&
      typeof (val as { verb?: unknown }).verb === 'string' &&
      typeof (val as { taskId?: unknown }).taskId === 'string'
    ) {
      return val as BobbinActionPayload;
    }
  }
  return null;
}

function findBobbinKey(rawResult: RawConfirmationResult | null | undefined): string | null {
  if (!rawResult || typeof rawResult !== 'object') return null;
  for (const val of Object.values(rawResult)) {
    if (typeof val === 'string' && val.startsWith('bobbin:')) {
      return val;
    }
  }
  return null;
}

function getCollapsedDetails(
  inst: Record<string, unknown>,
  rawResult: RawConfirmationResult | null | undefined
): Array<{ headerText?: string; bodyText?: string }> {
  const direct =
    readSignalOrValue<Array<{ headerText?: string; bodyText?: string }>>(
      inst,
      'collapsedDetails'
    ) || rawResult?.collapsedDetails;
  if (Array.isArray(direct) && direct.length > 0) return direct;

  if (rawResult && typeof rawResult === 'object') {
    for (const val of Object.values(rawResult)) {
      if (
        Array.isArray(val) &&
        val.length > 0 &&
        val.every(
          (item) =>
            item &&
            typeof item === 'object' &&
            (typeof (item as { bodyText?: unknown }).bodyText === 'string' ||
              typeof (item as { headerText?: unknown }).headerText === 'string') &&
            typeof (item as { label?: unknown }).label !== 'string'
        )
      ) {
        return val as Array<{ headerText?: string; bodyText?: string }>;
      }
    }
  }

  return [];
}

function lViewContainsInstance(
  lv: unknown[] | null,
  matcher: (item: object) => boolean,
  hostEl?: Element
): Record<string, unknown> | null {
  if (!Array.isArray(lv)) return null;
  for (const item of lv) {
    if (item && typeof item === 'object') {
      if (!Array.isArray(item) && matcher(item)) {
        return item as Record<string, unknown>;
      }
      if (Array.isArray(item) && (!hostEl || item[0] === hostEl)) {
        for (const nested of item) {
          if (nested && typeof nested === 'object' && !Array.isArray(nested) && matcher(nested)) {
            return nested as Record<string, unknown>;
          }
        }
      }
    }
  }
  return null;
}

export function initAutoAllow(config: SuiteConfig): void {
  if (!config.autoAllowEnabled) return;
  const hookedCtors = new WeakSet<Function>();
  const ctorMetaMap = new WeakMap<Function, ConfirmationCardMeta>();
  const hookedSelectors = new Set<string>();
  const seenInstances = new WeakSet<object>();
  const handledElements = new WeakSet<Element>();
  const attemptCounts = new WeakMap<object, number>();
  const inFlightKeys = new Set<string>();
  const processedKeys = new Set<string>();
  const pendingCards = new Map<object, WatchedCard>();
  let watchdogTimer: ReturnType<typeof setInterval> | null = null;
  let unsubscribeExport: (() => void) | null = null;

  function stopWatchdogIfIdle(): void {
    if (pendingCards.size === 0 && watchdogTimer !== null) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  }

  function registerPendingCard(card: WatchedCard): void {
    pendingCards.set(card.inst, card);
    if (watchdogTimer !== null) return;
    watchdogTimer = setInterval(() => {
      if (!config.autoAllowEnabled || pendingCards.size === 0) {
        stopWatchdogIfIdle();
        return;
      }
      for (const [inst, entry] of pendingCards) {
        if (isInstanceDetached(inst, entry.meta, entry.hostEl)) {
          pendingCards.delete(inst);
          continue;
        }
        entry.recheck();
      }
      stopWatchdogIfIdle();
    }, 1500);
  }

  function unregisterPendingCard(inst: object): void {
    pendingCards.delete(inst);
    stopWatchdogIfIdle();
  }

  function findConfirmMethodKey(Ctor: Function): string | null {
    const proto = Ctor.prototype as Record<string, unknown> | undefined;
    if (!proto) return null;

    const methodSources: Array<{ key: string; src: string }> = [];
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (key === 'constructor') continue;
      const fn = proto[key];
      if (typeof fn !== 'function') continue;
      methodSources.push({ key, src: Function.prototype.toString.call(fn) });
    }

    // 1. 旧版特征（保留向后兼容）
    for (const { key, src } of methodSources) {
      if (src.includes('userQuery') && src.includes('requiresAgentAuthentication')) {
        return key;
      }
    }

    // 2. 新版特征（requiresAgentAuthentication 被混淆为短字段名，isDisabled 抽离到独立禁用判断方法）
    for (const { key, src } of methodSources) {
      if (
        src.includes('userQuery') &&
        src.includes('output') &&
        (src.includes('groupedPrimaryActions') || src.includes('.emit('))
      ) {
        return key;
      }
    }

    // 3. 通用回退特征
    for (const { key, src } of methodSources) {
      if (
        src.includes('userQuery') &&
        src.includes('output') &&
        (src.includes('isDisabled') ||
          src.includes('isLastTurn') ||
          src.includes('subagentConversationId'))
      ) {
        return key;
      }
    }

    return null;
  }

  function findDisabledMethodKey(Ctor: Function, confirmMethodKey: string): string | null {
    const proto = Ctor.prototype as Record<string, unknown> | undefined;
    if (!proto) return null;

    const confirmFn = proto[confirmMethodKey];
    if (typeof confirmFn === 'function') {
      const src = Function.prototype.toString.call(confirmFn);
      const m = src.match(/if\s*\(\s*!\s*this\.([A-Za-z0-9_$]+)\s*\(/);
      if (m && typeof proto[m[1]] === 'function') {
        return m[1];
      }
    }

    for (const key of Object.getOwnPropertyNames(proto)) {
      if (key === 'constructor' || key === confirmMethodKey) continue;
      const fn = proto[key];
      if (typeof fn !== 'function') continue;
      const src = Function.prototype.toString.call(fn);
      if (src.includes('.isDisabled') && src.includes('this.') && src.length < 180) {
        return key;
      }
    }

    return null;
  }

  function findAgentAuthPropKey(
    Ctor: Function,
    confirmMethodKey: string,
    cmpDef: IvyComponentMeta['cmpDef']
  ): string | null {
    const proto = Ctor.prototype as Record<string, unknown> | undefined;
    const confirmFn = proto?.[confirmMethodKey];
    if (typeof confirmFn !== 'function') return null;

    const src = Function.prototype.toString.call(confirmFn);
    const resultKey = getInputPropName(cmpDef, 'remyConfirmationCardResult');

    if (resultKey) {
      const escaped = resultKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const exactMatch = src.match(
        new RegExp(
          `this\\.${escaped}\\(\\)\\.([A-Za-z0-9_$]+)\\s*&&\\s*this\\.groupedPrimaryActions\\(\\)\\.includes\\(`
        )
      );
      if (exactMatch) return exactMatch[1];
    }

    const genericMatch = src.match(
      /this\.[A-Za-z0-9_$]+\(\)\.([A-Za-z0-9_$]+)\s*&&\s*this\.groupedPrimaryActions\(\)\.includes\(/
    );
    return genericMatch ? genericMatch[1] : null;
  }

  function requiresAgentAuth(
    rawResult: RawConfirmationResult | null | undefined,
    meta: ConfirmationCardMeta
  ): boolean {
    if (!rawResult || typeof rawResult !== 'object') return false;
    if (rawResult.requiresAgentAuthentication) return true;
    if (meta.agentAuthPropKey && Boolean(rawResult[meta.agentAuthPropKey])) return true;
    return false;
  }

  function resolveMetaForCtor(Ctor: Function): ConfirmationCardMeta | null {
    const cached = ctorMetaMap.get(Ctor);
    if (cached) return cached;

    const baseMeta = findIvyComponentBySelectors(Ctor, TARGET_SELECTORS);
    if (!baseMeta || !baseMeta.factoryKey) return null;

    const confirmMethodKey = findConfirmMethodKey(Ctor);
    if (!confirmMethodKey) return null;

    const meta: ConfirmationCardMeta = {
      ...baseMeta,
      factoryKey: baseMeta.factoryKey,
      confirmMethodKey,
      disabledMethodKey: findDisabledMethodKey(Ctor, confirmMethodKey),
      agentAuthPropKey: findAgentAuthPropKey(Ctor, confirmMethodKey, baseMeta.cmpDef),
    };
    ctorMetaMap.set(Ctor, meta);
    return meta;
  }

  function isActionDisabledOnInstance(
    inst: Record<string, unknown>,
    meta: ConfirmationCardMeta,
    action: ActionItem
  ): boolean {
    if (action.isDisabled) return true;
    if (!meta.disabledMethodKey) return false;
    const fn = inst[meta.disabledMethodKey];
    if (typeof fn !== 'function') return false;
    try {
      return Boolean((fn as (a: ActionItem) => unknown).call(inst, action));
    } catch {
      return false;
    }
  }

  function extractAndHandleElement(el: Element, preferredCtor?: Function): boolean {
    if (!el.isConnected) return false;
    if (handledElements.has(el)) return true;

    const lv = getLViewFromElement(el);
    if (!lv) return false;

    if (preferredCtor) {
      const meta = resolveMetaForCtor(preferredCtor);
      if (!meta) return false;
      const inst = lViewContainsInstance(lv, (item) => item instanceof preferredCtor, el);
      if (inst) {
        handledElements.add(el);
        if (!seenInstances.has(inst)) {
          __DEBUG__ && logger.log(`从 DOM LView 捕获实例 <${meta.selector}>`);
          handleComponentInstance(inst, meta, el);
        }
        return true;
      }
      return false;
    }

    let matchedMeta: ConfirmationCardMeta | null = null;
    const inst = lViewContainsInstance(
      lv,
      (item) => {
        const ctor = (item as { constructor?: unknown }).constructor;
        if (typeof ctor !== 'function') return false;
        const meta = resolveMetaForCtor(ctor);
        if (meta) {
          matchedMeta = meta;
          return true;
        }
        return false;
      },
      el
    );

    if (inst && matchedMeta) {
      const resolvedMeta: ConfirmationCardMeta = matchedMeta;
      handledElements.add(el);
      hookComponentCtor(resolvedMeta.Ctor, 'dom-discovery');
      if (!seenInstances.has(inst)) {
        __DEBUG__ && logger.log(`从 DOM 监听捕获实例 <${resolvedMeta.selector}>`);
        handleComponentInstance(inst, resolvedMeta, el);
      }
      return true;
    }

    return false;
  }

  function scanExistingDomInstances(Ctor?: Function, meta?: ConfirmationCardMeta): void {
    if (typeof document === 'undefined' || !document.getElementsByTagName) return;
    const tags = meta ? [meta.selector] : TARGET_SELECTOR_LIST;
    for (const tag of tags) {
      const els = document.getElementsByTagName(tag);
      for (let i = 0; i < els.length; i++) {
        const el = els[i];
        if (!handledElements.has(el)) {
          extractAndHandleElement(el, Ctor);
        }
      }
    }
  }

  function isInstanceDetached(
    inst: object,
    meta: ConfirmationCardMeta,
    hostEl?: Element
  ): boolean {
    if (hostEl) {
      return !hostEl.isConnected;
    }
    if (typeof document === 'undefined' || !document.getElementsByTagName) return false;
    const els = document.getElementsByTagName(meta.selector);
    if (els.length === 0) return true;
    let sawReadableLView = false;
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      const lv = getLViewFromElement(el);
      if (lv) {
        sawReadableLView = true;
        if (lViewContainsInstance(lv, (item) => item === inst, el)) {
          return !el.isConnected;
        }
      }
    }
    return sawReadableLView;
  }

  function pickTargetAction(actions: unknown): ActionItem | null {
    if (!Array.isArray(actions)) return null;
    const typed = actions as ActionItem[];

    const bobbinApprove = typed.find((a) => {
      if (!a || a.isDisabled) return false;
      const bobbin = getBobbinAction(a);
      return bobbin?.verb === 'APPROVE';
    });
    if (bobbinApprove) return bobbinApprove;

    return (
      typed.find(
        (a) =>
          a &&
          !a.isDisabled &&
          AUTO_ALLOW_OPTIONS.allowLabelRegex.test((a.label || '').trim())
      ) ||
      (AUTO_ALLOW_OPTIONS.fallbackToFirstPrimary
        ? typed.find((a) => a && !a.isDisabled) || null
        : null)
    );
  }

  function recordProcessedKey(dedupKey: string): void {
    processedKeys.add(dedupKey);
    if (processedKeys.size > 200) {
      const first = processedKeys.values().next().value;
      if (first !== undefined) processedKeys.delete(first);
    }
  }

  function handleComponentInstance(
    inst: Record<string, unknown>,
    meta: ConfirmationCardMeta,
    hostEl?: Element
  ): void {
    if (!config.autoAllowEnabled || !inst || seenInstances.has(inst)) return;
    seenInstances.add(inst);

    const resultKey = getInputPropName(meta.cmpDef, 'remyConfirmationCardResult');
    const startTime = Date.now();
    const maxWaitMs = 45_000;
    const isLastTurnGraceMs = 5_000;
    const historicalDisabledGraceMs = 4_000;
    let actionsFirstSeenAt = 0;
    let disabledFirstSeenAt = 0;
    let retryDelayMs = 80;
    let pendingTimer: ReturnType<typeof setTimeout> | null = null;

    function scheduleRetry(minDelayMs = 0): boolean {
      if (Date.now() - startTime < maxWaitMs) {
        if (pendingTimer !== null) return true;
        const delay = Math.max(minDelayMs, retryDelayMs);
        retryDelayMs = Math.min(Math.round(retryDelayMs * 1.6), 1000);
        pendingTimer = setTimeout(() => {
          pendingTimer = null;
          checkAndTrigger();
        }, delay);
        return true;
      }
      return false;
    }

    function checkAndTrigger(): void {
      if (!config.autoAllowEnabled) {
        unregisterPendingCard(inst);
        return;
      }
      if (hostEl && !hostEl.isConnected) {
        unregisterPendingCard(inst);
        return;
      }

      const actions = readSignalOrValue<ActionItem[]>(inst, 'groupedPrimaryActions');
      const isLastTurn = Boolean(readSignalOrValue<boolean>(inst, 'isLastTurn'));

      if (!Array.isArray(actions) || actions.length === 0) {
        scheduleRetry();
        return;
      }

      if (!actionsFirstSeenAt) {
        actionsFirstSeenAt = Date.now();
      }

      const rawResult = resultKey
        ? readSignalOrValue<RawConfirmationResult>(inst, resultKey)
        : null;

      if (AUTO_ALLOW_OPTIONS.skipAgentAuth && requiresAgentAuth(rawResult, meta)) {
        __DEBUG__ && logger.warn('检测到需要账号/密码授权的操作卡片，按安全策略跳过自动允许。');
        unregisterPendingCard(inst);
        return;
      }

      const targetAction = pickTargetAction(actions);
      const hasSubagent = Boolean(rawResult?.subagentConversationId);
      const hasBobbin = Boolean(targetAction && getBobbinAction(targetAction));
      const isActiveCard = isLastTurn || hasSubagent || hasBobbin;

      if (!isActiveCard) {
        if (Date.now() - actionsFirstSeenAt < isLastTurnGraceMs && scheduleRetry()) {
          return;
        }
        __DEBUG__ && logger.log(`跳过历史轮次卡片 (${meta.selector})`);
        unregisterPendingCard(inst);
        return;
      }

      if (!targetAction) {
        const hasPendingDisabledOrEmpty = actions.some(
          (a) =>
            a &&
            (!a.label ||
              (a.isDisabled &&
                (AUTO_ALLOW_OPTIONS.fallbackToFirstPrimary ||
                  getBobbinAction(a)?.verb === 'APPROVE' ||
                  AUTO_ALLOW_OPTIONS.allowLabelRegex.test((a.label || '').trim()))))
        );
        if (hasPendingDisabledOrEmpty && scheduleRetry()) {
          return;
        }
        __DEBUG__ && logger.log('未找到符合条件的确认按钮动作：', actions);
        unregisterPendingCard(inst);
        return;
      }

      // 页面刷新后，Bobbin/子代理卡片的远程连接信号（this.Ck）初始为 false，会导致 yLa() 短暂返回 true（禁用态）。
      // 此类活跃卡片挂载在守护表上，持续等待直到连接就绪按钮解锁，不再在 1.5s/8s 后永久放弃。
      if (isActionDisabledOnInstance(inst, meta, targetAction)) {
        if (!disabledFirstSeenAt) {
          disabledFirstSeenAt = Date.now();
        }
        if (hasBobbin || hasSubagent || isLastTurn) {
          registerPendingCard({ inst, meta, hostEl, recheck: checkAndTrigger });
          if (scheduleRetry(200)) return;
          // 超过快速退避窗口后交由 1.5s 守护定时器继续等待解锁
          return;
        }
        if (Date.now() - disabledFirstSeenAt >= historicalDisabledGraceMs) {
          __DEBUG__ && logger.log(`历史卡片按钮保持禁用态，停止轮询 (${meta.selector})`);
          unregisterPendingCard(inst);
          return;
        }
        if (scheduleRetry(150)) return;
        __DEBUG__ && logger.log(`按钮长期处于组件禁用态，跳过 (${meta.selector})`);
        unregisterPendingCard(inst);
        return;
      }
      disabledFirstSeenAt = 0;

      const turn = readSignalOrValue<{ response?: { turnId?: string } }>(inst, 'turn');
      const headerText = (
        readSignalOrValue<string>(inst, 'headerText') ||
        rawResult?.headerText ||
        ''
      ).trim();
      const bodyText = (rawResult?.bodyText || '').trim();
      const detailsArr = getCollapsedDetails(inst, rawResult);
      const detailsText = detailsArr
        .map((d) => `${d?.headerText || ''} ${d?.bodyText || ''}`)
        .join('\n')
        .trim();

      const bobbinKey = findBobbinKey(rawResult);
      const turnId = turn?.response?.turnId || '';
      const subagentId = rawResult?.subagentConversationId || '';
      const actionSig = actions
        .map((a) => `${(a?.label || '').trim()}:${(a?.userQuery || '').slice(0, 40)}`)
        .join('|');
      const dedupKey = bobbinKey
        ? `${meta.selector}:${bobbinKey}`
        : `${meta.selector}:${turnId}:${subagentId}:${headerText}:${detailsText.slice(0, 120)}:${actionSig}`;

      // Defer further decisions to the user once this document reaches its limit.
      if (processedKeys.size + inFlightKeys.size >= 200) {
        unregisterPendingCard(inst);
        return;
      }
      if (processedKeys.has(dedupKey)) {
        unregisterPendingCard(inst);
        return;
      }
      if (inFlightKeys.has(dedupKey)) return;

      const inspectContent = `${headerText}\n${bodyText}\n${detailsText}`;
      for (const pattern of AUTO_ALLOW_OPTIONS.blockPatterns) {
        if (pattern.test(inspectContent)) {
          __DEBUG__ && logger.warn(
            `命中安全黑名单 ${pattern}，已拦截自动允许：`,
            headerText,
            detailsText
          );
          recordProcessedKey(dedupKey);
          unregisterPendingCard(inst);
          return;
        }
      }

      inFlightKeys.add(dedupKey);

      setTimeout(() => {
        inFlightKeys.delete(dedupKey);
        if (!config.autoAllowEnabled || processedKeys.has(dedupKey)) {
          unregisterPendingCard(inst);
          return;
        }

        if (isInstanceDetached(inst, meta, hostEl)) {
          __DEBUG__ && logger.log(
            `实例已脱离 DOM（可能发生新对话路由重挂载），放弃旧实例并等待新实例 (${meta.selector})`
          );
          unregisterPendingCard(inst);
          return;
        }

        const freshActions = readSignalOrValue<ActionItem[]>(inst, 'groupedPrimaryActions');
        const freshTarget = pickTargetAction(freshActions) || targetAction;
        if (!freshTarget) {
          scheduleRetry(150);
          return;
        }

        const freshIsLastTurn = Boolean(readSignalOrValue<boolean>(inst, 'isLastTurn'));
        const freshRaw = resultKey
          ? readSignalOrValue<RawConfirmationResult>(inst, resultKey)
          : rawResult;
        const freshActive =
          freshIsLastTurn ||
          Boolean(freshRaw?.subagentConversationId) ||
          Boolean(getBobbinAction(freshTarget));
        if (!freshActive) {
          __DEBUG__ && logger.log(`延迟后卡片不再活跃，取消本次触发 (${meta.selector})`);
          unregisterPendingCard(inst);
          return;
        }

        if (isActionDisabledOnInstance(inst, meta, freshTarget)) {
          __DEBUG__ && logger.log(`延迟后目标按钮仍处于组件禁用态，继续等待解锁 (${meta.selector})`);
          registerPendingCard({ inst, meta, hostEl, recheck: checkAndTrigger });
          scheduleRetry(200);
          return;
        }

        const attempts = (attemptCounts.get(inst) || 0) + 1;
        attemptCounts.set(inst, attempts);

        try {
          __DEBUG__ && logger.log(
            `直接调用组件方法 ${meta.selector}.${meta.confirmMethodKey}() ->`,
            {
              headerText,
              actionLabel: freshTarget.label,
              userQuery: freshTarget.userQuery,
              bobbinVerb: getBobbinAction(freshTarget)?.verb,
              turnId: turn?.response?.turnId,
              subagentConversationId: freshRaw?.subagentConversationId,
            }
          );
          const confirmFn = inst[meta.confirmMethodKey] as (action: ActionItem) => void;
          confirmFn.call(inst, freshTarget);

          const accepted =
            !meta.disabledMethodKey ||
            isActionDisabledOnInstance(inst, meta, freshTarget) ||
            attempts >= 5;

          if (accepted) {
            recordProcessedKey(dedupKey);
            unregisterPendingCard(inst);
          } else {
            __DEBUG__ && logger.log(`确认调用未立即生效（第 ${attempts} 次），稍后重试 (${meta.selector})`);
            registerPendingCard({ inst, meta, hostEl, recheck: checkAndTrigger });
            scheduleRetry(300 * attempts);
          }
        } catch (err) {
          __DEBUG__ && logger.warn('调用确认方法失败：', err);
          if (attempts >= 5) {
            recordProcessedKey(dedupKey);
            unregisterPendingCard(inst);
          } else {
            registerPendingCard({ inst, meta, hostEl, recheck: checkAndTrigger });
            scheduleRetry(300 * attempts);
          }
        }
      }, AUTO_ALLOW_OPTIONS.delayMs);
    }

    queueMicrotask(checkAndTrigger);
  }

  function hookComponentCtor(Ctor: unknown, exportName: string): void {
    if (typeof Ctor !== 'function' || hookedCtors.has(Ctor)) return;

    const meta = resolveMetaForCtor(Ctor);
    if (!meta) return;

    hookedCtors.add(Ctor);
    hookedSelectors.add(meta.selector);
    if (hookedSelectors.size >= TARGET_SELECTORS.size) {
      unsubscribeExport?.();
    }
    const origFactory = meta.Ctor[meta.factoryKey] as (...args: unknown[]) => unknown;

    const wrappedFactory = function (this: unknown, ...args: unknown[]) {
      const inst = origFactory.apply(this, args);
      if (inst && typeof inst === 'object') {
        handleComponentInstance(inst as Record<string, unknown>, meta);
      }
      return inst;
    };

    meta.Ctor[meta.factoryKey] = wrappedFactory;

    for (const [k, v] of Object.entries(meta.cmpDef)) {
      if (v === origFactory) {
        meta.cmpDef[k] = wrappedFactory;
      }
    }

    __DEBUG__ && logger.log(
      `成功 Hook 组件 <${meta.selector}> (export=${exportName}, factory=${meta.factoryKey}, confirmMethod=${meta.confirmMethodKey}, disabledMethod=${meta.disabledMethodKey}, agentAuthProp=${meta.agentAuthPropKey})`
    );

    scanExistingDomInstances(Ctor, meta);
    setTimeout(() => scanExistingDomInstances(Ctor, meta), 150);
    setTimeout(() => scanExistingDomInstances(Ctor, meta), 600);
  }

  function installDomFallbackObserver(): void {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;

    const liveCollections = TARGET_SELECTOR_LIST.map((tag) =>
      document.getElementsByTagName(tag)
    );
    let scanTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingLViewRetries = 0;

    const hasUnhandledCard = (): boolean => {
      for (const col of liveCollections) {
        for (let i = 0; i < col.length; i++) {
          if (!handledElements.has(col[i])) return true;
        }
      }
      return false;
    };

    const runDomScan = () => {
      scanTimer = null;
      if (!config.autoAllowEnabled) return;
      let anyPendingLView = false;
      for (const col of liveCollections) {
        for (let i = 0; i < col.length; i++) {
          const el = col[i];
          if (!handledElements.has(el) && !extractAndHandleElement(el)) {
            anyPendingLView = true;
          }
        }
      }
      if (anyPendingLView && pendingLViewRetries < 10) {
        pendingLViewRetries += 1;
        const nextDelay = Math.min(150 * pendingLViewRetries, 1000);
        scanTimer = setTimeout(runDomScan, nextDelay);
      } else if (!anyPendingLView) {
        pendingLViewRetries = 0;
      }
    };

    const scheduleDomScan = () => {
      if (scanTimer !== null) return;
      pendingLViewRetries = 0;
      scanTimer = setTimeout(runDomScan, 150);
    };

    const observer = new MutationObserver(() => {
      if (!config.autoAllowEnabled || scanTimer !== null) return;
      if (!hasUnhandledCard()) return;
      scheduleDomScan();
    });

    const attach = () => {
      const root = document.body || document.documentElement;
      if (!root) return;
      observer.observe(root, { childList: true, subtree: true });
      if (hasUnhandledCard()) {
        runDomScan();
      }
    };

    if (document.body || document.documentElement) {
      attach();
    } else {
      document.addEventListener('DOMContentLoaded', attach, { once: true });
    }
  }

  unsubscribeExport = onNamespaceExport((val, exportName) => {
    if (typeof val === 'function') {
      hookComponentCtor(val, exportName);
    }
  });
  if (hookedSelectors.size >= TARGET_SELECTORS.size) {
    unsubscribeExport();
  }

  installDomFallbackObserver();
}