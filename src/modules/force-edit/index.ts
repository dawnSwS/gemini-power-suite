import editorCss from './editor.css?inline';
import { createLogger } from '../../core/logger';
import {
  ATTACH_ICON_PATH,
  EDIT_ICON_PATH,
  createSvgIcon,
  openUnifiedEditor,
} from './editor-panel';

const STYLE_ID = 'g-s';
const logger = createLogger('ForceEdit');

function injectStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  (document.head || document.documentElement).appendChild(style);
  if (editorCss.startsWith('gz:')) {
    const raw = Uint8Array.from(atob(editorCss.slice(3)), (c) => c.charCodeAt(0));
    new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip')))
      .text()
      .then((css) => {
        style.textContent = css;
      });
  } else {
    style.textContent = editorCss;
  }
}

const companionButtons = new WeakMap<Element, WeakRef<Element>>();

function enhanceUserQueryElement(uqcEl: Element): void {
  const existingButton = companionButtons.get(uqcEl)?.deref();
  if (existingButton && uqcEl.contains(existingButton)) return;
  const container = uqcEl.querySelector('.user-query-container');
  if (!container) return;

  const nativeEditBtn = uqcEl.querySelector('[data-test-id="prompt-edit-button"]');

  if (!nativeEditBtn) {
    if (uqcEl.querySelector('.g-ia')) return;
    const hasFilePreview = !!uqcEl.querySelector(
      'user-query-file-carousel, user-query-file-preview'
    );
    if (!hasFilePreview) return;

    {
      const bar = document.createElement('div');
      bar.className = 'g-ia';

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'g-ab';
      editBtn.setAttribute('data-test-id', 'g-eb');
      editBtn.setAttribute('aria-label', '修改提示与附件');
      editBtn.title = '修改提示与附件（油猴脚本强制开启）';
      editBtn.appendChild(createSvgIcon(EDIT_ICON_PATH));
      editBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openUnifiedEditor(uqcEl);
      });

      bar.appendChild(editBtn);
      container.appendChild(bar);
    }
  } else {
    const staleBar = uqcEl.querySelector('.g-ia');
    if (staleBar) staleBar.remove();

    const actionsHost =
      uqcEl.querySelector('.luminous-actions-container') || nativeEditBtn.parentElement;
    if (actionsHost && !actionsHost.querySelector('.g-cb')) {
      const attachEditBtn = document.createElement('button');
      attachEditBtn.type = 'button';
      attachEditBtn.className = 'g-ab g-cb';
      attachEditBtn.setAttribute('aria-label', '修改此轮对话的附件与提示');
      attachEditBtn.title = '修改此轮对话的附件与提示';
      attachEditBtn.appendChild(createSvgIcon(ATTACH_ICON_PATH));
      attachEditBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openUnifiedEditor(uqcEl);
      });
      actionsHost.appendChild(attachEditBtn);
      companionButtons.set(uqcEl, new WeakRef(attachEditBtn));
    }
  }
}

export function initForceEdit(enabled: boolean): void {
  if (!enabled) return;

  const start = () => {
    let scanTimer: ReturnType<typeof setTimeout> | null = null;

    const runScan = () => {
      scanTimer = null;
      try {
        injectStyles();
        document.querySelectorAll('user-query-content').forEach((el) => {
          try {
            enhanceUserQueryElement(el);
          } catch (err) {
            logger.error('渲染按钮失败:', err);
          }
        });
      } catch (err) {
        logger.error('扫描异常:', err);
      }
    };

    const scheduleScan = () => {
      if (scanTimer !== null) return;
      scanTimer = setTimeout(runScan, 250);
    };

    const observer = new MutationObserver((records) => {
      if (scanTimer !== null) return;
      for (const rec of records) {
        for (const node of rec.addedNodes) {
          if (node.nodeType === 1) {
            scheduleScan();
            return;
          }
        }
      }
    });
    observer.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
    });

    __DEBUG__ && logger.info('已加载（TrustedHTML 安全模式）');
    scheduleScan();
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
}
