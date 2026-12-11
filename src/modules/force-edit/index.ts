import editorCss from './editor.css?inline';
import { createLogger } from '../../core/logger';
import {
  ATTACH_ICON_PATH,
  EDIT_ICON_PATH,
  createSvgIcon,
  openUnifiedEditor,
} from './editor-panel';

const STYLE_ID = 'gm-force-edit-styles';
const logger = createLogger('ForceEdit');

function injectStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = editorCss;
  (document.head || document.documentElement).appendChild(style);
}

function enhanceUserQueryElement(uqcEl: Element): void {
  const container = uqcEl.querySelector('.user-query-container');
  if (!container) return;

  const nativeEditBtn = uqcEl.querySelector('[data-test-id="prompt-edit-button"]');

  if (!nativeEditBtn) {
    const hasFilePreview = !!uqcEl.querySelector(
      'user-query-file-carousel, user-query-file-preview'
    );
    if (!hasFilePreview) return;

    if (!uqcEl.querySelector('.gm-injected-actions')) {
      const bar = document.createElement('div');
      bar.className = 'gm-injected-actions';

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'gm-action-btn';
      editBtn.setAttribute('data-test-id', 'gm-force-edit-button');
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
    const staleBar = uqcEl.querySelector('.gm-injected-actions');
    if (staleBar) staleBar.remove();

    const actionsHost =
      uqcEl.querySelector('.luminous-actions-container') || nativeEditBtn.parentElement;
    if (actionsHost && !actionsHost.querySelector('.gm-companion-btn')) {
      const attachEditBtn = document.createElement('button');
      attachEditBtn.type = 'button';
      attachEditBtn.className = 'gm-action-btn gm-companion-btn';
      attachEditBtn.setAttribute('aria-label', '修改此轮对话的附件与提示');
      attachEditBtn.title = '修改此轮对话的附件与提示';
      attachEditBtn.appendChild(createSvgIcon(ATTACH_ICON_PATH));
      attachEditBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openUnifiedEditor(uqcEl);
      });
      actionsHost.appendChild(attachEditBtn);
    }
  }
}

export function initForceEdit(enabled: boolean): void {
  if (!enabled) return;

  const start = () => {
    let scanScheduled = false;

    const scheduleScan = () => {
      if (scanScheduled) return;
      scanScheduled = true;
      requestAnimationFrame(() => {
        scanScheduled = false;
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
      });
    };

    const observer = new MutationObserver(scheduleScan);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });

    logger.info('已加载（TrustedHTML 安全模式）');
    scheduleScan();
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
}
