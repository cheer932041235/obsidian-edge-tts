import { Plugin, MarkdownView, Notice, Editor, MarkdownFileInfo, Platform } from 'obsidian';
import { EdgeTTSPluginSettings, EdgeTTSPluginSettingTab, DEFAULT_SETTINGS } from './modules/settings';
import { AudioPlaybackManager } from './modules/audio-playback';
import { FileOperationsManager } from './modules/file-operations';
import { UIManager } from './modules/ui-components';
import { TTSEngine, TTSTaskStatus } from './modules/tts-engine';
import { OUTPUT_FORMAT } from './modules/tts-client-wrapper';
import { ChunkedProgressManager } from './modules/ChunkedProgressManager';
import { ChunkedGenerator } from './modules/chunked-generator';
import { checkAndTruncateContent, shouldShowNotices, locateTextInContent } from './utils';
import { ReadingHighlighter } from './modules/reading-highlighter';
import { PlaybackPanelView, VIEW_TYPE_EDGE_TTS_PLAYBACK_PANEL } from './ui/PlaybackPanelView';

export default class EdgeTTSPlugin extends Plugin {
	settings: EdgeTTSPluginSettings;
	audioManager: AudioPlaybackManager;
	fileManager: FileOperationsManager;
	uiManager: UIManager;
	ttsEngine: TTSEngine;
	chunkedProgressManager: ChunkedProgressManager;
	playbackPanelView?: PlaybackPanelView;
	readingHighlighter: ReadingHighlighter;

	// 记录最近一次活动的 Markdown 视图：点击侧边面板后活动叶子会变成面板本身，
	// 必须靠它才能找回用户刚才编辑的那篇笔记（及其光标位置）
	private lastActiveMarkdownView: MarkdownView | null = null;

	// Task tracking for MP3 generation
	private mp3GenerationTasks: Map<string, { taskId: string, editor?: Editor, filePath?: string }> = new Map();

	async onload() {
		if (process.env.NODE_ENV === 'development') {
			console.log('Loading Obsidian Edge TTS Plugin');
		}

		await this.loadSettings(); // 1. Load settings first

		this.registerView(VIEW_TYPE_EDGE_TTS_PLAYBACK_PANEL, (leaf) => {
			const view = new PlaybackPanelView(leaf, this);
			this.playbackPanelView = view;
			return view;
		});

		this.registerEvent(
			this.app.workspace.on('active-leaf-change', () => {
				const view = this.app.workspace.getActiveViewOfType(MarkdownView);
				if (view?.file) {
					this.lastActiveMarkdownView = view;
				}
				this.playbackPanelView?.refreshNoteTitle();
			})
		);

		this.app.workspace.onLayoutReady(() => {
			const view = this.app.workspace.getActiveViewOfType(MarkdownView);
			if (view?.file) {
				this.lastActiveMarkdownView = view;
			}
		});

		// 2. Define temp audio path
		const tempAudioDir = this.app.vault.configDir + "/plugins/" + this.manifest.id + "/temp";
		const tempAudioPath = tempAudioDir + "/tts-temp-audio.mp3";

		// 3. Initialize FileOperationsManager
		this.fileManager = new FileOperationsManager(this.app, this.settings, tempAudioPath);

		// 4. Clean up expired temp audio file from a previous session
		await this.fileManager.cleanupExpiredTempAudioFile(this.settings.tempAudioRetentionDays);

		// 5. Ensure temp directory for audio exists
		if (!await this.app.vault.adapter.exists(tempAudioDir)) {
			await this.app.vault.adapter.mkdir(tempAudioDir);
		}

		// 6. Initialize TTSEngine
		this.ttsEngine = new TTSEngine(this.settings);

		// 7. Initialize AudioPlaybackManager
		this.audioManager = new AudioPlaybackManager(
			this.settings,
			this.updateStatusBar.bind(this),
			// Callbacks for floating UI - these will be set properly later
			(data) => { console.warn("showFloatingPlayerCallback not yet initialized with data:", data); },
			() => { console.warn("hideFloatingPlayerCallback not yet initialized"); },
			(data) => { console.warn("updateFloatingPlayerCallback not yet initialized with data:", data); },
			this.fileManager,
			this.app
		);

		// 7b. 朗读跟随高亮
		this.readingHighlighter = new ReadingHighlighter();
		this.readingHighlighter.setEnabled(this.settings.followReadingHighlight);
		this.audioManager.setReadingCallbacks(
			(text, view) => {
				if (!text) {
					this.readingHighlighter.clear();
					return;
				}
				this.readingHighlighter.start(text, view);
			},
			(offset) => this.readingHighlighter.update(offset)
		);

		// 9. Now, properly set the callbacks in AudioPlaybackManager
		this.audioManager.setFloatingPlayerCallbacks(
			(data) => {
				this.playbackPanelView?.updatePlaybackState(data);
			},
			() => {
				this.playbackPanelView?.updatePlaybackState({ currentTime: 0, duration: 0, isPlaying: false, isLoading: false });
			},
			(data) => {
				this.playbackPanelView?.updatePlaybackState(data);
			}
		);

		// 10. Initialize UIManager
		this.uiManager = new UIManager(this, this.settings, this.audioManager, this.ttsEngine);

		// 12. Initialize ChunkedProgressManager
		this.chunkedProgressManager = new ChunkedProgressManager();

		// Add settings tab
		this.addSettingTab(new EdgeTTSPluginSettingTab(this.app, this));

		// Initialize UI
		this.uiManager.addPluginRibbonIcon();
		if (this.settings.showStatusBarButton) this.uiManager.initializeStatusBar();
		if (this.settings.showMenuItems) this.uiManager.addPluginMenuItems();

		// Start task monitoring for background processing
		this.registerInterval(
			window.setInterval(() => this.monitorTasks(), 1000)
		);

		this.registerInterval(
			window.setInterval(() => {
				this.fileManager.cleanupExpiredTempAudioFile(this.settings.tempAudioRetentionDays);
			}, 60 * 60 * 1000)
		);

		// Add command to read notes aloud
		this.addCommand({
			id: 'open-playback-panel',
			name: '打开语音朗读面板',
			callback: () => {
				this.activatePlaybackPanel();
			}
		});

		// Add command to read notes aloud
		this.addCommand({
			id: 'read-note-aloud',
			name: '朗读当前笔记/选区',
			editorCallback: (editor, view) => {
				this.activatePlaybackPanel();
				this.readNoteAloud(editor, view);
			}
		});

		// Add command to generate MP3 (desktop only)
		if (!Platform.isMobile) {
			this.addCommand({
				id: 'generate-mp3',
				name: '生成 MP3 音频',
				editorCallback: (editor, view) => {
					this.generateMP3(editor, view);
				}
			});
		}

		// Add command to stop playback
		this.addCommand({
			id: 'stop-tts-playback',
			name: '停止语音朗读',
			callback: () => {
				this.audioManager.stopPlayback();
			}
		});

		// Add enhanced keyboard shortcuts for playback control
		this.addCommand({
			id: 'pause-resume-playback',
			name: '暂停/继续语音朗读',
			// hotkeys: [{ modifiers: ['Ctrl'], key: ' ' }], // Ctrl+Space like media players
			callback: () => {
				if (this.audioManager.isPlaybackPaused()) {
					this.audioManager.resumePlayback();
				} else {
					this.audioManager.pausePlayback();
				}
			}
		});

		this.addCommand({
			id: 'jump-forward-10s',
			name: '快进 10 秒',
			// hotkeys: [{ modifiers: ['Ctrl'], key: 'ArrowRight' }],
			callback: () => this.audioManager.jumpForward()
		});

		this.addCommand({
			id: 'jump-backward-10s',
			name: '后退 10 秒',
			// hotkeys: [{ modifiers: ['Ctrl'], key: 'ArrowLeft' }],
			callback: () => this.audioManager.jumpBackward()
		});

		this.addCommand({
			id: 'read-selected-text',
			name: '朗读选中文本',
			// hotkeys: [{ modifiers: ['Ctrl', 'Shift'], key: 'r' }],
			editorCallback: (editor, view) => {
				const selectedText = editor.getSelection();
				if (selectedText.trim()) {
					this.audioManager.startPlayback(selectedText, view.file ? `${view.file.basename}（选区）` : '选中文本', { sourceView: view instanceof MarkdownView ? view : null });
				} else {
					if (shouldShowNotices(this.settings)) new Notice('没有选中文本。');
				}
			}
		});

		this.addCommand({
			id: 'show-floating-playback-controls',
			name: '打开语音朗读面板',
			callback: () => {
				this.activatePlaybackPanel();
			}
		});

		this.addCommand({
			id: 'read-from-cursor',
			name: '从选中处朗读（读到文末）',
			editorCallback: (editor, view) => {
				this.activatePlaybackPanel();
				this.readFromCursor(editor, view);
			}
		});

		// Queue management commands (only if queue feature is enabled)
		if (this.settings.enableQueueFeature) {
			this.addCommand({
				id: 'add-note-to-queue',
				name: '将当前笔记加入朗读队列',
				editorCallback: (editor, view) => {
					const noteTitle = view.file?.basename || '未命名';
					const content = editor.getValue();
					this.audioManager.addToQueue(content, noteTitle);
				}
			});

			this.addCommand({
				id: 'add-selection-to-queue',
				name: '将选中文本加入朗读队列',
				editorCallback: (editor, view) => {
					const selectedText = editor.getSelection();
					if (selectedText.trim()) {
						const noteTitle = view.file?.basename || '未命名';
						this.audioManager.addToQueue(selectedText, `${noteTitle}（选区）`);
					} else {
						if (shouldShowNotices(this.settings)) new Notice('没有选中文本。');
					}
				}
			});

			this.addCommand({
				id: 'play-queue',
				name: '播放整个朗读队列',
				callback: () => {
					this.audioManager.playQueue();
				}
			});

			this.addCommand({
				id: 'clear-queue',
				name: '清空朗读队列',
				callback: () => {
					this.audioManager.clearQueue();
				}
			});

			this.addCommand({
				id: 'show-queue-status',
				name: '查看朗读队列状态',
				callback: () => {
					const status = this.audioManager.getQueueStatus();
					const message = status.queue.length === 0
						? '朗读队列为空。'
						: `朗读队列共有 ${status.queue.length} 项。${status.isPlayingFromQueue ? `正在播放第 ${status.currentIndex + 1} 项。` : '当前未从队列播放。'}`;
					if (this.settings.showNotices) new Notice(message);
				}
			});
		}

		// Sleep timer commands
		this.addCommand({
			id: 'set-sleep-timer-15min',
			name: '设置 15 分钟睡眠定时',
			callback: () => {
				this.audioManager.setSleepTimer(15);
			}
		});

		this.addCommand({
			id: 'set-sleep-timer-30min',
			name: '设置 30 分钟睡眠定时',
			callback: () => {
				this.audioManager.setSleepTimer(30);
			}
		});

		this.addCommand({
			id: 'set-sleep-timer-60min',
			name: '设置 60 分钟睡眠定时',
			callback: () => {
				this.audioManager.setSleepTimer(60);
			}
		});

		this.addCommand({
			id: 'cancel-sleep-timer',
			name: '取消睡眠定时',
			callback: () => {
				this.audioManager.cancelSleepTimer();
			}
		});

		// Add command for force chunked generation (useful for testing or manual override, desktop only)
		if (!Platform.isMobile) {
			this.addCommand({
				id: 'force-chunked-mp3-generation',
				name: '强制分段生成 MP3',
				editorCallback: (editor, view) => {
					const selectedText = editor.getSelection() || editor.getValue();
					if (selectedText.trim()) {
						// Check content limits and truncate if necessary
						const truncationResult = checkAndTruncateContent(selectedText);

						if (truncationResult.wasTruncated) {
							const limitValue = truncationResult.truncationReason === 'words' ? '5000 词' : '30000 字符';

							if (this.settings.showNotices) {
								new Notice(
									`内容超过 MP3 生成上限（${limitValue}），` +
									`仅为前 ${truncationResult.finalWordCount.toLocaleString()} 词生成 MP3` +
									`（${truncationResult.finalCharCount.toLocaleString()} 字符），` +
									`原文共 ${truncationResult.originalWordCount.toLocaleString()} 词。`,
									8000 // Show notice for 8 seconds
								);
							}
						}

						this.generateChunkedMP3(truncationResult.content, editor, view.file?.path);
					} else {
						if (this.settings.showNotices) new Notice('没有可用于分段生成的文本。');
					}
				}
			});
		}

		// Debug command for Media Session API (experimental features)
		this.addCommand({
			id: 'debug-media-session',
			name: '调试媒体会话 API 支持',
			callback: () => {
				const hasMediaSession = 'mediaSession' in navigator;
				const hasMetadata = hasMediaSession && 'MediaMetadata' in window;
				const experimentalEnabled = this.settings.enableExperimentalFeatures;
				const isAndroid = /Android/i.test(navigator.userAgent);
				const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);

				const info = [
					`Media Session API: ${hasMediaSession ? '✅ Supported' : '❌ Not supported'}`,
					`MediaMetadata: ${hasMetadata ? '✅ Supported' : '❌ Not supported'}`,
					`Experimental features: ${experimentalEnabled ? '✅ Enabled' : '❌ Disabled'}`,
					`Platform: ${Platform.isMobile ? 'Mobile' : 'Desktop'}`,
					`OS: ${isAndroid ? 'Android' : isIOS ? 'iOS' : 'Other'}`,
					`Expected to work: ${hasMediaSession && experimentalEnabled ? (isIOS ? '✅ Yes (iOS)' : isAndroid ? '⚠️ Maybe (Android)' : '⚠️ Unknown') : '❌ No'}`,
				];

				console.log('Media Session Debug Info:', info);
				new Notice(`Media Session Debug:\n${info.join('\n')}`, 12000);
			}
		});
	}

	async activatePlaybackPanel(): Promise<void> {
		let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_EDGE_TTS_PLAYBACK_PANEL)[0];
		if (!leaf) {
			leaf = this.app.workspace.getRightLeaf(false) || this.app.workspace.getLeaf(true);
			await leaf.setViewState({ type: VIEW_TYPE_EDGE_TTS_PLAYBACK_PANEL, active: true });
		}
		this.app.workspace.revealLeaf(leaf);
		this.playbackPanelView?.refresh();
	}

	/**
	 * 解析朗读目标视图：优先当前活动的 Markdown 视图；若焦点在侧边面板上，
	 * 回退到最近一次活动且仍然打开着的 Markdown 视图；最后才遍历所有叶子兜底。
	 */
	getTargetMarkdownView(): MarkdownView | null {
		const active = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (active?.file) {
			this.lastActiveMarkdownView = active;
			return active;
		}

		const last = this.lastActiveMarkdownView;
		if (last?.file) {
			let stillAttached = false;
			this.app.workspace.iterateAllLeaves((leaf) => {
				if (leaf.view === last) stillAttached = true;
			});
			if (stillAttached) return last;
			this.lastActiveMarkdownView = null;
		}

		for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
			if (leaf.view instanceof MarkdownView && leaf.view.file) {
				return leaf.view;
			}
		}
		return null;
	}

	async readFromCursor(editor?: Editor, view?: MarkdownView | MarkdownFileInfo): Promise<boolean> {
		let mdView: MarkdownView | null = view instanceof MarkdownView ? view : null;
		if (!mdView) mdView = this.getTargetMarkdownView();
		const sourceTitle = mdView?.file?.basename ?? view?.file?.basename;
		if (!editor && view) editor = view.editor;
		if (!editor && mdView) editor = mdView.editor;

		if (!editor) {
			if (shouldShowNotices(this.settings)) new Notice('当前没有可朗读的编辑器或笔记视图。');
			return false;
		}

		const content = editor.getValue();
		let startOffset: number;

		if (mdView?.getMode() === 'preview') {
			// 阅读视图：编辑器的光标/选区不反映用户在渲染页面上的选择
			// （这就是"选了字还是从标题开始读"的原因），
			// 改用渲染层选中的文字回原文定位
			const domSelection = window.getSelection()?.toString() ?? '';
			startOffset = locateTextInContent(content, domSelection);
			if (startOffset < 0) {
				if (shouldShowNotices(this.settings)) {
					new Notice(domSelection.trim()
						? '未能在原文中定位选中的文字，请换一段更有辨识度的文字试试。'
						: '请先在正文中选中几个字，用于定位朗读起点。');
				}
				return false;
			}
		} else {
			// 编辑视图：选区起点即定位；没有选区时 'from' 就是光标位置，自然兜底
			startOffset = editor.posToOffset(editor.getCursor('from'));
		}

		const textFromCursor = content.slice(startOffset);
		if (!textFromCursor.trim()) {
			if (shouldShowNotices(this.settings)) new Notice('选中位置之后没有可朗读的文本。');
			return false;
		}
		await this.audioManager.startPlayback(
			textFromCursor,
			sourceTitle ? `${sourceTitle}（从选中处）` : '从选中处朗读',
			{ sourceView: mdView }
		);
		return true;
	}

	/**
	 * Monitor background TTS tasks
	 */
	private monitorTasks(): void {
		// Check for completed MP3 generation tasks
		for (const [id, taskInfo] of this.mp3GenerationTasks.entries()) {
			const task = this.ttsEngine.getTask(taskInfo.taskId);

			if (!task) {
				this.mp3GenerationTasks.delete(id);
				continue;
			}

			// Handle completed tasks
			if (task.status === TTSTaskStatus.COMPLETED && task.buffer) {
				this.mp3GenerationTasks.delete(id);

				// Save the MP3 file
				this.fileManager.saveMP3File(task.buffer, taskInfo.filePath).then(savedPath => {
					if (savedPath && this.settings.embedInNote) {
						this.fileManager.embedMP3InNote(savedPath, taskInfo.filePath, taskInfo.editor);
					}
				});

				if (this.settings.showNotices) new Notice('MP3 生成完成。');
			}
			// Handle failed tasks
			else if (task.status === TTSTaskStatus.FAILED) {
				this.mp3GenerationTasks.delete(id);
				if (this.settings.showNotices) new Notice(`MP3 生成失败：${task.error || '未知错误'}`);
			}
		}

		// Clean up old tasks periodically (every 5 minutes)
		if (Math.random() < 0.0033) { // ~1/300 chance each second = ~once every 5 minutes
			this.ttsEngine.cleanupOldTasks();
		}
	}

	updateStatusBar(withControls = false): void {
		this.uiManager.updateStatusBar(withControls);
	}

	async readNoteAloud(editor?: Editor, viewInput?: MarkdownView | MarkdownFileInfo, filePath?: string): Promise<boolean> {
		let selectedText = '';
		let playbackTitle: string | undefined;
		let sourceView: MarkdownView | null = null;

		if (filePath) {
			const fileContent = await this.fileManager.extractFileContent(filePath);
			if (fileContent) {
				selectedText = fileContent;
				playbackTitle = filePath.split('/').pop()?.replace(/\.md$/, '');
			} else {
				if (this.settings.showNotices) new Notice('朗读失败：无法读取笔记内容。');
				return false;
			}
		} else {
			const view = viewInput ?? this.getTargetMarkdownView();
			sourceView = view instanceof MarkdownView ? view : null;

			if (!editor && view) editor = view.editor;

			if (editor && view) {
				const selection = editor.getSelection();
				const baseName = view.file?.basename;
				if (selection.trim()) {
					selectedText = selection;
					playbackTitle = baseName ? `${baseName}（选区）` : '选区';
				} else {
					selectedText = editor.getValue();
					playbackTitle = baseName;
				}
			}
		}

		if (!selectedText.trim()) {
			if (shouldShowNotices(this.settings)) new Notice('当前没有可朗读的内容。');
			return false;
		}

		// Check content limits and truncate if necessary
		const truncationResult = checkAndTruncateContent(selectedText);

		if (truncationResult.wasTruncated) {
			const limitValue = truncationResult.truncationReason === 'words' ? '5000 词' : '30000 字符';

			if (this.settings.showNotices) {
				new Notice(
					`内容超过播放上限（${limitValue}），` +
					`本次仅朗读前 ${truncationResult.finalWordCount.toLocaleString()} 词` +
					`（${truncationResult.finalCharCount.toLocaleString()} 字符），` +
					`原文共 ${truncationResult.originalWordCount.toLocaleString()} 词。`,
					8000 // Show notice for 8 seconds
				);
			}
		}

		// Use audio manager for playback with potentially truncated content
		await this.audioManager.startPlayback(truncationResult.content, playbackTitle, { sourceView });
		return true;
	}

	async generateMP3(editor?: Editor, viewInput?: MarkdownView | MarkdownFileInfo, filePath?: string): Promise<void> {
		// Check if we're on mobile - MP3 generation is not supported
		if (Platform.isMobile) {
			if (this.settings.showNotices) {
				new Notice('移动端不支持生成 MP3（文件系统限制），请直接使用语音朗读。');
			}
			return;
		}

		let selectedText = '';

		if (filePath) {
			const fileContent = await this.fileManager.extractFileContent(filePath);
			if (fileContent) {
				selectedText = fileContent;
			} else {
				if (this.settings.showNotices) new Notice('MP3 生成失败：无法读取笔记内容。');
				return;
			}
		} else {
			const view = viewInput ?? this.app.workspace.getActiveViewOfType(MarkdownView);

			if (!editor && view) editor = view.editor;

			if (editor && view) {
				selectedText = editor.getSelection() || editor.getValue();
			}
		}

		if (!selectedText.trim()) {
			if (this.settings.showNotices) new Notice('没有选中文本或可朗读内容。');
			return;
		}

		// Check content limits and truncate if necessary
		const truncationResult = checkAndTruncateContent(selectedText);

		if (truncationResult.wasTruncated) {
			const limitValue = truncationResult.truncationReason === 'words' ? '5000 词' : '30000 字符';

			if (this.settings.showNotices) {
				new Notice(
					`内容超过 MP3 生成上限（${limitValue}），` +
					`仅为前 ${truncationResult.finalWordCount.toLocaleString()} 词生成 MP3` +
					`（${truncationResult.finalCharCount.toLocaleString()} 字符），` +
					`原文共 ${truncationResult.originalWordCount.toLocaleString()} 词。`,
					8000 // Show notice for 8 seconds
				);
			}
		}

		// Use the potentially truncated content
		const contentToProcess = truncationResult.content;

		// Check if the text needs chunking
		if (ChunkedGenerator.needsChunking(contentToProcess, this.settings)) {
			// Use chunked generation
			await this.generateChunkedMP3(contentToProcess, editor, filePath);
			return;
		}

		try {
			if (this.settings.showNotices) new Notice('已在后台开始生成 MP3…');

			// Create a background task for MP3 generation
			const task = this.ttsEngine.createTask(contentToProcess, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);

			// Generate a unique ID for this MP3 generation task
			const generationId = `mp3-${Date.now()}`;

			// Store task information for monitoring
			this.mp3GenerationTasks.set(generationId, {
				taskId: task.id,
				editor,
				filePath
			});
		} catch (error) {
			console.error('Error starting MP3 generation:', error);
			if (this.settings.showNotices) new Notice('无法启动 MP3 生成。');
		}
	}

	/**
	 * Generate MP3 using chunked approach for long texts
	 */
	private async generateChunkedMP3(text: string, editor?: Editor, filePath?: string): Promise<void> {
		// Check if we're on mobile - MP3 generation is not supported
		if (Platform.isMobile) {
			if (this.settings.showNotices) {
				new Notice('移动端不支持生成 MP3（文件系统限制），请直接使用语音朗读。');
			}
			return;
		}

		try {
			const noteTitle = filePath ?
				this.app.vault.getAbstractFileByPath(filePath)?.name?.replace(/\.md$/, '') || 'Note' :
				'Note';

			// Show progress indicator
			this.chunkedProgressManager.show({
				noteTitle,
				totalChunks: ChunkedGenerator.estimateChunkCount(text, this.settings)
			});

			// Generate chunked MP3
			const buffer = await ChunkedGenerator.generateChunkedMP3({
				text,
				settings: this.settings,
				progressManager: this.chunkedProgressManager,
				noteTitle
			});

			if (buffer) {
				// Save the MP3 file
				const savedPath = await this.fileManager.saveMP3File(buffer, filePath);
				if (savedPath && this.settings.embedInNote) {
					await this.fileManager.embedMP3InNote(savedPath, filePath, editor);
				}

				if (this.settings.showNotices) {
					new Notice('分段 MP3 生成完成！');
				}

				// Hide progress after a delay to show completion state
				setTimeout(() => {
					this.chunkedProgressManager.hide();
				}, 3000);
			} else {
				// Error case - progress manager already shows error state
				if (this.settings.showNotices) {
					new Notice('分段 MP3 生成失败。');
				}
				// Hide progress after a longer delay for error state
				setTimeout(() => {
					this.chunkedProgressManager.hide();
				}, 5000);
			}
		} catch (error) {
			console.error('Error in chunked MP3 generation:', error);
			this.chunkedProgressManager.updateState({
				currentPhase: 'error',
				errorMessage: error instanceof Error ? error.message : 'Unknown error occurred'
			});

			if (this.settings.showNotices) {
				new Notice('分段 MP3 生成失败。');
			}

			// Hide progress after a delay for error state
			setTimeout(() => {
				this.chunkedProgressManager.hide();
			}, 5000);
		}
	}

	async loadSettings() {
		const loadedData = await this.loadData();
		this.settings = Object.assign({}, DEFAULT_SETTINGS, loadedData);

		// Ensure textFiltering settings exist for backward compatibility
		if (!this.settings.textFiltering) {
			this.settings.textFiltering = DEFAULT_SETTINGS.textFiltering;
		} else {
			// Merge any missing text filtering properties with defaults
			this.settings.textFiltering = Object.assign({}, DEFAULT_SETTINGS.textFiltering, this.settings.textFiltering);
		}

		// Specifically ensure replaceComparisonSymbols is set for backward compatibility
		if (typeof this.settings.textFiltering.replaceComparisonSymbols === 'undefined') {
			this.settings.textFiltering.replaceComparisonSymbols = DEFAULT_SETTINGS.textFiltering.replaceComparisonSymbols;
		}

		if (typeof this.settings.tempAudioRetentionDays === 'undefined') {
			this.settings.tempAudioRetentionDays = DEFAULT_SETTINGS.tempAudioRetentionDays;
		}

		// 迁移：悬浮播放器已移除，该遗留开关若为 true 会冻结面板刷新，强制关闭
		this.settings.disablePlaybackControlPopover = false;

		// Ensure symbolReplacement settings exist for backward compatibility
		if (!this.settings.symbolReplacement) {
			this.settings.symbolReplacement = DEFAULT_SETTINGS.symbolReplacement;
		} else {
			// Merge any missing symbol replacement properties with defaults
			this.settings.symbolReplacement = Object.assign({}, DEFAULT_SETTINGS.symbolReplacement, this.settings.symbolReplacement);
		}

		// Initial position setting is moved to onload after floatingUIManager is initialized.
	}

	async saveSettings() {
		await this.saveData(this.settings);

		// Update settings in all managers
		this.audioManager.updateSettings(this.settings);
		this.fileManager.updateSettings(this.settings);
		this.uiManager.updateSettings(this.settings);
		this.ttsEngine.updateSettings(this.settings);
		this.readingHighlighter.setEnabled(this.settings.followReadingHighlight);
	}

	onunload() {
		console.log('Unloading Obsidian Edge TTS Plugin');
		this.readingHighlighter.clear();
		this.uiManager.removePluginRibbonIcon();
		this.audioManager.stopPlayback(); // This will also trigger hidePlayer if popover is not disabled, which saves position
		this.uiManager.removeStatusBarButton();

		this.chunkedProgressManager.destroy();

		// No async cleanup in onunload for the temp file.
		// It will be cleaned up on next load by cleanupTempAudioFile() in fileManager.
	}
}
