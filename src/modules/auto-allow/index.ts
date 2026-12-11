import type { SuiteConfig } from '../../core/config';
import { createLogger } from '../../core/logger';
import { onNamespaceExport } from '../../core/bard-namespace';
import {
  findIvyComponentBySelectors,
  getInputPropName,
  readSignalOrValue,
  type IvyComponentMeta,
} from '../../core/angular-ivy';

interface ActionItem {
  label?: string;
  isDisabled?: boolean;
  userQuery?: string;
}

interface ConfirmationCardMeta extends IvyComponentMeta {
  factoryKey: string;
  confirmMethodKey: string;
}

interface RawConfirmationResult {
  requiresAgentAuthentication?: boolean;
  headerText?: string;
  collapsedDetails?: Array<{ headerText?: string; bodyText?: string }>;
  subagentConversationId?: string;
}

const TARGET_SELECTORS = new Set([
  'remy-confirmation-card',
  'remy-confirmation-card-v2',
]);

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

export function initAutoAllow(config: SuiteConfig): void {
  if (!config.autoAllowEnabled) return;
  const hookedCtors = new WeakSet<Function>();
  const hookedSelectors = new Set<string>();
  const seenInstances = new WeakSet<object>();
  const inFlightKeys = new Set<string>();
  const processedKeys = new Set<string>();
  let unsubscribeExport: (() => void) | null = null;

  function findConfirmMethodKey(Ctor: Function): string | null {
    const proto = Ctor.prototype as Record<string, unknown> | undefined;
    if (!proto) return null;
    const protoKeys = Object.getOwnPropertyNames(proto);

    for (const key of protoKeys) {
      if (key === 'constructor') continue;
      const fn = proto[key];
      if (typeof fn !== 'function') continue;
      const src = Function.prototype.toString.call(fn);
      if (src.includes('userQuery') && src.includes('requiresAgentAuthentication')) {
        return key;
      }
    }

    for (const key of protoKeys) {
      if (key === 'constructor') continue;
      const fn = proto[key];
      if (typeof fn !== 'function') continue;
      const src = Function.prototype.toString.call(fn);
      if (src.includes('userQuery') && src.includes('isDisabled') && src.includes('output')) {
        return key;
      }
    }

    return null;
  }

  function scanExistingDomInstances(Ctor: Function, meta: ConfirmationCardMeta): void {
    if (typeof document === 'undefined' || !document.querySelectorAll) return;
    const els = document.querySelectorAll(meta.selector);
    for (const el of els) {
      const ctx = el.__ngContext__;
      if (!Array.isArray(ctx)) continue;
      for (const item of ctx) {
        if (item && typeof item === 'object' && item instanceof Ctor) {
          __DEBUG__ && logger.log(`从现有 DOM 中补捕获首次渲染实例 <${meta.selector}>`);
          handleComponentInstance(item as Record<string, unknown>, meta);
        }
      }
    }
  }

  function isInstanceDetached(inst: object, meta: ConfirmationCardMeta): boolean {
    if (typeof document === 'undefined' || !document.querySelectorAll) return false;
    const els = document.querySelectorAll(meta.selector);
    if (els.length === 0) return true;
    let sawReadableContext = false;
    for (const el of els) {
      const ctx = el.__ngContext__;
      if (Array.isArray(ctx)) {
        sawReadableContext = true;
        if (ctx.includes(inst)) {
          return !el.isConnected;
        }
      }
    }
    return sawReadableContext;
  }

  function pickTargetAction(actions: unknown): ActionItem | null {
    if (!Array.isArray(actions)) return null;
    const typed = actions as ActionItem[];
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

  function handleComponentInstance(
    inst: Record<string, unknown>,
    meta: ConfirmationCardMeta
  ): void {
    if (!config.autoAllowEnabled || !inst || seenInstances.has(inst)) return;
    seenInstances.add(inst);

    const resultKey = getInputPropName(meta.cmpDef, 'remyConfirmationCardResult');
    const startTime = Date.now();
    const maxWaitMs = 6000;
    const isLastTurnGraceMs = 1500;
    let actionsFirstSeenAt = 0;

    function scheduleRetry(): boolean {
      if (Date.now() - startTime < maxWaitMs) {
        setTimeout(checkAndTrigger, 80);
        return true;
      }
      return false;
    }

    function checkAndTrigger(): void {
      if (!config.autoAllowEnabled) return;

      const actions = readSignalOrValue<ActionItem[]>(inst, 'groupedPrimaryActions');
      const isLastTurn = readSignalOrValue<boolean>(inst, 'isLastTurn');

      if (!Array.isArray(actions) || actions.length === 0) {
        scheduleRetry();
        return;
      }

      if (!actionsFirstSeenAt) {
        actionsFirstSeenAt = Date.now();
      }

      if (!isLastTurn) {
        if (Date.now() - actionsFirstSeenAt < isLastTurnGraceMs && scheduleRetry()) {
          return;
        }
        __DEBUG__ && logger.log(`跳过历史轮次卡片 (${meta.selector})`);
        return;
      }

      const rawResult = resultKey
        ? readSignalOrValue<RawConfirmationResult>(inst, resultKey)
        : null;
      if (AUTO_ALLOW_OPTIONS.skipAgentAuth && rawResult?.requiresAgentAuthentication) {
        __DEBUG__ && logger.warn('检测到需要账号/密码授权的操作卡片，按安全策略跳过自动允许。');
        return;
      }

      const turn = readSignalOrValue<{ response?: { turnId?: string } }>(inst, 'turn');
      const headerText = (
        readSignalOrValue<string>(inst, 'headerText') ||
        rawResult?.headerText ||
        ''
      ).trim();
      const detailsArr =
        readSignalOrValue<Array<{ headerText?: string; bodyText?: string }>>(
          inst,
          'collapsedDetails'
        ) ||
        rawResult?.collapsedDetails ||
        [];
      const detailsText = Array.isArray(detailsArr)
        ? detailsArr
            .map((d) => `${d?.headerText || ''} ${d?.bodyText || ''}`)
            .join('\n')
            .trim()
        : '';

      const dedupKey =
        turn?.response?.turnId ||
        rawResult?.subagentConversationId ||
        `${meta.selector}:${headerText}:${detailsText.slice(0, 120)}`;

      // Defer further decisions to the user once this document reaches its limit.
      if (processedKeys.size + inFlightKeys.size >= 200) return;
      if (processedKeys.has(dedupKey) || inFlightKeys.has(dedupKey)) return;

      const inspectContent = `${headerText}\n${detailsText}`;
      for (const pattern of AUTO_ALLOW_OPTIONS.blockPatterns) {
        if (pattern.test(inspectContent)) {
          __DEBUG__ && logger.warn(
            `命中安全黑名单 ${pattern}，已拦截自动允许：`,
            headerText,
            detailsText
          );
          processedKeys.add(dedupKey);
          if (processedKeys.size > 200) { const first = processedKeys.values().next().value; if (first !== undefined) processedKeys.delete(first); }
          return;
        }
      }

      const targetAction = pickTargetAction(actions);
      if (!targetAction) {
        const hasPendingDisabledOrEmpty = actions.some(
          (a) =>
            a &&
            (!a.label ||
              (a.isDisabled &&
                (AUTO_ALLOW_OPTIONS.fallbackToFirstPrimary ||
                  AUTO_ALLOW_OPTIONS.allowLabelRegex.test((a.label || '').trim()))))
        );
        if (hasPendingDisabledOrEmpty && scheduleRetry()) {
          return;
        }
        __DEBUG__ && logger.log('未找到符合条件的确认按钮动作：', actions);
        return;
      }

      inFlightKeys.add(dedupKey);

      setTimeout(() => {
        inFlightKeys.delete(dedupKey);
        if (!config.autoAllowEnabled || processedKeys.has(dedupKey)) return;

        if (isInstanceDetached(inst, meta)) {
          __DEBUG__ && logger.log(
            `实例已脱离 DOM（可能发生新对话路由重挂载），放弃旧实例并等待新实例 (${meta.selector})`
          );
          return;
        }

        if (!readSignalOrValue<boolean>(inst, 'isLastTurn')) {
          __DEBUG__ && logger.log(`延迟后 isLastTurn 变为 false，取消本次触发 (${meta.selector})`);
          return;
        }

        const freshActions = readSignalOrValue<ActionItem[]>(inst, 'groupedPrimaryActions');
        const freshTarget = pickTargetAction(freshActions) || targetAction;
        if (!freshTarget || freshTarget.isDisabled) {
          __DEBUG__ && logger.log('延迟后目标按钮不可用，稍后重试');
          scheduleRetry();
          return;
        }

        processedKeys.add(dedupKey);
        try {
          __DEBUG__ && logger.log(
            `直接调用组件方法 ${meta.selector}.${meta.confirmMethodKey}() ->`,
            {
              headerText,
              actionLabel: freshTarget.label,
              userQuery: freshTarget.userQuery,
              turnId: turn?.response?.turnId,
            }
          );
          const confirmFn = inst[meta.confirmMethodKey] as (action: ActionItem) => void;
          confirmFn.call(inst, freshTarget);
        } catch (err) {
          __DEBUG__ && logger.warn('调用确认方法失败：', err);
          processedKeys.delete(dedupKey);
        }
      }, AUTO_ALLOW_OPTIONS.delayMs);
    }

    queueMicrotask(checkAndTrigger);
  }

  function hookComponentCtor(Ctor: unknown, exportName: string): void {
    if (typeof Ctor !== 'function' || hookedCtors.has(Ctor)) return;

    const baseMeta = findIvyComponentBySelectors(Ctor, TARGET_SELECTORS);
    if (!baseMeta || !baseMeta.factoryKey) return;

    const confirmMethodKey = findConfirmMethodKey(Ctor);
    if (!confirmMethodKey) return;

    const meta: ConfirmationCardMeta = {
      ...baseMeta,
      factoryKey: baseMeta.factoryKey,
      confirmMethodKey,
    };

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
      `成功 Hook 组件 <${meta.selector}> (export=${exportName}, factory=${meta.factoryKey}, confirmMethod=${meta.confirmMethodKey})`
    );

    scanExistingDomInstances(Ctor, meta);
    setTimeout(() => scanExistingDomInstances(Ctor, meta), 150);
  }

  unsubscribeExport = onNamespaceExport((val, exportName) => {
    if (typeof val === 'function') {
      hookComponentCtor(val, exportName);
    }
  });
  if (hookedSelectors.size >= TARGET_SELECTORS.size) {
    unsubscribeExport();
  }
}
