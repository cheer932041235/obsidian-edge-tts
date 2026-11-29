// 测试用的 obsidian 模块桩：被测的纯逻辑层只在类型位置引用这些名字，
// 打包测试时通过 esbuild alias 指到这里，避免拉起真实 Obsidian 环境
export const Platform = { isMobile: false };

export class Notice {
  constructor(_message?: string, _timeout?: number) { /* 测试中不弹通知 */ }
}

export class MarkdownView { }
export class ItemView { }
export class Plugin { }
export class PluginSettingTab { }
export class Setting { }
export class TFile { }
export class FileSystemAdapter { }
export class WorkspaceLeaf { }
export class Editor { }

export function setIcon(): void { /* noop */ }
export function normalizePath(p: string): string { return p; }
export function getLanguage(): string { return 'zh'; }
