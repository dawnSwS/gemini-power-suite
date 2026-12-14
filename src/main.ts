import pkg from '../package.json';
import { isTopFrame, pageWin } from './core/window';
import { loadConfig, registerMenu, saveConfigValue } from './core/config';
import { initUploadShortcut } from './modules/upload-shortcut';
import { initAutoAllow } from './modules/auto-allow';
import { initDowngradeBlocker } from './modules/downgrade-blocker';
import { initForceEdit } from './modules/force-edit';
import { initAutoRefresh, promptAutoRefreshInterval } from './modules/auto-refresh';
import { loadMismatchSnapshots } from './modules/downgrade-blocker/mismatch-monitor';

function bootstrap(): void {
  if (!isTopFrame()) return;

  const config = loadConfig();

  // 1. document-start 阶段立即执行核心 Hook
  initUploadShortcut(config.uploadShortcutEnabled);
  initAutoAllow(config);
  initDowngradeBlocker(config);

  // 2. DOM 就绪后挂载历史消息编辑与附件增强 UI，并启动定时刷新守护
  initForceEdit(config.forceEditEnabled);
  const autoRefreshHandle = initAutoRefresh(config);

  // 3. 注册统一油猴菜单开关
  registerMenu(
    `自动允许确认卡片：${config.autoAllowEnabled ? '✅ 已开启' : '⏸️ 已关闭'}（点击切换）`,
    () => {
      config.autoAllowEnabled = !config.autoAllowEnabled;
      saveConfigValue('autoAllowEnabled', config.autoAllowEnabled);
      location.reload();
    }
  );

  registerMenu(
    `防模型自动降级：${config.guardEnabled ? '✅ 已开启' : '⏸️ 已关闭'}（点击切换）`,
    () => {
      pageWin.__GEMINI_BLOCKER__?.toggle();
      location.reload();
    }
  );

  registerMenu(
    `发送对话强制 NEON 模型：${config.forceNeonOnSend ? '✅ 已开启' : '⏸️ 已关闭'}（点击切换）`,
    () => {
      pageWin.__GEMINI_BLOCKER__?.setForceNeonOnSend(!config.forceNeonOnSend);
      location.reload();
    }
  );

  registerMenu(
    `切换历史会话保持锁定：${config.blockReason5 ? '✅ 已开启' : '⏸️ 已关闭'}`,
    () => {
      pageWin.__GEMINI_BLOCKER__?.setBlockReason5(!config.blockReason5);
      location.reload();
    }
  );

  registerMenu(
    `定时自动刷新（每 ${config.autoRefreshIntervalMinutes} 分钟）：${config.autoRefreshEnabled ? '✅ 已开启' : '⏸️ 已关闭'}（点击切换）`,
    () => {
      config.autoRefreshEnabled = !config.autoRefreshEnabled;
      saveConfigValue('autoRefreshEnabled', config.autoRefreshEnabled);
      location.reload();
    }
  );

  registerMenu(
    `设置定时刷新间隔（当前 ${config.autoRefreshIntervalMinutes} 分钟）`,
    () => {
      promptAutoRefreshInterval(config);
    }
  );

  registerMenu(
    `上传文件快捷键 (Ctrl/⌘+U)：${config.uploadShortcutEnabled ? '✅ 已开启' : '⏸️ 已关闭'}`,
    () => {
      config.uploadShortcutEnabled = !config.uploadShortcutEnabled;
      saveConfigValue('uploadShortcutEnabled', config.uploadShortcutEnabled);
      location.reload();
    }
  );

  registerMenu(
    `历史消息与附件编辑：${config.forceEditEnabled ? '✅ 已开启' : '⏸️ 已关闭'}`,
    () => {
      config.forceEditEnabled = !config.forceEditEnabled;
      saveConfigValue('forceEditEnabled', config.forceEditEnabled);
      location.reload();
    }
  );

  registerMenu('打印防降级状态与日志', () => {
    pageWin.__GEMINI_BLOCKER__?.exportLogs();
  });

  const savedMismatchCount = loadMismatchSnapshots().length;
  registerMenu(`导出模型异常诊断快照（已保存 ${savedMismatchCount} 条）`, () => {
    pageWin.__GEMINI_BLOCKER__?.exportSnapshots();
  });

  pageWin.__GEMINI_POWER_SUITE__ = {
    version: pkg.version,
    modules: {
      autoAllow: config.autoAllowEnabled,
      downgradeBlocker: config.guardEnabled,
      forceNeonOnSend: config.forceNeonOnSend,
      autoRefresh: config.autoRefreshEnabled,
      uploadShortcut: config.uploadShortcutEnabled,
      forceEdit: config.forceEditEnabled,
    },
    blocker: pageWin.__GEMINI_BLOCKER__,
    autoRefresh: autoRefreshHandle,
  };
}

bootstrap();
