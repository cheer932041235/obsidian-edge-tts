import { ItemView, MarkdownView, Notice, WorkspaceLeaf, setIcon } from 'obsidian';
import type EdgeTTSPlugin from '../main';

export const VIEW_TYPE_EDGE_TTS_PLAYBACK_PANEL = 'edge-tts-playback-panel';

interface PlaybackState {
  currentTime: number;
  duration: number;
  isPlaying: boolean;
  isLoading: boolean;
}

interface PanelElements {
  badge: HTMLElement;
  noteTitle: HTMLElement;
  nowPlayingRow: HTMLElement;
  nowPlayingTitle: HTMLElement;
  timeCurrent: HTMLElement;
  timeTotal: HTMLElement;
  segment: HTMLElement;
  progress: HTMLProgressElement;
  speedValue: HTMLElement;
  speedInput: HTMLInputElement;
  presetButtons: HTMLButtonElement[];
  readNoteButton: HTMLButtonElement;
  readCursorButton: HTMLButtonElement;
  toggleIcon: HTMLElement;
  toggleLabel: HTMLElement;
  highlightButton: HTMLButtonElement;
  highlightLabel: HTMLElement;
  voiceSelect: HTMLSelectElement;
}

const SPEED_PRESETS = [0.8, 1.0, 1.2, 1.5];

// Edge TTS 免费接口里的精选中文音色（带风格说明，方便按场景挑）
const VOICE_PRESETS: { id: string; label: string }[] = [
  { id: 'zh-CN-YunjianNeural', label: '云健 · 磁性解说男声（影视解说风）' },
  { id: 'zh-CN-YunyangNeural', label: '云扬 · 新闻播报男声（央视腔）' },
  { id: 'zh-CN-YunxiNeural', label: '云希 · 年轻男声（知识口播风）' },
  { id: 'zh-CN-XiaoxiaoNeural', label: '晓晓 · 温暖女声（默认）' },
  { id: 'zh-CN-XiaoyiNeural', label: '晓伊 · 情感女声' },
  { id: 'zh-CN-YunxiaNeural', label: '云夏 · 少年感男声' },
  { id: 'zh-CN-liaoning-XiaobeiNeural', label: '晓北 · 东北话女声' },
  { id: 'zh-CN-shaanxi-XiaoniNeural', label: '晓妮 · 陕西话女声' },
];

const CUSTOM_VOICE_VALUE = '__custom__';
const AUDITION_TEXT = '大家好，这是当前音色的试听效果。注意听，这个声音将陪你读完每一篇笔记。';

export class PlaybackPanelView extends ItemView {
  private plugin: EdgeTTSPlugin;
  private els: PanelElements | null = null;
  private isDraggingSpeed = false;
  // 朗读请求的序号：防止前一次失败请求的回调把后一次请求的"生成中"状态覆盖掉
  private requestSeq = 0;
  // 是否有朗读请求在飞行中（防止双击重复触发）
  private actionInFlight = false;
  private playbackState: PlaybackState = {
    currentTime: 0,
    duration: 0,
    isPlaying: false,
    isLoading: false,
  };

  constructor(leaf: WorkspaceLeaf, plugin: EdgeTTSPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return VIEW_TYPE_EDGE_TTS_PLAYBACK_PANEL;
  }

  getDisplayText(): string {
    return '语音朗读';
  }

  getIcon(): string {
    return 'audio-lines';
  }

  async onOpen(): Promise<void> {
    this.buildPanel();
  }

  async onClose(): Promise<void> {
    this.els = null;
  }

  updatePlaybackState(state: PlaybackState): void {
    this.playbackState = state;
    this.syncPlaybackUI();
  }

  refresh(): void {
    this.refreshNoteTitle();
    this.syncPlaybackUI();
  }

  refreshNoteTitle(): void {
    this.els?.noteTitle.setText(this.getActiveNoteName());
  }

  private formatTime(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds <= 0) return '00:00';
    const minutes = Math.floor(seconds / 60);
    const rest = Math.floor(seconds % 60).toString().padStart(2, '0');
    return `${minutes.toString().padStart(2, '0')}:${rest}`;
  }

  private formatSpeed(speed: number): string {
    return `${speed.toFixed(1)}x`;
  }

  private getStatusText(): string {
    if (this.playbackState.isLoading) return '正在生成语音...';
    if (this.playbackState.isPlaying) return '正在播放';
    if (this.plugin.audioManager.isPlaybackPaused()) return '已暂停';
    return '待机';
  }

  private getTargetMarkdownView(): MarkdownView | null {
    return this.plugin.getTargetMarkdownView();
  }

  private getActiveNoteName(): string {
    const view = this.getTargetMarkdownView();
    return view?.file?.basename || '当前没有打开的笔记';
  }

  private createIconButton(parent: HTMLElement, icon: string, label: string, onClick: () => void | Promise<void>, cls = ''): HTMLButtonElement {
    const button = parent.createEl('button', { cls: `edge-tts-panel-button ${cls}`.trim() });
    const iconEl = button.createSpan({ cls: 'edge-tts-panel-button-icon' });
    setIcon(iconEl, icon);
    button.createSpan({ text: label });
    // 阻止按钮抢走编辑器焦点，否则"从光标处朗读"时光标位置会丢失
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.onclick = async () => {
      try {
        await onClick();
        this.syncPlaybackUI();
      } catch (error) {
        console.error('[Edge TTS] Panel action failed:', error);
        new Notice('语音朗读操作失败，请打开控制台查看错误。');
      }
    };
    return button;
  }

  private setLoadingState(): void {
    this.playbackState = { currentTime: 0, duration: 0, isPlaying: false, isLoading: true };
    this.syncPlaybackUI();
  }

  private setIdleState(): void {
    this.playbackState = { currentTime: 0, duration: 0, isPlaying: false, isLoading: false };
    this.syncPlaybackUI();
  }

  /**
   * 统一的朗读入口：防抖 + 序号守卫，
   * 快速连点或前一次失败的迟到回调都不会打乱当前状态
   */
  private async runReadAction(action: (view: MarkdownView) => Promise<boolean>): Promise<void> {
    if (this.actionInFlight || this.playbackState.isLoading) return;
    const view = this.getTargetMarkdownView();
    if (!view) {
      new Notice('当前没有可朗读的 Markdown 笔记。');
      return;
    }
    const seq = ++this.requestSeq;
    this.actionInFlight = true;
    this.setLoadingState();
    try {
      const started = await action(view);
      if (!started && seq === this.requestSeq) {
        this.setIdleState();
      }
    } catch (error) {
      // 出错时必须解除"生成中"状态，否则朗读按钮会永久锁死
      if (seq === this.requestSeq) this.setIdleState();
      throw error;
    } finally {
      this.actionInFlight = false;
    }
  }

  private async readCurrentNote(): Promise<void> {
    await this.runReadAction((view) => this.plugin.readNoteAloud(view.editor, view));
  }

  private async readFromCursor(): Promise<void> {
    await this.runReadAction((view) => this.plugin.readFromCursor(view.editor, view));
  }

  private togglePauseResume(): void {
    const audioManager = this.plugin.audioManager;
    if (audioManager.isPlaybackPaused()) {
      audioManager.resumePlayback();
      return;
    }
    // 分段间隙/生成中虽然音频元素停着，但会话仍在进行，暂停意图必须被记住
    if (audioManager.isPlaying() || audioManager.isPlaybackActive()) {
      audioManager.pausePlayback();
      return;
    }
    new Notice('当前没有正在播放的语音。');
  }

  private async updatePlaybackSpeed(speed: number): Promise<void> {
    const nextSpeed = Math.min(2, Math.max(0.5, Math.round(speed * 10) / 10));
    this.plugin.settings.playbackSpeed = nextSpeed;
    this.plugin.audioManager.setPlaybackSpeed(nextSpeed);
    await this.plugin.saveSettings();
  }

  private buildPanel(): void {
    const container = this.containerEl.children[1] as HTMLElement;
    container.empty();
    container.addClass('edge-tts-panel-container');

    const root = container.createDiv({ cls: 'edge-tts-panel' });
    const header = root.createDiv({ cls: 'edge-tts-panel-header' });
    const titleWrap = header.createDiv();
    titleWrap.createEl('h2', { text: '语音朗读面板' });
    titleWrap.createEl('p', { text: '疏锦行定制版 · Edge TTS' });
    const badge = header.createDiv({ cls: 'edge-tts-panel-badge' });

    const noteCard = root.createDiv({ cls: 'edge-tts-panel-card' });
    noteCard.createEl('div', { cls: 'edge-tts-panel-label', text: '当前笔记' });
    const noteTitle = noteCard.createEl('div', { cls: 'edge-tts-panel-note-title', text: this.getActiveNoteName() });
    const nowPlayingRow = noteCard.createDiv({ cls: 'edge-tts-panel-now-playing' });
    nowPlayingRow.createEl('div', { cls: 'edge-tts-panel-label', text: '正在朗读' });
    const nowPlayingTitle = nowPlayingRow.createEl('div', { cls: 'edge-tts-panel-note-title' });
    nowPlayingRow.style.display = 'none';

    const progressCard = root.createDiv({ cls: 'edge-tts-panel-card' });
    const progressHeader = progressCard.createDiv({ cls: 'edge-tts-panel-row' });
    const timeCurrent = progressHeader.createSpan();
    const segment = progressHeader.createSpan({ cls: 'edge-tts-panel-segment' });
    const timeTotal = progressHeader.createSpan();
    const progress = progressCard.createEl('progress', { cls: 'edge-tts-panel-progress' });
    // 点击进度条跳转
    progress.addEventListener('click', (event) => {
      const duration = this.playbackState.duration;
      if (!Number.isFinite(duration) || duration <= 0) return;
      const rect = progress.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
      this.plugin.audioManager.seekPlayback(ratio * duration);
    });

    const speedCard = root.createDiv({ cls: 'edge-tts-panel-card' });
    const speedHeader = speedCard.createDiv({ cls: 'edge-tts-panel-row' });
    speedHeader.createSpan({ text: '语速' });
    const speedValue = speedHeader.createSpan({ text: this.formatSpeed(this.plugin.settings.playbackSpeed) });
    const speedInput = speedCard.createEl('input', { cls: 'edge-tts-panel-speed' });
    speedInput.type = 'range';
    speedInput.min = '0.5';
    speedInput.max = '2';
    speedInput.step = '0.1';
    speedInput.value = String(this.plugin.settings.playbackSpeed);
    // 拖动期间不允许状态刷新回写滑块位置，否则播放中滑块会被"弹回去"
    speedInput.addEventListener('pointerdown', () => { this.isDraggingSpeed = true; });
    speedInput.addEventListener('pointerup', () => { this.isDraggingSpeed = false; });
    speedInput.addEventListener('pointercancel', () => { this.isDraggingSpeed = false; });
    speedInput.oninput = () => {
      const value = Number(speedInput.value);
      speedValue.setText(this.formatSpeed(value));
      // 实时生效，松手后再持久化
      this.plugin.audioManager.setPlaybackSpeed(value);
    };
    speedInput.onchange = async () => {
      this.isDraggingSpeed = false;
      await this.updatePlaybackSpeed(Number(speedInput.value));
      this.syncPlaybackUI();
    };

    const presets = speedCard.createDiv({ cls: 'edge-tts-panel-speed-presets' });
    const presetButtons: HTMLButtonElement[] = [];
    for (const preset of SPEED_PRESETS) {
      const presetButton = presets.createEl('button', { cls: 'edge-tts-panel-speed-preset', text: this.formatSpeed(preset) });
      presetButton.addEventListener('mousedown', (event) => event.preventDefault());
      presetButton.onclick = async () => {
        await this.updatePlaybackSpeed(preset);
        this.syncPlaybackUI();
      };
      presetButtons.push(presetButton);
    }

    const voiceCard = root.createDiv({ cls: 'edge-tts-panel-card' });
    const voiceHeader = voiceCard.createDiv({ cls: 'edge-tts-panel-row' });
    voiceHeader.createSpan({ text: '音色' });
    const auditionButton = voiceHeader.createEl('button', { cls: 'edge-tts-panel-audition', text: '试听' });
    auditionButton.addEventListener('mousedown', (event) => event.preventDefault());
    auditionButton.onclick = () => {
      this.plugin.audioManager.startPlayback(AUDITION_TEXT, '音色试听');
    };
    const voiceSelect = voiceCard.createEl('select', { cls: 'dropdown edge-tts-panel-voice' });
    for (const voice of VOICE_PRESETS) {
      voiceSelect.createEl('option', { text: voice.label, value: voice.id });
    }
    // 设置页里选了精选之外的音色时，补一个原样选项，避免下拉显示错乱
    if (!VOICE_PRESETS.some(v => v.id === this.plugin.settings.selectedVoice)) {
      voiceSelect.createEl('option', { text: this.plugin.settings.selectedVoice, value: this.plugin.settings.selectedVoice });
    }
    if (this.plugin.settings.customVoice.trim()) {
      voiceSelect.createEl('option', { text: `自定义：${this.plugin.settings.customVoice.trim()}`, value: CUSTOM_VOICE_VALUE });
    }
    voiceSelect.onchange = async () => {
      if (voiceSelect.value === CUSTOM_VOICE_VALUE) return;
      this.plugin.settings.selectedVoice = voiceSelect.value;
      // 自定义音色优先级高于下拉，切换下拉即视为放弃自定义
      if (this.plugin.settings.customVoice.trim()) {
        this.plugin.settings.customVoice = '';
        voiceSelect.querySelector(`option[value="${CUSTOM_VOICE_VALUE}"]`)?.remove();
      }
      await this.plugin.saveSettings();
      // 播放中切音色：从当前正在读的那句话开始，用新音色无缝续播
      const restarted = await this.plugin.audioManager.restartWithCurrentSettings();
      if (restarted) new Notice('已切换音色，正在从当前位置用新声音续播…');
      this.syncPlaybackUI();
    };

    const mainActions = root.createDiv({ cls: 'edge-tts-panel-actions' });
    const readNoteButton = this.createIconButton(mainActions, 'play', '朗读当前笔记/选区', () => this.readCurrentNote(), 'primary');
    const readCursorButton = this.createIconButton(mainActions, 'text-select', '从选中处朗读', () => this.readFromCursor());

    const controls = root.createDiv({ cls: 'edge-tts-panel-controls' });
    const toggleButton = this.createIconButton(controls, 'pause', '暂停', () => this.togglePauseResume());
    const toggleIcon = toggleButton.querySelector('.edge-tts-panel-button-icon') as HTMLElement;
    const toggleLabel = toggleButton.querySelector('span:not(.edge-tts-panel-button-icon)') as HTMLElement;
    this.createIconButton(controls, 'rotate-ccw', '后退 10 秒', () => this.plugin.audioManager.jumpBackward());
    this.createIconButton(controls, 'rotate-cw', '前进 10 秒', () => this.plugin.audioManager.jumpForward());
    this.createIconButton(controls, 'square', '停止', () => this.plugin.audioManager.stopPlayback(), 'danger');

    const highlightRow = root.createDiv({ cls: 'edge-tts-panel-actions' });
    const highlightButton = this.createIconButton(highlightRow, 'highlighter', '跟随高亮：开', async () => {
      this.plugin.settings.followReadingHighlight = !this.plugin.settings.followReadingHighlight;
      await this.plugin.saveSettings();
    });
    const highlightLabel = highlightButton.querySelector('span:not(.edge-tts-panel-button-icon)') as HTMLElement;

    const tips = root.createDiv({ cls: 'edge-tts-panel-tips' });
    tips.createEl('div', { text: '使用提示' });
    tips.createEl('p', { text: '“朗读当前笔记/选区”：有选区只读选区，无选区读整篇。' });
    tips.createEl('p', { text: '想从中间某处开始听：选中那里的几个字，点“从选中处朗读”，会从选中位置一直读到文末（阅读视图同样有效）。' });
    tips.createEl('p', { text: '“跟随高亮”会标出正在朗读的句子并自动滚动，位置按语速估算、可能有少量偏差。' });
    tips.createEl('p', { text: '换音色即选即存，下次朗读生效；推荐试试「云健」，很多影视解说视频就是这个质感。' });
    tips.createEl('p', { text: '长笔记会分段生成播放；点击进度条可跳转，前进/后退仅在当前段内生效。' });

    this.els = {
      badge, noteTitle, nowPlayingRow, nowPlayingTitle, timeCurrent, timeTotal, segment, progress,
      speedValue, speedInput, presetButtons, readNoteButton, readCursorButton, toggleIcon, toggleLabel,
      highlightButton, highlightLabel, voiceSelect,
    };
    this.syncPlaybackUI();
  }

  private syncPlaybackUI(): void {
    if (!this.els) return;
    const state = this.playbackState;
    const audioManager = this.plugin.audioManager;

    this.els.badge.setText(this.getStatusText());
    this.els.badge.toggleClass('is-playing', state.isPlaying);
    this.els.badge.toggleClass('is-loading', state.isLoading);

    // 正在朗读的内容（可能不同于当前浏览的笔记）
    const nowPlaying = audioManager.getNowPlayingTitle();
    if (nowPlaying) {
      this.els.nowPlayingRow.style.display = '';
      this.els.nowPlayingTitle.setText(nowPlaying);
    } else {
      this.els.nowPlayingRow.style.display = 'none';
    }

    this.els.timeCurrent.setText(this.formatTime(state.currentTime));
    this.els.timeTotal.setText(state.duration === Infinity ? '实时流式播放' : this.formatTime(state.duration));

    const progressiveStatus = audioManager.getProgressiveStatus();
    this.els.segment.setText(progressiveStatus.active ? `第 ${progressiveStatus.current}/${progressiveStatus.total} 段` : '');

    const duration = state.duration;
    if (Number.isFinite(duration) && duration > 0) {
      this.els.progress.max = duration;
      this.els.progress.value = Math.min(state.currentTime, duration);
    } else {
      this.els.progress.max = 100;
      this.els.progress.value = state.isLoading ? 35 : 0;
    }

    const paused = audioManager.isPlaybackPaused();
    setIcon(this.els.toggleIcon, paused ? 'play' : 'pause');
    this.els.toggleLabel.setText(paused ? '继续' : '暂停');

    const highlightOn = this.plugin.settings.followReadingHighlight;
    this.els.highlightLabel.setText(highlightOn ? '跟随高亮：开' : '跟随高亮：关');
    this.els.highlightButton.toggleClass('is-active', highlightOn);

    this.els.voiceSelect.value = this.plugin.settings.customVoice.trim()
      ? CUSTOM_VOICE_VALUE
      : this.plugin.settings.selectedVoice;

    // 生成语音期间禁用朗读按钮，防止重复点击触发竞态
    const busy = state.isLoading;
    this.els.readNoteButton.disabled = busy;
    this.els.readCursorButton.disabled = busy;

    if (!this.isDraggingSpeed) {
      const speed = this.plugin.settings.playbackSpeed;
      this.els.speedInput.value = String(speed);
      this.els.speedValue.setText(this.formatSpeed(speed));
      for (let i = 0; i < this.els.presetButtons.length; i++) {
        this.els.presetButtons[i].toggleClass('is-active', Math.abs(SPEED_PRESETS[i] - speed) < 0.001);
      }
    }
  }
}
