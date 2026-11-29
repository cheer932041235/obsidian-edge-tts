import { EdgeTTSPluginSettings } from './settings';
import { MarkdownView, Notice, Platform } from 'obsidian';
import { UniversalTTSClient as EdgeTTSClient, OUTPUT_FORMAT } from './tts-client-wrapper';
import { filterFrontmatter, filterMarkdown, shouldShowNotices, checkAndTruncateContent, toArrayBuffer, getUtf8ByteSize, splitTextForTTS, splitIntoSentencePieces } from '../utils';
import { ChunkedGenerator } from './chunked-generator';

// Create a ProsodyOptions class that matches the old API
class ProsodyOptions {
  rate?: number;

  constructor() {
    // Initialize with defaults
  }
}
import type { FileOperationsManager } from './file-operations';
import type { App } from 'obsidian';

/**
 * Handles all audio playback functionality for the Edge TTS plugin
 */
export class AudioPlaybackManager {
  private audioElement: HTMLAudioElement;
  private app: App;
  private fileManager: FileOperationsManager;
  private isPaused = false;
  private updateStatusBarCallback: (withControls: boolean) => void;
  private settings: EdgeTTSPluginSettings;
  private showFloatingPlayerCallback: (data: { currentTime: number, duration: number, isPlaying: boolean, isLoading: boolean }) => void;
  private hideFloatingPlayerCallback: () => void;
  private updateFloatingPlayerCallback: (data: { currentTime: number, duration: number, isPlaying: boolean, isLoading: boolean }) => void;
  private currentPlaybackId = 0;

  // Auto-pause functionality
  private wasPlayingBeforeBlur = false;

  // 用户显式暂停的意图（分段间隙里音频本来就停着，必须靠它区分"用户要停"和"正在换段"）
  private userPaused = false;
  // 分段间隙按了暂停后，下一段已加载完毕、等待用户点"继续"
  private chunkWaitingForResume = false;
  // 是否存在进行中的播放会话（包含生成中、分段间隙等音频元素暂停着的中间态）
  private sessionActive = false;
  // 正在朗读的内容标题（面板"正在朗读"显示用）
  private nowPlayingTitle: string | null = null;
  // 活跃的 TTS 流：停止/顶掉时统一取消，避免僵尸连接积累
  private activeStreams = new Set<{ cancel: () => void }>();
  // 挂在共享 audio 元素上的一次性监听器登记表：停止时统一摘除，
  // 否则上一轮的 error 监听器会被"清空 src"误触发，劫持播放器
  private transientAudioListeners: Array<{ event: string; handler: EventListener }> = [];
  // 队列自动接续的定时器（段间 1 秒），停止时必须取消
  private queueAdvanceTimeout: number | null = null;

  // 朗读跟随高亮：当前朗读的净文本、分段文本及各段在净文本中的偏移
  private spokenText: string | null = null;
  private spokenChunkTexts: string[] | null = null;
  private spokenChunkOffsets: number[] = [];
  private spokenSourceView: MarkdownView | null = null;
  private playbackTextReadyCallback?: (text: string, view: MarkdownView | null) => void;
  private spokenProgressCallback?: (offset: number) => void;

  // Playback queue functionality
  private playbackQueue: Array<{ text: string, title?: string }> = [];
  private currentQueueIndex = -1;
  private isPlayingFromQueue = false;
  private loopEnabled = false; // Loop queue functionality

  // Sleep timer functionality
  private sleepTimerTimeout: number | null = null;
  private sleepTimerMinutes = 0;

  // MSE specific properties
  private mediaSource: MediaSource | null = null;
  private sourceBuffer: SourceBuffer | null = null;
  private completeMp3BufferArray: Uint8Array[] = [];
  private mseAudioQueue: Uint8Array[] = [];
  private isAppendingBuffer = false; // To manage sequential appends to SourceBuffer
  private isStreamingWithMSE = false;
  private isSwitchingToFullFile = false;
  private hasStartedCurrentPlayback = false;
  private streamedPlaybackTimeBeforeSwitch = 0;
  private isProgressiveChunkPlayback = false;
  private progressiveChunkBuffers: Array<Uint8Array | null | undefined> = [];
  private progressiveGenerationDone = false;
  private progressivePlaybackIndex = 0;
  private progressiveTotalChunks = 0;
  private progressiveObjectUrl: string | null = null;

  // Queue change notification callback
  private queueChangeCallback?: () => void;

  // Queue UI update callback (for playback state changes)
  private queueUIUpdateCallback?: () => void;

  // Media Session API integration for Android system controls
  private mediaSessionSupported = false;

  constructor(
    settings: EdgeTTSPluginSettings,
    updateStatusBarCallback: (withControls: boolean) => void,
    showFloatingPlayerCallback: (data: { currentTime: number, duration: number, isPlaying: boolean, isLoading: boolean }) => void,
    hideFloatingPlayerCallback: () => void,
    updateFloatingPlayerCallback: (data: { currentTime: number, duration: number, isPlaying: boolean, isLoading: boolean }) => void,
    fileManager: FileOperationsManager,
    app: App
  ) {
    this.settings = settings;
    this.updateStatusBarCallback = updateStatusBarCallback;
    this.showFloatingPlayerCallback = showFloatingPlayerCallback;
    this.hideFloatingPlayerCallback = hideFloatingPlayerCallback;
    this.updateFloatingPlayerCallback = updateFloatingPlayerCallback;
    this.fileManager = fileManager;
    this.app = app;
    this.audioElement = new Audio();
    this.audioElement.preload = 'auto';
    // 变速播放时保持音调不变
    try {
      (this.audioElement as HTMLAudioElement & { preservesPitch: boolean }).preservesPitch = true;
    } catch (e) {
      // 部分内核不支持，忽略
    }
    this.setupAudioEventListeners();
    this.setupAutoPauseListeners();
    this.initializeMediaSession();
  }

  private setupAudioEventListeners(): void {
    this.audioElement.onloadedmetadata = () => {
      if (this.isStreamingWithMSE && !this.isSwitchingToFullFile) {
        // With MediaSource, duration might initially be Infinity or change.
        // We might set it explicitly once known or let it be handled by MediaSource.
        // For now, we only care about this event when switching to the full file.
        return;
      }
      if (this.isSwitchingToFullFile) {
        this.audioElement.currentTime = this.streamedPlaybackTimeBeforeSwitch;
        this.isSwitchingToFullFile = false;
        if (!this.isPaused) { // Resume playback if it wasn't paused before switch
          this.audioElement.play().catch(e => console.error("Error playing after source switch:", e));
        }
        this.updateFloatingPlayerCallback({
          currentTime: this.audioElement.currentTime,
          duration: this.audioElement.duration, // Now we have the full file duration
          isPlaying: !this.audioElement.paused,
          isLoading: false,
        });
        return;
      }

      // Original onloadedmetadata logic for non-MSE playback (e.g. if we directly load a file initially)
      this.updateFloatingPlayerCallback({
        currentTime: this.audioElement.currentTime,
        duration: this.audioElement.duration,
        isPlaying: !this.audioElement.paused,
        isLoading: false,
      });

      // Set up Media Session metadata when audio is loaded
      this.updateMediaSessionMetadata(this.getCurrentAudioTitle(), this.audioElement.duration);
    };

    this.audioElement.ontimeupdate = () => {
      if (!this.settings.disablePlaybackControlPopover) {
        if (this.isStreamingWithMSE && !this.hasStartedCurrentPlayback) {
          this.updateFloatingPlayerCallback({
            currentTime: this.audioElement.currentTime,
            duration: Infinity,
            isPlaying: false,
            isLoading: true,
          });
          this.updateMediaSessionPosition();
          return;
        }
        this.updateFloatingPlayerCallback({
          currentTime: this.audioElement.currentTime,
          duration: this.isStreamingWithMSE && !this.mediaSource?.duration ? Infinity : this.audioElement.duration, // Handle MSE duration
          isPlaying: !this.audioElement.paused,
          isLoading: false,
        });
      }
      // Update Media Session position for system controls
      this.updateMediaSessionPosition();
      // 朗读跟随高亮：按播放进度估算当前朗读位置
      this.notifySpokenProgress();
    };

    this.audioElement.onended = () => {
      if (this.isProgressiveChunkPlayback) {
        void this.playNextProgressiveChunk(this.currentPlaybackId);
        return;
      }

      if (this.isStreamingWithMSE && this.mediaSource && this.mediaSource.readyState === 'ended') {
        // This is the end of the MSE stream, before switching to the full file.
        // The actual "finished reading" will happen after the full file plays or if no switch occurs.
        console.log("MSE stream ended.");
        // The switch to the full file should be initiated elsewhere (e.g., after saving the full buffer)
        // For now, we assume if enableReplayOption is on, we keep player open.
        if (this.settings.enableReplayOption && !this.settings.disablePlaybackControlPopover) {
          this.isPaused = true;
          this.updateFloatingPlayerCallback({
            currentTime: this.audioElement.currentTime, // Should be near duration if MSE set it
            duration: this.audioElement.duration,
            isPlaying: false,
            isLoading: false,
          });
        } else {
          this.resetPlaybackStateAndHidePlayer();
          this.updateStatusBarCallback(false);
        }
        return;
      }

      // Original onended logic (for when playing the full MP3 file)
      if (shouldShowNotices(this.settings)) new Notice('朗读完成。');

      // Check if we should play next item in queue
      if (this.isPlayingFromQueue) {
        this.scheduleQueueAdvance();
        return;
      }

      if (this.settings.enableReplayOption && !this.settings.disablePlaybackControlPopover) {
        this.isPaused = true;
        this.updateStatusBarCallback(false);
        if (!this.settings.disablePlaybackControlPopover) {
          this.updateFloatingPlayerCallback({
            currentTime: this.audioElement.duration,
            duration: this.audioElement.duration,
            isPlaying: false,
            isLoading: false,
          });
        }
      } else {
        this.cleanupTemporaryAudioFile();
        this.resetPlaybackStateAndHidePlayer();
        this.updateStatusBarCallback(false);
      }
    };

    this.audioElement.onpause = () => {
      if (this.isStreamingWithMSE && !this.hasStartedCurrentPlayback && !this.isSwitchingToFullFile) {
        this.updateStatusBarCallback(true);
        if (!this.settings.disablePlaybackControlPopover) {
          this.updateFloatingPlayerCallback({
            currentTime: this.audioElement.currentTime,
            duration: Infinity,
            isPlaying: false,
            isLoading: true,
          });
        }
        return;
      }
      this.isPaused = true; // isPaused is critical for our logic
      this.updateStatusBarCallback(true);
      if (!this.settings.disablePlaybackControlPopover) {
        this.updateFloatingPlayerCallback({
          currentTime: this.audioElement.currentTime,
          duration: this.isStreamingWithMSE && !this.mediaSource?.duration ? Infinity : this.audioElement.duration,
          isPlaying: false,
          isLoading: false, // isLoading is false if paused
        });
      }

      // Update Media Session state
      if (this.mediaSessionSupported && navigator.mediaSession) {
        navigator.mediaSession.playbackState = 'paused';
      }
    };

    this.audioElement.onplay = () => {
      this.hasStartedCurrentPlayback = true;
      this.isPaused = false;
      // isLoading state is handled by the updateFloatingPlayerCallback
      this.updateStatusBarCallback(true);
      if (!this.settings.disablePlaybackControlPopover) {
        this.updateFloatingPlayerCallback({
          currentTime: this.audioElement.currentTime,
          duration: this.isStreamingWithMSE && !this.mediaSource?.duration ? Infinity : this.audioElement.duration,
          isPlaying: true,
          isLoading: false, // When actually playing, loading is done for that segment/file
        });
      }

      // Update Media Session state and metadata when playback starts
      if (this.mediaSessionSupported && navigator.mediaSession) {
        navigator.mediaSession.playbackState = 'playing';

        if (this.isAndroid()) {
          // Android: Reinitialize handlers on first play (sometimes needed for webview)
          this.setupMediaSessionHandlers();
          // Longer delay for Android to ensure webview is ready
          setTimeout(() => {
            this.updateMediaSessionMetadata(this.getCurrentAudioTitle(), this.audioElement.duration);
          }, 300);
        } else {
          // iOS/other platforms: Set metadata with small delay
          setTimeout(() => {
            this.updateMediaSessionMetadata(this.getCurrentAudioTitle(), this.audioElement.duration);
          }, 100);
        }
      }
    };

    // Listener for SourceBuffer updates
    // This needs to be added when sourceBuffer is created.
  }

  private cleanupTemporaryAudioFile(): void {
    this.fileManager.cleanupTempAudioFile().catch(error => console.error('Error cleaning up temporary audio file:', error));
  }

  private registerStream(stream: { cancel?: () => void; on?: (event: string, cb: (...args: any[]) => void) => void }): void {
    if (!stream || typeof stream.cancel !== 'function' || typeof stream.on !== 'function') return;
    const entry = stream as { cancel: () => void; on: (event: string, cb: (...args: any[]) => void) => void };
    this.activeStreams.add(entry);
    const remove = () => this.activeStreams.delete(entry);
    entry.on('end', remove);
    entry.on('error', remove);
  }

  private cancelActiveStreams(): void {
    for (const stream of this.activeStreams) {
      try {
        stream.cancel();
      } catch (e) {
        // 取消失败忽略
      }
    }
    this.activeStreams.clear();
  }

  private addTransientAudioListener(event: string, handler: EventListener): void {
    this.audioElement.addEventListener(event, handler, { once: true });
    this.transientAudioListeners.push({ event, handler });
  }

  private clearTransientAudioListeners(): void {
    for (const { event, handler } of this.transientAudioListeners) {
      this.audioElement.removeEventListener(event, handler);
    }
    this.transientAudioListeners = [];
  }

  private setupAutoPauseListeners(): void {
    // Auto-pause when user switches away from Obsidian
    window.addEventListener('blur', () => {
      if (this.settings.autoPauseOnWindowBlur && !this.audioElement.paused) {
        this.wasPlayingBeforeBlur = true;
        this.pausePlayback();
      }
    });

    window.addEventListener('focus', () => {
      // 需确认音频源仍在（期间没有被停止），否则会对空源调 play() 报错
      if (this.settings.autoPauseOnWindowBlur && this.wasPlayingBeforeBlur && this.audioElement.paused && this.audioElement.src) {
        this.wasPlayingBeforeBlur = false;
        this.resumePlayback();
      }
    });
  }

  /**
   * Initialize Media Session API for system media controls (Android/Chrome)
   */
  private initializeMediaSession(): void {
    // Only enable if experimental features are enabled
    if (!this.settings.enableExperimentalFeatures) {
      console.log('Media Session: Experimental features disabled');
      return;
    }

    // Check if Media Session API is supported
    if (typeof window !== 'undefined' && 'mediaSession' in navigator) {
      this.mediaSessionSupported = true;
      console.log('Media Session: API supported, setting up handlers');

      // Android-specific: Add delay for webview initialization
      if (this.isAndroid()) {
        console.log('Media Session: Android detected, using delayed initialization');
        setTimeout(() => {
          this.setupMediaSessionHandlers();
        }, 500); // Give Android webview time to fully initialize
      } else {
        this.setupMediaSessionHandlers();
      }
    } else {
      console.log('Media Session: API not supported in this browser');
    }
  }

  /**
   * Set up Media Session API action handlers
   */
  private setupMediaSessionHandlers(): void {
    if (!this.mediaSessionSupported || !navigator.mediaSession) return;

    try {
      // Set up action handlers for system media controls
      navigator.mediaSession.setActionHandler('play', () => {
        this.resumePlayback();
      });

      navigator.mediaSession.setActionHandler('pause', () => {
        this.pausePlayback();
      });

      navigator.mediaSession.setActionHandler('stop', () => {
        this.stopPlayback();
      });

      navigator.mediaSession.setActionHandler('seekbackward', (details) => {
        const seekTime = details.seekOffset || 10;
        this.jumpBackward(seekTime);
      });

      navigator.mediaSession.setActionHandler('seekforward', (details) => {
        const seekTime = details.seekOffset || 10;
        this.jumpForward(seekTime);
      });

      navigator.mediaSession.setActionHandler('seekto', (details) => {
        if (details.seekTime !== undefined) {
          this.seekPlayback(details.seekTime);
        }
      });

      // Queue navigation handlers (if queue is enabled)
      if (this.settings.enableQueueFeature) {
        navigator.mediaSession.setActionHandler('previoustrack', () => {
          if (this.isPlayingFromQueue && this.currentQueueIndex > 0) {
            this.playQueueItem(this.currentQueueIndex - 1);
          }
        });

        navigator.mediaSession.setActionHandler('nexttrack', () => {
          if (this.isPlayingFromQueue && this.currentQueueIndex < this.playbackQueue.length - 1) {
            this.playQueueItem(this.currentQueueIndex + 1);
          }
        });
      }
    } catch (error) {
      console.warn('Failed to set up Media Session handlers:', error);
    }
  }

  /**
   * Update Media Session metadata
   */
  private updateMediaSessionMetadata(title?: string, duration?: number): void {
    if (!this.mediaSessionSupported || !navigator.mediaSession) return;

    try {
      const metadata: any = {
        title: title || 'Edge TTS Audio',
        artist: 'Obsidian Edge TTS',
        album: 'Text-to-Speech',
      };

      // Add queue information if playing from queue
      if (this.isPlayingFromQueue && this.playbackQueue.length > 0) {
        const queueInfo = ` (${this.currentQueueIndex + 1}/${this.playbackQueue.length})`;
        metadata.title = (title || 'Queue Item') + queueInfo;
      }

      console.log('Media Session: Setting metadata:', metadata);
      navigator.mediaSession.metadata = new MediaMetadata(metadata);

      // Android-specific: Set playback state before position state
      const playbackState = this.audioElement.paused ? 'paused' : 'playing';
      console.log('Media Session: Setting playback state:', playbackState);
      navigator.mediaSession.playbackState = playbackState;

      // Update position state for seeking support (with Android-specific handling)
      if (duration && duration !== Infinity) {
        console.log('Media Session: Setting position state:', { duration, position: this.audioElement.currentTime });

        if (this.isAndroid()) {
          // Android: Add small delay before setting position state
          setTimeout(() => {
            try {
              navigator.mediaSession?.setPositionState({
                duration: duration,
                playbackRate: this.audioElement.playbackRate,
                position: this.audioElement.currentTime,
              });
            } catch (posError) {
              console.warn('Android position state failed:', posError);
            }
          }, 100);
        } else {
          // iOS/other platforms: Set immediately
          navigator.mediaSession.setPositionState({
            duration: duration,
            playbackRate: this.audioElement.playbackRate,
            position: this.audioElement.currentTime,
          });
        }
      }
    } catch (error) {
      console.warn('Failed to update Media Session metadata:', error);
    }
  }

  /**
   * Update Media Session position state
   */
  private updateMediaSessionPosition(): void {
    if (!this.mediaSessionSupported || !navigator.mediaSession) return;

    try {
      const duration = this.audioElement.duration;
      if (duration && duration !== Infinity && !isNaN(duration)) {
        navigator.mediaSession.setPositionState({
          duration: duration,
          playbackRate: this.audioElement.playbackRate,
          position: this.audioElement.currentTime,
        });
      }
    } catch (error) {
      // Silently fail - position updates happen frequently
    }
  }

  /**
   * Clear Media Session when playback stops
   */
  private clearMediaSession(): void {
    if (!this.mediaSessionSupported || !navigator.mediaSession) return;

    try {
      navigator.mediaSession.metadata = null;
      navigator.mediaSession.playbackState = 'none';
    } catch (error) {
      console.warn('Failed to clear Media Session:', error);
    }
  }

  /**
   * Get the current audio title for Media Session
   */
  private getCurrentAudioTitle(): string {
    if (this.isPlayingFromQueue && this.currentQueueIndex >= 0 && this.playbackQueue[this.currentQueueIndex]) {
      return this.playbackQueue[this.currentQueueIndex].title || 'Queue Item';
    }
    return this.nowPlayingTitle || 'Edge TTS Audio';
  }

  /**
   * Detect if running on Android
   */
  private isAndroid(): boolean {
    return /Android/i.test(navigator.userAgent);
  }

  /**
   * Appends data from the mseAudioQueue to the SourceBuffer.
   * Manages sequential appends.
   */
  private appendNextChunkToSourceBuffer(): void {
    if (this.isAppendingBuffer || !this.sourceBuffer || this.sourceBuffer.updating || this.mseAudioQueue.length === 0) {
      return;
    }

    if (this.mediaSource && this.mediaSource.readyState === 'ended') {
      // console.log("MediaSource is ended, not appending more chunks.");
      this.isAppendingBuffer = false;
      return;
    }

    this.isAppendingBuffer = true;
    const chunk = this.mseAudioQueue.shift();
    try {
      this.sourceBuffer.appendBuffer(chunk as BufferSource); // Type assertion
      // Playback will be triggered from onupdateend or when enough data is buffered initially
    } catch (e: any) {
      console.error('Error appending buffer:', e);
      // Handle specific errors like QuotaExceededError or InvalidStateError
      if (e.name === 'QuotaExceededError') {
        // MSE buffer is full. This might happen if data is arriving faster than it can be played.
        // Or if the content is very long. MSE has limits.
        // We might need a strategy here, like pausing the TTS stream or more complex buffer management.
        console.warn('MSE QuotaExceededError. Playback might be affected.');
        // For now, we'll stop trying to append if quota is exceeded and log it.
        // In a more robust solution, we might pause fetching or clear older buffer ranges.
        this.isAppendingBuffer = false;
        // Potentially stop playback or signal an error to the user
        this.stopPlaybackInternal(); // Stop playback if we can't buffer anymore
        if (this.settings.showNotices) new Notice('音频缓冲达到上限，已停止播放。');
        return;
      }
      this.isAppendingBuffer = false;
      // Attempt to process next chunk even if this one failed, unless it's a critical error
      // queueMicrotask(() => this.appendNextChunkToSourceBuffer());
    }
  }

  /**
   * Check if MediaSource Extensions are supported
   */
  private isMSESupported(): boolean {
    return typeof window !== 'undefined' &&
      'MediaSource' in window &&
      typeof MediaSource !== 'undefined' &&
      MediaSource.isTypeSupported &&
      MediaSource.isTypeSupported('audio/mpeg');
  }

  /**
   * Start text-to-speech playback
   * @param selectedText Text to read aloud
   */
  async startPlayback(selectedText: string, title?: string, options?: { fromQueue?: boolean; sourceView?: MarkdownView | null }): Promise<void> {
    // 1. Stop any existing playback and clean up resources
    this.stopPlaybackInternal(); // This also resets MSE vars and currentPlaybackId
    this.currentPlaybackId++; // Create a new ID for this playback attempt
    const activePlaybackAttemptId = this.currentPlaybackId;
    this.sessionActive = true;
    this.nowPlayingTitle = title ?? null;
    // 手动开始新播放会退出队列模式，避免读完后意外跳进队列继续播
    this.isPlayingFromQueue = options?.fromQueue ?? false;

    // Check if we should use MSE or fallback approach
    const useMSE = false;
    this.isStreamingWithMSE = useMSE;

    this.isPaused = false; // Reset isPaused for the new playback session
    this.hasStartedCurrentPlayback = false;
    this.completeMp3BufferArray = [];
    this.mseAudioQueue = [];
    this.isAppendingBuffer = false;
    this.setPlaybackSpeed(this.settings.playbackSpeed);

    // 2. Update UI to show loading state immediately
    if (!this.settings.disablePlaybackControlPopover) {
      this.showFloatingPlayerCallback({
        currentTime: 0,
        duration: useMSE ? Infinity : 0, // Duration is unknown with MSE initially
        isPlaying: false,   // Will be true once playback starts
        isLoading: true,
      });
    }

    // 3. Validate and clean text
    if (!selectedText.trim()) {
      if (shouldShowNotices(this.settings)) new Notice('没有可朗读的文本。');
      if (!this.settings.disablePlaybackControlPopover) this.hideFloatingPlayerCallback();
      this.isStreamingWithMSE = false; // Reset flag
      this.sessionActive = false;
      this.nowPlayingTitle = null;
      return;
    }
    let cleanText = this.settings ? filterMarkdown(filterFrontmatter(selectedText), this.settings.textFiltering, this.settings.symbolReplacement) : filterMarkdown(filterFrontmatter(selectedText));
    if (!cleanText.trim()) {
      if (this.settings.showNotices) new Notice('过滤后没有可朗读的文本（内容可能全是代码、图片等被过滤的元素）。');
      if (!this.settings.disablePlaybackControlPopover) this.hideFloatingPlayerCallback();
      this.isStreamingWithMSE = false; // Reset flag
      this.sessionActive = false;
      this.nowPlayingTitle = null;
      return;
    }

    // 3.4 Apply content limits and truncate if necessary
    const truncationResult = checkAndTruncateContent(cleanText);
    if (truncationResult.wasTruncated) {
      const limitValue = truncationResult.truncationReason === 'words' ? '2500 词' : '15000 字符';

      if (shouldShowNotices(this.settings)) {
        new Notice(
          `内容超过单次播放上限（${limitValue}），本次仅朗读前 ${truncationResult.finalWordCount.toLocaleString()} 词` +
          `（${truncationResult.finalCharCount.toLocaleString()} 字符），原文共 ${truncationResult.originalWordCount.toLocaleString()} 词。`,
          8000
        );
        new Notice(
          '可选中后续部分文字，再点击"朗读当前笔记/选区"继续收听。',
          10000
        );
      }
    }
    cleanText = truncationResult.content;

    // 朗读跟随高亮：记录本次朗读的净文本与来源视图
    this.spokenText = cleanText;
    this.spokenChunkTexts = null;
    this.spokenChunkOffsets = [];
    this.spokenSourceView = options?.sourceView ?? null;
    this.playbackTextReadyCallback?.(cleanText, options?.sourceView ?? null);

    // 3.5 Check if text exceeds 4096 byte limit and chunk if necessary
    const textByteSize = getUtf8ByteSize(cleanText);
    const MAX_TTS_BYTES = 4096 - 100; // Safety buffer for encoding differences

    if (textByteSize > MAX_TTS_BYTES) {
      // Text is too long, need to process in chunks
      await this.processChunkedPlayback(cleanText, activePlaybackAttemptId, useMSE);
      return;
    }

    if (useMSE) {
      // 4a. Initialize MediaSource (desktop/browsers with MSE support)
      await this.startMSEPlayback(cleanText, activePlaybackAttemptId);
    } else {
      // 4b. Use fallback approach (mobile/browsers without MSE support)
      await this.startFallbackPlayback(cleanText, activePlaybackAttemptId);
    }
  }

  /**
   * Start MSE-based playback for supported browsers
   */
  private async startMSEPlayback(cleanText: string, activePlaybackAttemptId: number): Promise<void> {
    this.mediaSource = new MediaSource();
    this.audioElement.src = URL.createObjectURL(this.mediaSource);
    // audioElement.load() is implicitly called when src is set

    this.mediaSource.addEventListener('sourceopen', () => {
      if (this.currentPlaybackId !== activePlaybackAttemptId || !this.mediaSource) return;
      URL.revokeObjectURL(this.audioElement.src); // Revoke old blob URL if any, though new one was just set

      try {
        this.sourceBuffer = this.mediaSource.addSourceBuffer('audio/mpeg'); // For MP3
        this.sourceBuffer.mode = 'sequence'; // Ensures correct playback of appended segments

        this.sourceBuffer.addEventListener('updateend', () => {
          this.isAppendingBuffer = false;
          // If playback hasn't started and buffer has some data, try to play
          if (!this.isPaused && this.audioElement.paused && this.sourceBuffer && this.sourceBuffer.buffered.length > 0) {
            const playPromise = this.audioElement.play();
            if (playPromise !== undefined) {
              playPromise.then(_ => {
                this.hasStartedCurrentPlayback = true;
                // Playback started
                if (this.currentPlaybackId === activePlaybackAttemptId && !this.settings.disablePlaybackControlPopover) {
                  this.updateFloatingPlayerCallback({
                    currentTime: this.audioElement.currentTime,
                    duration: Infinity, // Duration may still be unknown or evolving with MSE
                    isPlaying: true,
                    isLoading: true, // Keep isLoading true while stream is active
                  });
                }
              }).catch(error => {
                console.error("Error starting MSE playback:", error);
                if (this.settings.showNotices) new Notice('启动音频播放失败。');
                this.stopPlaybackInternal();
              });
            }
          }
          this.appendNextChunkToSourceBuffer(); // Continue processing queue
        });

        this.sourceBuffer.addEventListener('error', (ev) => {
          console.error('SourceBuffer error', ev);
          if (this.settings.showNotices) new Notice('音频播放出错（SourceBuffer）。');
          this.stopPlaybackInternal();
        });

        // Start processing any chunks that might have arrived before sourceBuffer was ready
        this.appendNextChunkToSourceBuffer();

      } catch (e) {
        console.error('Error setting up MediaSource SourceBuffer:', e);
        if (this.settings.showNotices) new Notice('音频流初始化失败。');
        this.stopPlaybackInternal();
      }
    });

    this.mediaSource.addEventListener('sourceended', () => {
      // This means endOfStream() was called and all bufferring is complete from MSE perspective
    });
    this.mediaSource.addEventListener('sourceclose', () => {
      // Occurs when the media element is no longer using the media source
      this.isStreamingWithMSE = false; // MSE session is truly over
    });

    // Start TTS stream processing
    await this.processTTSStream(cleanText, activePlaybackAttemptId, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3, true);
  }

  /**
   * Start fallback playback for mobile/browsers without MSE support
   */
  private async startFallbackPlayback(cleanText: string, activePlaybackAttemptId: number): Promise<void> {
    // For mobile, we'll generate the complete audio first, then play it
    // This avoids MSE entirely and uses traditional audio playback
    // Use MP3 format which is better supported on mobile devices
    await this.processTTSStream(cleanText, activePlaybackAttemptId, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3, false);
  }

  /**
   * Process TTS stream - common logic for both MSE and fallback approaches
   */
  private async processTTSStream(cleanText: string, activePlaybackAttemptId: number, outputFormat: string, useMSE: boolean): Promise<void> {
    try {
      if (this.settings.showNotices) {
        new Notice(useMSE ? '正在启动音频流...' : '正在生成语音...');
      }
      this.updateStatusBarCallback(true);

      const tts = new EdgeTTSClient(this.settings.proxyUrl);
      const voiceToUse = this.settings.customVoice.trim() || this.settings.selectedVoice;
      await tts.setMetadata(voiceToUse, outputFormat);

      const prosodyOptions = new ProsodyOptions();
      // 语速统一由 audioElement.playbackRate 控制；这里不再让 TTS 引擎变速，
      // 否则两处叠乘（如 0.9 × 0.9 ≈ 0.81）导致实际语速与面板显示不符


      const readable = tts.toStream(cleanText, prosodyOptions);
      this.registerStream(readable);

      readable.on('error', (error: unknown) => {
        console.error('TTS stream error:', error);
        if (this.currentPlaybackId === activePlaybackAttemptId) {
          if (this.settings.showNotices) new Notice('语音生成失败：无法连接 Edge TTS 服务或代理异常。');
          this.stopPlaybackInternal();
        }
      });

      readable.on('end', async () => {
        if (this.currentPlaybackId !== activePlaybackAttemptId) return;

        if (useMSE) {
          // MSE-specific end logic
          await this.finishMSEPlayback(activePlaybackAttemptId);
        } else {
          // Fallback end logic
          await this.finishFallbackPlayback(activePlaybackAttemptId);
        }
      });

      readable.on('data', (data: Uint8Array) => {
        if (this.currentPlaybackId !== activePlaybackAttemptId) {
          return;
        }
        this.completeMp3BufferArray.push(data);
        if (useMSE) {
          this.mseAudioQueue.push(data);
          this.appendNextChunkToSourceBuffer();
        }
      });

    } catch (error) {
      console.error('Error processing TTS stream:', error);
      if (this.currentPlaybackId === activePlaybackAttemptId) {
        if (this.settings.showNotices) new Notice('朗读失败：语音生成流程初始化失败。');
        this.stopPlaybackInternal();
      }
    }
  }

  /**
   * Finish MSE playback
   */
  private async finishMSEPlayback(activePlaybackAttemptId: number): Promise<void> {
    // Ensure all MSE chunks are processed before ending the stream
    const waitForMseQueue = async () => {
      while (this.mseAudioQueue.length > 0 || this.isAppendingBuffer) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    };
    await waitForMseQueue();

    if (this.mediaSource && this.mediaSource.readyState === 'open' && this.sourceBuffer) {
      try {
        if (!this.sourceBuffer.updating) {
          this.mediaSource.endOfStream();
        } else {
          const onUpdateEnd = () => {
            if (this.mediaSource && this.mediaSource.readyState === 'open') {
              try { this.mediaSource.endOfStream(); } catch (e) { console.warn("Error in endOfStream (onUpdateEnd)", e); }
            }
            this.sourceBuffer?.removeEventListener('updateend', onUpdateEnd);
          };
          this.sourceBuffer.addEventListener('updateend', onUpdateEnd);
        }
      } catch (e) {
        console.warn('Error calling endOfStream on TTS end:', e);
      }
    }

    // Handle empty stream
    if (this.completeMp3BufferArray.length === 0) {
      if (this.settings.showNotices) new Notice('语音服务返回为空，请检查网络或代理设置。');
      if (!this.settings.disablePlaybackControlPopover) {
        this.updateFloatingPlayerCallback({ currentTime: 0, duration: 0, isPlaying: false, isLoading: false });
        this.hideFloatingPlayerCallback();
      }
      this.updateStatusBarCallback(false);
      this.isStreamingWithMSE = false;
      return;
    }

    // Save complete buffer for replay functionality
    const completeBuffer = Buffer.concat(this.completeMp3BufferArray);
    const tempFilePath = await this.fileManager.saveTempAudioFile(completeBuffer);

    if (this.currentPlaybackId !== activePlaybackAttemptId) {
      this.isStreamingWithMSE = false;
      return;
    }

    if (!tempFilePath && this.settings.showNotices && !Platform.isMobile) {
      new Notice('临时音频保存失败。');
    }

    if (!this.settings.disablePlaybackControlPopover) {
      this.updateFloatingPlayerCallback({
        currentTime: this.audioElement.currentTime,
        duration: this.audioElement.duration,
        isPlaying: !this.audioElement.paused,
        isLoading: false
      });
    }
  }

  /**
 * Finish fallback playback
 */
  private async finishFallbackPlayback(activePlaybackAttemptId: number): Promise<void> {
    if (this.completeMp3BufferArray.length === 0) {
      if (this.settings.showNotices) new Notice('语音服务返回为空，请检查网络或代理设置。');
      if (!this.settings.disablePlaybackControlPopover) {
        this.updateFloatingPlayerCallback({ currentTime: 0, duration: 0, isPlaying: false, isLoading: false });
        this.hideFloatingPlayerCallback();
      }
      this.updateStatusBarCallback(false);
      return;
    }

    try {
      // Show progress feedback
      if (this.settings.showNotices) new Notice('正在处理音频…');

      // Create buffer for file operations
      let completeBuffer: Buffer | Uint8Array;

      if (Platform.isMobile || typeof Buffer === 'undefined') {
        // Mobile environment - manual concatenation to Uint8Array
        const totalLength = this.completeMp3BufferArray.reduce((sum, arr) => sum + arr.length, 0);
        const concatenated = new Uint8Array(totalLength);
        let offset = 0;
        for (const arr of this.completeMp3BufferArray) {
          concatenated.set(arr, offset);
          offset += arr.length;
        }
        completeBuffer = concatenated;
      } else {
        // Desktop environment - use Buffer.concat
        completeBuffer = Buffer.concat(this.completeMp3BufferArray);
      }

      if (this.currentPlaybackId !== activePlaybackAttemptId) return;

      // Try to save as temp file first (works better for mobile)
      const tempFilePath = await this.fileManager.saveTempAudioFile(completeBuffer);

      if (tempFilePath) {
        // Use temp file approach (more reliable on mobile)
        const onLoadedMetadata = () => {
          if (this.currentPlaybackId !== activePlaybackAttemptId) return;

          if (!this.settings.disablePlaybackControlPopover) {
            this.updateFloatingPlayerCallback({
              currentTime: 0,
              duration: this.audioElement.duration,
              isPlaying: false,
              isLoading: false
            });
          }

          // Start playback（load() 会重置 playbackRate，先恢复语速）
          this.setPlaybackSpeed(this.settings.playbackSpeed);
          const playPromise = this.audioElement.play();
          if (playPromise !== undefined) {
            playPromise.then(() => {
              if (this.currentPlaybackId === activePlaybackAttemptId && !this.settings.disablePlaybackControlPopover) {
                this.updateFloatingPlayerCallback({
                  currentTime: this.audioElement.currentTime,
                  duration: this.audioElement.duration,
                  isPlaying: true,
                  isLoading: false
                });
              }
            }).catch(error => {
              console.error("Error starting temp file playback:", error);
              if (this.settings.showNotices) new Notice('启动音频播放失败。');
              this.stopPlaybackInternal();
            });
          }

          this.audioElement.removeEventListener('error', onError);
        };

        const onError = () => {
          this.audioElement.removeEventListener('loadedmetadata', onLoadedMetadata);
          // 停止播放会清空 src 并触发一次 error 事件；没有这个守卫，
          // 上一轮播放的监听器会误报错误并把旧音频塞回播放器
          if (this.currentPlaybackId !== activePlaybackAttemptId) return;
          if (this.settings.showNotices) new Notice('临时音频加载失败，尝试备用方式播放…');
          this.fallbackToBlobPlayback(completeBuffer, activePlaybackAttemptId);
        };

        this.addTransientAudioListener('loadedmetadata', onLoadedMetadata);
        this.addTransientAudioListener('error', onError);
        this.audioElement.src = this.fileManager.getTempAudioFileResourcePath() || '';
        this.audioElement.load();

      } else {
        // Fallback to blob approach if temp file fails
        this.fallbackToBlobPlayback(completeBuffer, activePlaybackAttemptId);
      }

    } catch (error) {
      console.error('Error in finishFallbackPlayback:', error);
      if (this.settings.showNotices) new Notice('音频处理失败。');
      if (!this.settings.disablePlaybackControlPopover) {
        this.updateFloatingPlayerCallback({ currentTime: 0, duration: 0, isPlaying: false, isLoading: false });
        this.hideFloatingPlayerCallback();
      }
      this.updateStatusBarCallback(false);
    }
  }

  /**
   * Fallback to blob-based playback when temp file approach fails
   */
  private fallbackToBlobPlayback(buffer: Buffer | Uint8Array, activePlaybackAttemptId: number): void {
    try {
      // Convert to a true ArrayBuffer for blob (avoids SAB typing issues)
      const arrayBuffer: ArrayBuffer = toArrayBuffer(buffer);

      // Create blob and play - use MP3 MIME type
      const audioBlob = new Blob([arrayBuffer], { type: 'audio/mpeg' });
      const audioUrl = URL.createObjectURL(audioBlob);

      const onError = () => {
        this.audioElement.removeEventListener('loadedmetadata', onLoadedMetadata);
        URL.revokeObjectURL(audioUrl);
        if (this.currentPlaybackId !== activePlaybackAttemptId) return;
        if (this.settings.showNotices) new Notice('音频播放失败。');
        if (!this.settings.disablePlaybackControlPopover) {
          this.updateFloatingPlayerCallback({ currentTime: 0, duration: 0, isPlaying: false, isLoading: false });
          this.hideFloatingPlayerCallback();
        }
        this.updateStatusBarCallback(false);
      };

      const onLoadedMetadata = () => {
        if (this.currentPlaybackId !== activePlaybackAttemptId) {
          URL.revokeObjectURL(audioUrl);
          return;
        }

        if (!this.settings.disablePlaybackControlPopover) {
          this.updateFloatingPlayerCallback({
            currentTime: 0,
            duration: this.audioElement.duration,
            isPlaying: false,
            isLoading: false
          });
        }

        // Start playback
        const playPromise = this.audioElement.play();
        if (playPromise !== undefined) {
          playPromise.then(() => {
            if (this.currentPlaybackId === activePlaybackAttemptId && !this.settings.disablePlaybackControlPopover) {
              this.updateFloatingPlayerCallback({
                currentTime: this.audioElement.currentTime,
                duration: this.audioElement.duration,
                isPlaying: true,
                isLoading: false
              });
            }
          }).catch(error => {
            console.error("Error starting blob playback:", error);
            if (this.settings.showNotices) new Notice('音频播放最终失败。');
            this.stopPlaybackInternal();
          });
        }

        // Clean up blob URL when audio ends
        this.audioElement.addEventListener('ended', () => {
          URL.revokeObjectURL(audioUrl);
        }, { once: true });

        this.audioElement.removeEventListener('error', onError);
      };

      this.addTransientAudioListener('loadedmetadata', onLoadedMetadata);
      this.addTransientAudioListener('error', onError);
      this.audioElement.src = audioUrl;
      this.audioElement.load();

    } catch (error) {
      console.error('Error in fallbackToBlobPlayback:', error);
      if (this.settings.showNotices) new Notice('音频播放出现严重错误。');
      if (!this.settings.disablePlaybackControlPopover) {
        this.updateFloatingPlayerCallback({ currentTime: 0, duration: 0, isPlaying: false, isLoading: false });
        this.hideFloatingPlayerCallback();
      }
      this.updateStatusBarCallback(false);
    }
  }

  /**
   * Pause current playback
   */
  pausePlayback(): void {
    this.userPaused = true;
    if (this.audioElement && !this.audioElement.paused) {
      this.audioElement.pause();
      return;
    }
    // 分段间隙/加载中按下暂停：音频元素本来就停着，onpause 不会触发，手动同步状态
    if (this.sessionActive) {
      this.isPaused = true;
      this.updateStatusBarCallback(true);
      if (!this.settings.disablePlaybackControlPopover) {
        this.updateFloatingPlayerCallback({
          currentTime: this.audioElement?.currentTime || 0,
          duration: this.audioElement?.duration || 0,
          isPlaying: false,
          isLoading: false,
        });
      }
    }
  }

  /**
   * Resume paused playback
   */
  resumePlayback(): void {
    this.userPaused = false;
    if (this.chunkWaitingForResume) {
      // 分段间隙暂停后，下一段已就位，直接续播
      this.chunkWaitingForResume = false;
      this.isPaused = false;
      this.audioElement.play().catch(e => console.error("Error resuming playback:", e));
      return;
    }
    if (this.isProgressiveChunkPlayback && this.audioElement.ended) {
      // 分段间隙：下一段还在生成，就绪后会自动续播；
      // 不能在 ended 的旧段上调 play()，否则会从头重播旧段
      this.isPaused = false;
      return;
    }
    if (this.audioElement && this.audioElement.paused && this.audioElement.src) {
      this.audioElement.play().catch(e => console.error("Error resuming playback:", e));
    }
  }

  setPlaybackSpeed(speed: number): void {
    const nextSpeed = Math.min(2, Math.max(0.5, Math.round(speed * 10) / 10));
    // defaultPlaybackRate 保证分段播放切换音频源（load()）后语速不被重置回 1.0
    this.audioElement.defaultPlaybackRate = nextSpeed;
    this.audioElement.playbackRate = nextSpeed;
  }

  /**
   * Stop playback completely
   */
  stopPlayback(): void {
    this.currentPlaybackId++;
    this.stopPlaybackInternal();
  }

  private stopPlaybackInternal(): void {
    this.currentPlaybackId++; // Invalidate ongoing TTS fetches or MSE operations
    // 取消仍在下载的 TTS 流，避免僵尸连接
    this.cancelActiveStreams();
    // 摘掉上一轮挂在共享 audio 元素上的一次性监听器，
    // 否则下面清空 src 触发的 error 事件会误触发它们
    this.clearTransientAudioListeners();
    this.sessionActive = false;
    this.nowPlayingTitle = null;
    this.userPaused = false;
    this.chunkWaitingForResume = false;
    this.wasPlayingBeforeBlur = false;
    // 停止时退出队列播放模式，并取消待执行的队列接续
    if (this.queueAdvanceTimeout !== null) {
      window.clearTimeout(this.queueAdvanceTimeout);
      this.queueAdvanceTimeout = null;
    }
    if (this.isPlayingFromQueue) {
      this.isPlayingFromQueue = false;
      this.notifyQueueUIUpdate();
    }
    // 朗读跟随高亮：会话结束，通知清除
    this.spokenText = null;
    this.spokenChunkTexts = null;
    this.spokenChunkOffsets = [];
    this.spokenSourceView = null;
    this.playbackTextReadyCallback?.('', null);
    this.isStreamingWithMSE = false;
    this.isSwitchingToFullFile = false;
    this.hasStartedCurrentPlayback = false;
    this.streamedPlaybackTimeBeforeSwitch = 0;
    this.isProgressiveChunkPlayback = false;
    this.progressiveChunkBuffers = [];
    this.progressiveGenerationDone = false;
    this.progressivePlaybackIndex = 0;
    this.progressiveTotalChunks = 0;
    if (this.progressiveObjectUrl) {
      URL.revokeObjectURL(this.progressiveObjectUrl);
      this.progressiveObjectUrl = null;
    }
    this.mseAudioQueue = [];
    this.isAppendingBuffer = false;
    this.cancelSleepTimer(); // Cancel sleep timer when stopping

    if (this.mediaSource) {
      if (this.mediaSource.readyState === 'open' && this.sourceBuffer && this.sourceBuffer.updating) {
        try {
          this.sourceBuffer.abort(); // Abort current append if any
        } catch (e) {
          console.warn("Error aborting sourceBuffer:", e);
        }
      }
      if (this.mediaSource.readyState === 'open') {
        try {
          // Only call endOfStream if it hasn't been called and sourceBuffer exists
          if (this.sourceBuffer) this.mediaSource.endOfStream();
        } catch (e) {
          console.warn("Error calling endOfStream on mediaSource stop:", e);
        }
      }
      // Detach MediaSource from element. Important for cleanup.
      if (this.audioElement.src.startsWith('blob:')) {
        URL.revokeObjectURL(this.audioElement.src);
      }
      this.mediaSource = null;
      this.sourceBuffer = null;
    }

    if (this.audioElement) {
      this.audioElement.pause();
      if (this.audioElement.src && !this.audioElement.src.startsWith('blob:')) { // Don't clear blob URL if it was just revoked
        this.audioElement.src = '';
        this.audioElement.load();
      } else if (!this.audioElement.src) {
        // If src is already empty (e.g. after blob revocation and before new src set), ensure load is called to reset.
        this.audioElement.load();
      }

      if (!this.settings.disablePlaybackControlPopover) {
        this.updateFloatingPlayerCallback({ currentTime: 0, duration: 0, isPlaying: false, isLoading: false });
      }
      this.resetPlaybackStateAndHidePlayer();
      this.updateStatusBarCallback(false);
    }
    this.completeMp3BufferArray = []; // Clear the MP3 buffer
    this.cleanupTemporaryAudioFile();

    // Clear Media Session
    this.clearMediaSession();
  }

  /**
   * Clean up audio resources and reset state, conditionally hiding the player.
   */
  resetPlaybackStateAndHidePlayer(): void {
    this.isPaused = false;
    this.userPaused = false;
    this.sessionActive = false;
    this.nowPlayingTitle = null;
    this.hasStartedCurrentPlayback = false;
    if (!this.settings.disablePlaybackControlPopover) {
      this.hideFloatingPlayerCallback();
    }
    // Note: We no longer clear this.currentPlaybackId here as stopPlayback() handles it.
    // Clearing audioElement.src is now specific to stopPlaybackInternal.
  }

  /**
   * Replays the current audio from the beginning.
   */
  replayPlayback(): void {
    if (this.audioElement && this.audioElement.src && this.audioElement.duration > 0) {
      this.audioElement.currentTime = 0;
      this.isPaused = false; // Ensure onplay event sets correct UI state
      this.userPaused = false;
      this.audioElement.play().catch(e => {
        console.error("Error during replay:", e);
        if (this.settings.showNotices) new Notice('重播失败。');
        this.stopPlaybackInternal(); // If replay fails, fully stop
      });
      // The onplay event handler will call updateFloatingPlayerCallback and updateStatusBarCallback
    } else {
      if (this.settings.showNotices) new Notice('没有可重播的音频。');
      // If called inappropriately, ensure UI is in a clean stopped state
      this.stopPlaybackInternal();
    }
  }

  /**
   * Check if audio is currently paused
   */
  isPlaybackPaused(): boolean {
    return this.isPaused;
  }

  /**
   * Check if audio is currently playing
   */
  isPlaying(): boolean {
    return this.audioElement !== null && !this.audioElement.paused;
  }

  /**
   * 是否存在进行中的播放会话（含生成中、分段间隙、暂停中）
   */
  isPlaybackActive(): boolean {
    return this.sessionActive;
  }

  /**
   * 当前正在朗读的内容标题（无会话时返回 null）
   */
  getNowPlayingTitle(): string | null {
    return this.sessionActive ? this.nowPlayingTitle : null;
  }

  /**
   * 分段播放进度（长文本分段生成播放时面板显示"第 x/y 段"）
   */
  getProgressiveStatus(): { active: boolean; current: number; total: number } {
    const active = this.isProgressiveChunkPlayback && this.progressiveTotalChunks > 1;
    return {
      active,
      current: active ? Math.max(1, Math.min(this.progressivePlaybackIndex, this.progressiveTotalChunks)) : 0,
      total: this.progressiveTotalChunks,
    };
  }

  /**
   * Jumps playback forward by a specified amount of time (default 10 seconds).
   */
  jumpForward(seconds = 10): void {
    if (this.audioElement && this.audioElement.duration > 0) {
      const newTime = Math.min(this.audioElement.currentTime + seconds, this.audioElement.duration);
      this.seekPlayback(newTime);
    }
  }

  /**
   * Jumps playback backward by a specified amount of time (default 10 seconds).
   */
  jumpBackward(seconds = 10): void {
    if (this.audioElement && this.audioElement.duration > 0) {
      const newTime = Math.max(this.audioElement.currentTime - seconds, 0);
      this.seekPlayback(newTime);
    }
  }

  /**
   * Update settings reference
   */
  updateSettings(settings: EdgeTTSPluginSettings): void {
    const experimentalToggled = this.settings.enableExperimentalFeatures !== settings.enableExperimentalFeatures;
    this.settings = settings;
    this.setPlaybackSpeed(settings.playbackSpeed);

    // 仅在实验特性开关变化时重建 Media Session，避免每次调语速都重复注册
    if (experimentalToggled) this.initializeMediaSession();
  }

  /**
   * Seek playback to a specific time
   * @param time Time in seconds to seek to
   */
  seekPlayback(time: number): void {
    if (this.audioElement && this.audioElement.seekable && this.audioElement.seekable.length > 0) {
      const newTime = Math.max(0, Math.min(time, this.audioElement.duration));
      if (isFinite(newTime) && isFinite(this.audioElement.duration) && this.audioElement.duration > 0) {
        this.audioElement.currentTime = newTime;
      } else {
        console.warn(
          'Cannot seek: Audio duration is not yet available or is invalid.',
          {
            currentTime: this.audioElement.currentTime,
            duration: this.audioElement.duration,
            readyState: this.audioElement.readyState,
            seekable: this.audioElement.seekable,
          }
        );
      }
    } else {
      console.warn(
        'Cannot seek: Audio element is not seekable or has no seekable ranges.',
        {
          readyState: this.audioElement.readyState,
          seekable: this.audioElement.seekable,
        }
      );
    }
  }

  /**
   * 朗读跟随高亮的回调注册：文本就绪（会话开始/结束）与进度估算
   */
  public setReadingCallbacks(
    onTextReady: (text: string, view: MarkdownView | null) => void,
    onProgress: (offset: number) => void
  ): void {
    this.playbackTextReadyCallback = onTextReady;
    this.spokenProgressCallback = onProgress;
  }

  /**
   * 按当前播放时间估算朗读到净文本的哪个字符（比例估算，句级精度）
   */
  private getEstimatedSpokenOffset(): number | null {
    if (!this.spokenText) return null;
    const duration = this.audioElement.duration;
    if (!Number.isFinite(duration) || duration <= 0) return null;

    const ratio = Math.min(1, this.audioElement.currentTime / duration);
    if (this.isProgressiveChunkPlayback && this.spokenChunkTexts) {
      const chunkIndex = Math.max(0, Math.min(this.progressivePlaybackIndex - 1, this.spokenChunkTexts.length - 1));
      const base = this.spokenChunkOffsets[chunkIndex] ?? 0;
      const len = this.spokenChunkTexts[chunkIndex]?.length ?? 0;
      return Math.floor(base + ratio * len);
    }
    return Math.floor(ratio * this.spokenText.length);
  }

  private notifySpokenProgress(): void {
    if (!this.spokenProgressCallback || this.audioElement.paused) return;
    const offset = this.getEstimatedSpokenOffset();
    if (offset !== null) this.spokenProgressCallback(offset);
  }

  /**
   * 用当前设置（音色等）从"正在读的那句话"开头重新开始播放。
   * 用于播放中切换音色：老音频作废、重新生成，听感上是无缝换声。
   * @returns 是否执行了重开（无播放会话时返回 false）
   */
  async restartWithCurrentSettings(): Promise<boolean> {
    if (!this.sessionActive || !this.spokenText) return false;

    const text = this.spokenText;
    const title = this.nowPlayingTitle ?? undefined;
    const sourceView = this.spokenSourceView;
    const fromQueue = this.isPlayingFromQueue;
    const offset = this.getEstimatedSpokenOffset() ?? 0;

    // 回退到当前句子的开头重开，避免从半句中间硬切
    let sentenceStart = 0;
    let acc = 0;
    for (const piece of splitIntoSentencePieces(text)) {
      if (offset < acc + piece.length) {
        sentenceStart = acc;
        break;
      }
      acc += piece.length;
      sentenceStart = acc;
    }

    const remaining = text.slice(sentenceStart);
    if (!remaining.trim()) return false;

    await this.startPlayback(remaining, title, { fromQueue, sourceView });
    return true;
  }

  /**
   * Setter for floating player callbacks, to avoid circular dependency issues during instantiation.
   */
  public setFloatingPlayerCallbacks(
    showFloatingPlayerCallback: (data: { currentTime: number, duration: number, isPlaying: boolean, isLoading: boolean }) => void,
    hideFloatingPlayerCallback: () => void,
    updateFloatingPlayerCallback: (data: { currentTime: number, duration: number, isPlaying: boolean, isLoading: boolean }) => void
  ): void {
    this.showFloatingPlayerCallback = showFloatingPlayerCallback;
    this.hideFloatingPlayerCallback = hideFloatingPlayerCallback;
    this.updateFloatingPlayerCallback = updateFloatingPlayerCallback;
  }

  /**
   * Set callback for queue changes
   */
  public setQueueChangeCallback(callback: () => void): void {
    this.queueChangeCallback = callback;
  }

  /**
   * Set callback for queue UI updates (playback state changes)
   */
  public setQueueUIUpdateCallback(callback: () => void): void {
    this.queueUIUpdateCallback = callback;
  }

  /**
   * Notify that queue has changed
   */
  private notifyQueueChange(): void {
    if (this.queueChangeCallback) {
      this.queueChangeCallback();
    }
  }

  /**
   * Notify that queue UI should update (playback state changes)
   */
  private notifyQueueUIUpdate(): void {
    if (this.queueUIUpdateCallback) {
      this.queueUIUpdateCallback();
    }
  }

  /**
   * Add text to playback queue
   */
  addToQueue(text: string, title?: string): void {
    this.playbackQueue.push({ text, title });
    if (this.settings.showNotices) {
      new Notice(`已加入朗读队列：「${title || '未命名'}」（共 ${this.playbackQueue.length} 项）`);
    }
    this.notifyQueueChange();
  }

  /**
   * Start playing the queue from the beginning
   */
  async playQueue(): Promise<void> {
    if (this.playbackQueue.length === 0) {
      if (this.settings.showNotices) new Notice('朗读队列为空。');
      return;
    }

    this.currentQueueIndex = 0;
    this.isPlayingFromQueue = true;
    this.notifyQueueUIUpdate(); // Update queue UI when starting queue playback
    await this.playCurrentQueueItem();
  }

  /**
   * 安排 1 秒后接续队列下一项；可被"停止"取消，
   * 否则在段间间隙点停止拦不住下一项自动开播
   */
  private scheduleQueueAdvance(): void {
    if (this.queueAdvanceTimeout !== null) window.clearTimeout(this.queueAdvanceTimeout);
    this.queueAdvanceTimeout = window.setTimeout(() => {
      this.queueAdvanceTimeout = null;
      if (this.isPlayingFromQueue) this.playNextInQueue();
    }, 1000);
  }

  /**
   * Play the next item in queue automatically
   */
  private async playNextInQueue(): Promise<void> {
    if (!this.isPlayingFromQueue || this.currentQueueIndex >= this.playbackQueue.length - 1) {
      if (this.loopEnabled && this.playbackQueue.length > 0) {
        // Loop back to the beginning
        this.currentQueueIndex = 0;
        this.notifyQueueUIUpdate(); // Update queue UI to show looping
        if (this.settings.showNotices) new Notice('队列循环：从头开始播放。');
        await this.playCurrentQueueItem();
        return;
      } else {
        // Normal end of queue
        this.isPlayingFromQueue = false;
        this.currentQueueIndex = -1;
        this.notifyQueueUIUpdate(); // Update queue UI when queue finishes
        if (this.settings.showNotices) new Notice('队列播放完毕。');
        return;
      }
    }

    this.currentQueueIndex++;
    this.notifyQueueUIUpdate(); // Update queue UI to show new playing item
    await this.playCurrentQueueItem();
  }

  /**
   * Play the current queue item
   */
  private async playCurrentQueueItem(): Promise<void> {
    const item = this.playbackQueue[this.currentQueueIndex];
    if (item) {
      if (this.settings.showNotices) {
        new Notice(`正在播放第 ${this.currentQueueIndex + 1}/${this.playbackQueue.length} 项：${item.title || '未命名'}`);
      }
      await this.startPlayback(item.text, item.title, { fromQueue: true });
    }
  }

  /**
   * Clear the playback queue
   */
  clearQueue(): void {
    this.playbackQueue = [];
    this.currentQueueIndex = -1;
    this.isPlayingFromQueue = false;
    if (this.settings.showNotices) new Notice('已清空朗读队列。');
    this.notifyQueueChange();
    this.notifyQueueUIUpdate(); // Update queue UI when clearing
  }

  /**
   * Get current queue status
   */
  getQueueStatus(): { queue: Array<{ text: string, title?: string }>, currentIndex: number, isPlayingFromQueue: boolean } {
    return {
      queue: [...this.playbackQueue],
      currentIndex: this.currentQueueIndex,
      isPlayingFromQueue: this.isPlayingFromQueue
    };
  }

  /**
   * Play a specific item in the queue by index
   */
  async playQueueItem(index: number): Promise<void> {
    if (index < 0 || index >= this.playbackQueue.length) {
      if (this.settings.showNotices) new Notice('队列序号无效。');
      return;
    }

    this.currentQueueIndex = index;
    this.isPlayingFromQueue = true;
    this.notifyQueueUIUpdate(); // Update queue UI to show new playing item
    await this.playCurrentQueueItem();
  }

  /**
   * Remove an item from the queue by index
   */
  removeQueueItem(index: number): void {
    if (index < 0 || index >= this.playbackQueue.length) {
      if (this.settings.showNotices) new Notice('队列序号无效。');
      return;
    }

    const removedItem = this.playbackQueue.splice(index, 1)[0];

    // Adjust current index if necessary
    if (this.isPlayingFromQueue) {
      if (index < this.currentQueueIndex) {
        this.currentQueueIndex--;
      } else if (index === this.currentQueueIndex) {
        // If we removed the currently playing item
        if (this.currentQueueIndex >= this.playbackQueue.length) {
          // We were at the end, stop playing from queue
          this.isPlayingFromQueue = false;
          this.currentQueueIndex = -1;
          this.stopPlayback();
        }
        // If there are still items after, the next item is now at the same index
      }
    }

    if (this.settings.showNotices) {
      new Notice(`已从队列移除：「${removedItem.title || '未命名'}」`);
    }
    this.notifyQueueChange();
    this.notifyQueueUIUpdate(); // Update queue UI when removing items
  }

  /**
   * Move an item in the queue from one position to another
   */
  moveQueueItem(fromIndex: number, toIndex: number): void {
    if (fromIndex < 0 || fromIndex >= this.playbackQueue.length ||
      toIndex < 0 || toIndex >= this.playbackQueue.length ||
      fromIndex === toIndex) {
      return;
    }

    const item = this.playbackQueue.splice(fromIndex, 1)[0];
    this.playbackQueue.splice(toIndex, 0, item);

    // Adjust current index if necessary
    if (this.isPlayingFromQueue) {
      if (fromIndex === this.currentQueueIndex) {
        // The currently playing item was moved
        this.currentQueueIndex = toIndex;
      } else if (fromIndex < this.currentQueueIndex && toIndex >= this.currentQueueIndex) {
        // Item moved from before current to after current
        this.currentQueueIndex--;
      } else if (fromIndex > this.currentQueueIndex && toIndex <= this.currentQueueIndex) {
        // Item moved from after current to before current
        this.currentQueueIndex++;
      }
    }

    if (this.settings.showNotices) {
      new Notice(`已调整队列顺序：「${item.title || '未命名'}」`);
    }
    this.notifyQueueChange();
    this.notifyQueueUIUpdate(); // Update queue UI when moving items
  }

  /**
   * Set sleep timer to automatically stop playback after specified minutes
   */
  setSleepTimer(minutes: number): void {
    this.cancelSleepTimer(); // Cancel any existing timer

    this.sleepTimerMinutes = minutes;
    this.sleepTimerTimeout = window.setTimeout(() => {
      if (this.settings.showNotices) new Notice('睡眠定时到，已停止播放。');
      this.stopPlayback();
      this.sleepTimerTimeout = null;
      this.sleepTimerMinutes = 0;
    }, minutes * 60 * 1000);

    if (this.settings.showNotices) {
      new Notice(`已设置 ${minutes} 分钟睡眠定时。`);
    }
  }

  /**
   * Cancel the sleep timer
   */
  cancelSleepTimer(): void {
    if (this.sleepTimerTimeout) {
      clearTimeout(this.sleepTimerTimeout);
      this.sleepTimerTimeout = null;
      if (this.sleepTimerMinutes > 0 && this.settings.showNotices) {
        new Notice('已取消睡眠定时。');
      }
      this.sleepTimerMinutes = 0;
    }
  }

  /**
   * Get sleep timer status
   */
  getSleepTimerStatus(): { isActive: boolean, remainingMinutes: number } {
    return {
      isActive: this.sleepTimerTimeout !== null,
      remainingMinutes: this.sleepTimerMinutes
    };
  }

  /**
   * Set loop enabled
   */
  setLoopEnabled(enabled: boolean): void {
    this.loopEnabled = enabled;
  }

  /**
   * Get loop enabled
   */
  getLoopEnabled(): boolean {
    return this.loopEnabled;
  }

  /**
   * Process chunked playback for text exceeding 4096 bytes
   */
  private async processChunkedPlayback(cleanText: string, activePlaybackAttemptId: number, useMSE: boolean): Promise<void> {
    try {
      // Split text into chunks
      const textChunks = this.splitTextIntoChunks(cleanText);

      if (textChunks.length === 0) {
        if (shouldShowNotices(this.settings)) new Notice('文本分段失败。');
        if (!this.settings.disablePlaybackControlPopover) this.hideFloatingPlayerCallback();
        this.isStreamingWithMSE = false;
        return;
      }

      if (shouldShowNotices(this.settings)) {
        new Notice(`文本较长，将分 ${textChunks.length} 段生成播放…`);
      }

      // 朗读跟随高亮：记录各段在净文本中的偏移，供进度估算
      this.spokenChunkTexts = textChunks;
      this.spokenChunkOffsets = [];
      let chunkSearchPos = 0;
      for (const chunk of textChunks) {
        const idx = cleanText.indexOf(chunk, chunkSearchPos);
        const start = idx >= 0 ? idx : chunkSearchPos;
        this.spokenChunkOffsets.push(start);
        chunkSearchPos = start + chunk.length;
      }

      if (!useMSE) {
        await this.processChunkedFallbackProgressive(textChunks, activePlaybackAttemptId);
        return;
      }

      // Process each chunk sequentially
      for (let i = 0; i < textChunks.length; i++) {
        if (this.currentPlaybackId !== activePlaybackAttemptId) {
          return; // Playback was stopped
        }

        const chunk = textChunks[i];

        if (useMSE) {
          await this.processChunkMSE(chunk, activePlaybackAttemptId, i === 0);
        } else {
          await this.processChunkFallback(chunk, activePlaybackAttemptId, i === 0);
        }
      }

      // End the stream
      if (useMSE) {
        await this.finishMSEPlayback(activePlaybackAttemptId);
      } else {
        await this.finishFallbackPlayback(activePlaybackAttemptId);
      }

    } catch (error) {
      console.error('Error in chunked playback:', error);
      if (shouldShowNotices(this.settings)) {
        new Notice('分段播放出错。');
      }
      if (!this.settings.disablePlaybackControlPopover) {
        this.hideFloatingPlayerCallback();
      }
      this.isStreamingWithMSE = false;
    }
  }

  /**
   * Split text into chunks of max 4096 bytes each
   * 切分逻辑统一在 utils.splitTextForTTS：CJK 感知、字节硬上限。
   * 首块限制在 ~800 字节，让第一段语音尽快生成开播（首响优化）。
   */
  private splitTextIntoChunks(text: string): string[] {
    return splitTextForTTS(text, 4096 - 100, 800);
  }

  private async processChunkedFallbackProgressive(textChunks: string[], activePlaybackAttemptId: number): Promise<void> {
    this.isProgressiveChunkPlayback = true;
    this.progressiveChunkBuffers = new Array(textChunks.length);
    this.progressiveGenerationDone = false;
    this.progressivePlaybackIndex = 0;
    this.progressiveTotalChunks = textChunks.length;
    this.completeMp3BufferArray = [];
    this.updateStatusBarCallback(true);

    // 后台生成即可，绝不能等全部段生成完才返回：
    // startPlayback 的 Promise 若挂上几分钟，面板的防抖标志会一直卡住，
    // 播放期间再点任何朗读按钮都会被静默吞掉（"从选中处朗读没反应"的根因）
    this.generateProgressiveChunks(textChunks, activePlaybackAttemptId)
      .catch(error => console.error('Progressive chunk generation error:', error));

    await this.waitForProgressiveChunk(0, activePlaybackAttemptId);
    if (this.currentPlaybackId !== activePlaybackAttemptId) return;

    await this.playNextProgressiveChunk(activePlaybackAttemptId);
  }

  private async generateProgressiveChunks(textChunks: string[], activePlaybackAttemptId: number): Promise<void> {
    for (let i = 0; i < textChunks.length; i++) {
      if (this.currentPlaybackId !== activePlaybackAttemptId) return;

      try {
        const chunkBuffer = await this.generateProgressiveChunkBuffer(textChunks[i], activePlaybackAttemptId);
        if (this.currentPlaybackId !== activePlaybackAttemptId) return;
        this.progressiveChunkBuffers[i] = chunkBuffer;
      } catch (error) {
        console.error(`Error generating playback chunk ${i + 1}:`, error);
        this.progressiveChunkBuffers[i] = null;
        if (shouldShowNotices(this.settings)) {
          new Notice(`第 ${i + 1} 段语音生成失败，已跳过。`);
        }
      }

      if (i < textChunks.length - 1) {
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    }

    this.progressiveGenerationDone = true;
  }

  private async generateProgressiveChunkBuffer(chunk: string, activePlaybackAttemptId: number): Promise<Uint8Array> {
    const tts = new EdgeTTSClient(this.settings.proxyUrl);
    const voiceToUse = this.settings.customVoice.trim() || this.settings.selectedVoice;
    await tts.setMetadata(voiceToUse, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);

    const prosodyOptions = new ProsodyOptions();
    // 语速统一由 audioElement.playbackRate 控制，避免与 TTS 变速叠乘


    const readable = tts.toStream(chunk, prosodyOptions);
    this.registerStream(readable);
    const chunkBuffers: Uint8Array[] = [];

    return new Promise<Uint8Array>((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        reject(new Error('Timeout generating playback chunk'));
      }, 120000);

      readable.on('data', (data: Uint8Array) => {
        if (this.currentPlaybackId !== activePlaybackAttemptId) return;
        chunkBuffers.push(data);
        // 完整缓冲只服务于"重播"功能，未开启时不必双倍占用内存
        if (this.settings.enableReplayOption) this.completeMp3BufferArray.push(data);
      });

      readable.on('end', () => {
        window.clearTimeout(timeout);
        resolve(this.concatUint8Arrays(chunkBuffers));
      });

      try {
        (readable as any).on('error', (error: any) => {
          window.clearTimeout(timeout);
          reject(error);
        });
      } catch (error) {
      }
    });
  }

  private concatUint8Arrays(chunks: Uint8Array[]): Uint8Array {
    const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const output = new Uint8Array(totalLength);
    let offset = 0;

    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.length;
    }

    return output;
  }

  private async waitForProgressiveChunk(index: number, activePlaybackAttemptId: number): Promise<void> {
    while (
      this.currentPlaybackId === activePlaybackAttemptId &&
      this.progressiveChunkBuffers[index] === undefined &&
      !this.progressiveGenerationDone
    ) {
      // 用户暂停期间不要用"加载中"覆盖已暂停的 UI 状态
      if (!this.settings.disablePlaybackControlPopover && !this.userPaused) {
        this.updateFloatingPlayerCallback({
          currentTime: this.audioElement.currentTime || 0,
          duration: this.audioElement.duration || 0,
          isPlaying: false,
          isLoading: true,
        });
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }

  private async playNextProgressiveChunk(activePlaybackAttemptId: number): Promise<void> {
    if (this.currentPlaybackId !== activePlaybackAttemptId) return;

    if (this.progressiveObjectUrl) {
      URL.revokeObjectURL(this.progressiveObjectUrl);
      this.progressiveObjectUrl = null;
    }

    while (this.progressivePlaybackIndex < this.progressiveTotalChunks) {
      await this.waitForProgressiveChunk(this.progressivePlaybackIndex, activePlaybackAttemptId);
      if (this.currentPlaybackId !== activePlaybackAttemptId) return;

      const buffer = this.progressiveChunkBuffers[this.progressivePlaybackIndex];
      this.progressivePlaybackIndex++;
      // 已消费的分段缓冲立即释放，长文播放内存随播随降
      // （置 null 而非 undefined：undefined 表示"还在生成中"）
      this.progressiveChunkBuffers[this.progressivePlaybackIndex - 1] = null;

      if (!buffer) continue;

      this.playProgressiveChunkBuffer(buffer, activePlaybackAttemptId);
      return;
    }

    if (!this.progressiveGenerationDone) {
      await new Promise(resolve => setTimeout(resolve, 100));
      await this.playNextProgressiveChunk(activePlaybackAttemptId);
      return;
    }

    await this.finishProgressiveChunkPlayback(activePlaybackAttemptId);
  }

  private playProgressiveChunkBuffer(buffer: Uint8Array, activePlaybackAttemptId: number): void {
    const audioBlob = new Blob([toArrayBuffer(buffer)], { type: 'audio/mpeg' });
    const audioUrl = URL.createObjectURL(audioBlob);
    this.progressiveObjectUrl = audioUrl;

    const onLoadedMetadata = () => {
      this.audioElement.removeEventListener('error', onError);
      if (this.currentPlaybackId !== activePlaybackAttemptId) {
        URL.revokeObjectURL(audioUrl);
        return;
      }

      // 每段音频重新 load() 后恢复语速，保证各段语速一致
      this.setPlaybackSpeed(this.settings.playbackSpeed);

      if (this.userPaused) {
        // 用户在分段间隙按了暂停：本段就位但不自动播，等"继续"
        this.chunkWaitingForResume = true;
        this.isPaused = true;
        if (!this.settings.disablePlaybackControlPopover) {
          this.updateFloatingPlayerCallback({
            currentTime: 0,
            duration: this.audioElement.duration,
            isPlaying: false,
            isLoading: false,
          });
        }
        return;
      }

      if (!this.settings.disablePlaybackControlPopover) {
        this.updateFloatingPlayerCallback({
          currentTime: 0,
          duration: this.audioElement.duration,
          isPlaying: false,
          isLoading: false,
        });
      }

      const playPromise = this.audioElement.play();
      if (playPromise !== undefined) {
        playPromise.catch(error => {
          console.error('Error starting progressive chunk playback:', error);
          if (this.settings.showNotices) new Notice('启动音频播放失败。');
          this.stopPlaybackInternal();
        });
      }
    };

    const onError = () => {
      this.audioElement.removeEventListener('loadedmetadata', onLoadedMetadata);
      URL.revokeObjectURL(audioUrl);
      if (this.progressiveObjectUrl === audioUrl) {
        this.progressiveObjectUrl = null;
      }
      if (this.currentPlaybackId !== activePlaybackAttemptId) return;
      void this.playNextProgressiveChunk(activePlaybackAttemptId);
    };

    this.addTransientAudioListener('loadedmetadata', onLoadedMetadata);
    this.addTransientAudioListener('error', onError);
    this.audioElement.src = audioUrl;
    this.audioElement.load();
  }

  private async finishProgressiveChunkPlayback(activePlaybackAttemptId: number): Promise<void> {
    if (this.currentPlaybackId !== activePlaybackAttemptId) return;

    this.isProgressiveChunkPlayback = false;
    this.progressiveGenerationDone = false;
    this.updateStatusBarCallback(false);

    if (this.progressiveObjectUrl) {
      URL.revokeObjectURL(this.progressiveObjectUrl);
      this.progressiveObjectUrl = null;
    }

    if (shouldShowNotices(this.settings)) new Notice('朗读完成。');

    if (this.isPlayingFromQueue) {
      this.scheduleQueueAdvance();
      return;
    }

    if (this.settings.enableReplayOption && this.completeMp3BufferArray.length > 0) {
      try {
        const completeBuffer = Buffer.concat(this.completeMp3BufferArray);
        const tempFilePath = await this.fileManager.saveTempAudioFile(completeBuffer);
        if (tempFilePath) {
          this.audioElement.src = this.fileManager.getTempAudioFileResourcePath() || '';
          this.audioElement.load();
        }
      } catch (error) {
        console.warn('Failed to save progressive playback temp audio:', error);
      }
    }

    if (this.settings.enableReplayOption && !this.settings.disablePlaybackControlPopover) {
      this.isPaused = true;
      this.updateFloatingPlayerCallback({
        currentTime: this.audioElement.duration || 0,
        duration: this.audioElement.duration || 0,
        isPlaying: false,
        isLoading: false,
      });
    } else {
      this.cleanupTemporaryAudioFile();
      this.resetPlaybackStateAndHidePlayer();
    }
  }

  /**
   * Process a single chunk with MSE
   */
  private async processChunkMSE(chunk: string, activePlaybackAttemptId: number, isFirstChunk: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        const tts = new EdgeTTSClient(this.settings.proxyUrl);
        const voiceToUse = this.settings.customVoice.trim() || this.settings.selectedVoice;

        tts.setMetadata(voiceToUse, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3).then(() => {
          const prosodyOptions = new ProsodyOptions();
          // 语速统一由 audioElement.playbackRate 控制，避免与 TTS 变速叠乘


          const readable = tts.toStream(chunk, prosodyOptions);
          this.registerStream(readable);

          readable.on('data', (data: Uint8Array) => {
            if (this.currentPlaybackId !== activePlaybackAttemptId) {
              return;
            }
            this.completeMp3BufferArray.push(data);
            this.mseAudioQueue.push(data);

            // Set up MSE if this is the first chunk
            if (isFirstChunk && !this.sourceBuffer) {
              this.setupMSEForChunks(activePlaybackAttemptId);
            }

            this.appendNextChunkToSourceBuffer();
          });

          readable.on('end', () => {
            resolve();
          });

          // Add error handling if possible
          try {
            (readable as any).on('error', (error: any) => {
              reject(error);
            });
          } catch (e) {
            // Error listener couldn't be attached, continue
          }
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * Process a single chunk with fallback method
   */
  private async processChunkFallback(chunk: string, activePlaybackAttemptId: number, isFirstChunk: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        const tts = new EdgeTTSClient(this.settings.proxyUrl);
        const voiceToUse = this.settings.customVoice.trim() || this.settings.selectedVoice;

        tts.setMetadata(voiceToUse, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3).then(() => {
          const prosodyOptions = new ProsodyOptions();
          // 语速统一由 audioElement.playbackRate 控制，避免与 TTS 变速叠乘


          const readable = tts.toStream(chunk, prosodyOptions);
          this.registerStream(readable);

          readable.on('data', (data: Uint8Array) => {
            if (this.currentPlaybackId !== activePlaybackAttemptId) {
              return;
            }
            this.completeMp3BufferArray.push(data);
          });

          readable.on('end', () => {
            resolve();
          });

          // Add error handling if possible
          try {
            (readable as any).on('error', (error: any) => {
              reject(error);
            });
          } catch (e) {
            // Error listener couldn't be attached, continue
          }
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * Set up MSE for chunked playback
   */
  private setupMSEForChunks(activePlaybackAttemptId: number): void {
    if (!this.mediaSource) {
      this.mediaSource = new MediaSource();
      this.audioElement.src = URL.createObjectURL(this.mediaSource);

      this.mediaSource.addEventListener('sourceopen', () => {
        if (this.currentPlaybackId !== activePlaybackAttemptId || !this.mediaSource) return;

        try {
          this.sourceBuffer = this.mediaSource.addSourceBuffer('audio/mpeg');
          this.sourceBuffer.mode = 'sequence';

          this.sourceBuffer.addEventListener('updateend', () => {
            this.isAppendingBuffer = false;
            if (!this.isPaused && this.audioElement.paused && this.sourceBuffer && this.sourceBuffer.buffered.length > 0) {
              this.audioElement.play().catch(error => {
                console.error("Error starting chunked MSE playback:", error);
              });
            }
            this.appendNextChunkToSourceBuffer();
          });

          this.sourceBuffer.addEventListener('error', (ev) => {
            console.error('SourceBuffer error in chunked playback', ev);
            this.stopPlaybackInternal();
          });

          this.appendNextChunkToSourceBuffer();
        } catch (e) {
          console.error('Error setting up MediaSource for chunks:', e);
          this.stopPlaybackInternal();
        }
      });
    }
  }
} 
