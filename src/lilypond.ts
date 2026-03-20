import * as path from "path";
import * as fs from "fs";
import * as temp from "temp";
import { spawn } from "child_process";
import {
	App,
	MarkdownPostProcessorContext,
	MarkdownRenderChild,
} from "obsidian";
import {
	MidiPlaybackController,
	findMidiOutputByName,
	getMidiOutputs,
	parseMidiFile,
} from "./midi";
import {
	EditorLogger,
	LilypondInlineEditor,
} from "./editor";

// windows path: "C:\Program Files (x86)\LilyPond\usr\bin\lilypond-windows.exe"

interface BlockCommands {
	listMidiDevices: boolean;
	midiOutputName: string | null;
}

interface RenderArtifacts {
	svgMarkup: string;
	midiPath: string | null;
}

class BlockConsole implements EditorLogger {
	private lines: string[] = [];
	private visible = false;

	constructor(private readonly element: HTMLPreElement) {}

	push(message: string): void {
		for (const rawLine of message.split(/\r?\n/)) {
			const line = rawLine.trimEnd();

			if (!line) {
				continue;
			}

			this.lines.push(line);
		}

		if (this.lines.length > 500) {
			this.lines = this.lines.slice(this.lines.length - 500);
		}

		this.element.textContent = this.lines.join("\n");
	}

	show(): void {
		this.visible = true;
		this.element.classList.remove("is-hidden");
	}

	hide(): void {
		this.visible = false;
		this.element.classList.add("is-hidden");
	}

	toggle(): void {
		if (this.visible) {
			this.hide();
			return;
		}

		this.show();
	}

	isVisible(): boolean {
		return this.visible;
	}
}

class BlockLifecycle extends MarkdownRenderChild {
	private cleanups: Array<() => void> = [];

	registerCleanup(cleanup: () => void): void {
		this.cleanups.push(cleanup);
	}

	onunload(): void {
		for (let index = this.cleanups.length - 1; index >= 0; index -= 1) {
			try {
				this.cleanups[index]();
			} catch (error) {
				console.error(error);
			}
		}

		this.cleanups = [];
	}
}

let activePlayback: MidiPlaybackController | null = null;

export const render = async function (
	lilypondCode: string,
	lilypondPath: string,
	el: HTMLElement,
	app: App,
	ctx: MarkdownPostProcessorContext
) {
	const ui = createBlockUi(el);
	const logger = new BlockConsole(ui.consoleEl);
	const lifecycle = new BlockLifecycle(ui.root);
	ctx.addChild(lifecycle);

	let playback: MidiPlaybackController | null = null;
	let editor: LilypondInlineEditor | null = null;
	let disposed = false;
	let renderVersion = 0;

	const setProgress = (ratio: number) => {
		ui.progressFill.style.transform = `translateY(-50%) scaleX(${Math.max(0, Math.min(ratio, 1))})`;
	};

	const syncConsoleToggleState = () => {
		ui.consoleToggleButton.classList.toggle("is-active", logger.isVisible());
	};

	const resetPlayerUi = () => {
		ui.transportButton.disabled = true;
		setTransportButtonState(ui.transportButton, false);
		setProgress(0);
	};

	const clearPlayback = () => {
		if (!playback) {
			return;
		}

		if (activePlayback === playback) {
			activePlayback = null;
		}

		playback.destroy();
		playback = null;
	};

	const bindPlayback = (player: MidiPlaybackController) => {
		clearPlayback();
		playback = player;
		ui.transportButton.disabled = false;
		setTransportButtonState(ui.transportButton, false);
	};

	const applyRenderedSource = async (
		source: string,
		options: { restorePendingEditor: boolean }
	): Promise<void> => {
		const commands = parseBlockCommands(source);
		const version = renderVersion + 1;
		renderVersion = version;

		clearPlayback();
		resetPlayerUi();
		ui.renderEl.classList.remove("lily-error");

		try {
			const artifacts = await renderLilypond(source, lilypondPath, logger);

			if (disposed || version !== renderVersion) {
				return;
			}

			ui.renderEl.classList.remove("lily-error");
			ui.renderEl.innerHTML = artifacts.svgMarkup;

			if (options.restorePendingEditor) {
				editor?.restoreIfPending(source);
			}

			if (commands.listMidiDevices) {
				await logMidiOutputs(logger);

				if (disposed || version !== renderVersion) {
					return;
				}

				logger.show();
				syncConsoleToggleState();
			}

			if (!artifacts.midiPath) {
				return;
			}

			let midiOutputName = commands.midiOutputName;
			let midiOutput = null;

			if (midiOutputName) {
				midiOutput = await findMidiOutputByName(midiOutputName);
			} else {
				const outputs = await getMidiOutputs();

				if (disposed || version !== renderVersion) {
					return;
				}

				midiOutput = outputs[0] ?? null;
				midiOutputName = midiOutput?.name ?? "unnamed output";

				if (midiOutput) {
					logger.push(`MIDI default -> ${midiOutputName}`);
				}
			}

			if (disposed || version !== renderVersion) {
				return;
			}

			if (!midiOutput) {
				if (commands.midiOutputName) {
					logger.push(`MIDI output not found: ${midiOutputName}`);
					await logMidiOutputs(logger);

					if (disposed || version !== renderVersion) {
						return;
					}
				} else {
					logger.push("No MIDI outputs available.");
				}

				logger.show();
				syncConsoleToggleState();
				return;
			}

			const sequence = parseMidiFile(artifacts.midiPath);
			midiOutputName = midiOutput.name ?? midiOutputName;

			bindPlayback(
				new MidiPlaybackController(midiOutput, sequence, {
					onProgress: setProgress,
					onStateChange: (isPlaying) => {
						ui.transportButton.disabled = false;
						setTransportButtonState(ui.transportButton, isPlaying);

						if (!isPlaying && activePlayback === playback) {
							activePlayback = null;
						}
					},
					onLog: (message) => {
						logger.push(message);
					},
				})
			);

			logger.push(`MIDI ready -> ${midiOutputName}`);
		} catch (error) {
			if (disposed || version !== renderVersion) {
				return;
			}

			console.error(error);
			logger.push(formatError(error));
			logger.show();
			syncConsoleToggleState();
			resetPlayerUi();
			ui.renderEl.classList.add("lily-error");
			ui.renderEl.textContent = formatError(error);
		}
	};

	editor = new LilypondInlineEditor(
		app,
		ctx,
		{
			rootEl: ui.root,
			toggleButton: ui.editorToggleButton,
			panelEl: ui.editorEl,
			onApply: async (source) => {
				await applyRenderedSource(source, { restorePendingEditor: false });
			},
		},
		logger,
		lilypondCode
	);

	lifecycle.registerCleanup(() => {
		disposed = true;
		editor?.destroy();
		clearPlayback();
	});

	resetPlayerUi();

	ui.transportButton.addEventListener("click", () => {
		if (!playback) {
			return;
		}

		if (playback.isPlaying()) {
			playback.stop();

			if (activePlayback === playback) {
				activePlayback = null;
			}

			return;
		}

		if (activePlayback && activePlayback !== playback) {
			activePlayback.stop();
		}

		activePlayback = playback;
		playback.play();
	});
	ui.consoleToggleButton.addEventListener("click", () => {
		logger.toggle();
		syncConsoleToggleState();
	});

	await applyRenderedSource(lilypondCode, { restorePendingEditor: true });
};

function createBlockUi(el: HTMLElement): {
	root: HTMLDivElement;
	transportButton: HTMLButtonElement;
	progressFill: HTMLDivElement;
	consoleToggleButton: HTMLButtonElement;
	editorToggleButton: HTMLButtonElement;
	consoleEl: HTMLPreElement;
	editorEl: HTMLDivElement;
	renderEl: HTMLDivElement;
} {
	const root = document.createElement("div");
	root.className = "lily-block";

	const controlsEl = document.createElement("div");
	controlsEl.className = "lily-controls";

	const consoleToggleButton = createTextButton("C", "Toggle LilyPond console");
	consoleToggleButton.classList.add("lily-button-console");

	const editorToggleButton = createTextButton("E", "Toggle LilyPond editor");
	editorToggleButton.classList.add("lily-button-editor");

	const transportButton = createTransportButton();
	transportButton.disabled = true;

	const progressEl = document.createElement("div");
	progressEl.className = "lily-progress";

	const progressFill = document.createElement("div");
	progressFill.className = "lily-progress-fill";
	progressEl.appendChild(progressFill);

	controlsEl.append(consoleToggleButton, editorToggleButton, transportButton, progressEl);

	const renderEl = document.createElement("div");
	renderEl.className = "lily-render";

	const consoleEl = document.createElement("pre");
	consoleEl.className = "lily-console is-hidden";

	const editorEl = document.createElement("div");
	editorEl.className = "lily-editor-panel is-hidden";

	root.append(controlsEl, renderEl, consoleEl, editorEl);
	el.replaceChildren(root);

	return {
		root,
		transportButton,
		progressFill,
		consoleToggleButton,
		editorToggleButton,
		consoleEl,
		editorEl,
		renderEl,
	};
}

function createTextButton(text: string, label: string): HTMLButtonElement {
	const button = document.createElement("button");
	button.className = "lily-button lily-button-text";
	button.type = "button";
	button.textContent = text;
	button.setAttribute("aria-label", label);
	button.title = label;
	return button;
}

function createTransportButton(): HTMLButtonElement {
	const button = document.createElement("button");
	button.className = "lily-button lily-button-icon";
	button.type = "button";
	setTransportButtonState(button, false);
	return button;
}

function setTransportButtonState(
	button: HTMLButtonElement,
	isPlaying: boolean
): void {
	const label = isPlaying ? "Stop MIDI" : "Play MIDI";
	button.replaceChildren(createIconSvg(isPlaying ? "stop" : "play"));
	button.setAttribute("aria-label", label);
	button.title = label;
}

function createIconSvg(iconName: "play" | "stop"): SVGSVGElement {
	const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	icon.setAttribute("viewBox", "0 0 16 16");
	icon.setAttribute("aria-hidden", "true");
	icon.classList.add("lily-icon");

	const shape = document.createElementNS("http://www.w3.org/2000/svg", "path");

	if (iconName === "play") {
		shape.setAttribute("d", "M5 3.5v9l7-4.5-7-4.5z");
	} else {
		shape.setAttribute("d", "M4.5 4.5h7v7h-7z");
	}

	shape.setAttribute("fill", "currentColor");
	icon.appendChild(shape);
	return icon;
}

async function renderLilypond(
	lilypondCode: string,
	lilypondPath: string,
	logger: BlockConsole
): Promise<RenderArtifacts> {
	temp.track();
	const tempDir = temp.mkdirSync("obsidian-lily");
	const lilypondSourcePath = path.join(tempDir, "score.ly");

	fs.writeFileSync(lilypondSourcePath, lilypondCode, "utf8");
	logger.push(`lilypond -> ${path.basename(lilypondPath)}`);

	await runLilypondProcess(lilypondPath, tempDir, lilypondSourcePath, logger);

	if (!hasSvgOutput(tempDir) && shouldRetryWithLayoutFallback(lilypondCode)) {
		logger.push("No SVG output found. Retrying with injected \\layout {} for preview.");

		const fallbackSourcePath = path.join(tempDir, "score-preview.ly");
		fs.writeFileSync(
			fallbackSourcePath,
			injectLayoutFallback(lilypondCode),
			"utf8"
		);

		await runLilypondProcess(lilypondPath, tempDir, fallbackSourcePath, logger);
	}

	return {
		svgMarkup: readSvgMarkup(tempDir),
		midiPath: readMidiPath(tempDir),
	};
}

function runLilypondProcess(
	lilypondPath: string,
	outputDir: string,
	sourcePath: string,
	logger: BlockConsole
): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			lilypondPath,
			[
				"-dbackend=svg",
				"-dpoint-and-click=false",
				"-fsvg",
				"--output",
				outputDir,
				sourcePath,
			],
			{
				windowsHide: true,
			}
		);

		pipeProcessStream(child.stdout, logger);
		pipeProcessStream(child.stderr, logger);

		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) {
				resolve();
				return;
			}

			reject(new Error(`LilyPond exited with code ${code}.`));
		});
	});
}

function pipeProcessStream(
	stream: NodeJS.ReadableStream | null,
	logger: BlockConsole
): void {
	if (!stream) {
		return;
	}

	let buffer = "";
	stream.on("data", (chunk: Buffer | string) => {
		buffer += chunk.toString();
		const lines = buffer.split(/\r?\n/);
		buffer = lines.pop() ?? "";

		for (const line of lines) {
			if (line.trim()) {
				logger.push(line);
			}
		}
	});

	stream.on("end", () => {
		if (buffer.trim()) {
			logger.push(buffer);
		}
	});
}

function readSvgMarkup(outputDir: string): string {
	const svgFiles = getSvgFiles(outputDir);

	if (svgFiles.length === 0) {
		throw new Error("No SVG output generated. Add \\layout {} to the score, or let the plugin inject it by keeping \\midi {} in the block.");
	}

	return svgFiles
		.map((fileName) => fs.readFileSync(path.join(outputDir, fileName), "utf8"))
		.join("\n");
}

function getSvgFiles(outputDir: string): string[] {
	return fs.readdirSync(outputDir)
		.filter((fileName) => fileName.endsWith(".svg"))
		.sort((left, right) => left.localeCompare(right));
}

function hasSvgOutput(outputDir: string): boolean {
	return getSvgFiles(outputDir).length > 0;
}

function readMidiPath(outputDir: string): string | null {
	const midiFile = fs.readdirSync(outputDir)
		.filter((fileName) => fileName.endsWith(".midi") || fileName.endsWith(".mid"))
		.sort((left, right) => left.localeCompare(right))[0];

	return midiFile ? path.join(outputDir, midiFile) : null;
}

function parseBlockCommands(lilypondCode: string): BlockCommands {
	let listMidiDevices = false;
	let midiOutputName: string | null = null;

	for (const line of lilypondCode.split(/\r?\n/)) {
		if (/^\s*%\s*midi\s+list(?:\s+#.*)?\s*$/i.test(line)) {
			listMidiDevices = true;
			continue;
		}

		const midiOutMatch = line.match(/^\s*%\s*midi\s+out\s+["'](.+?)["'](?:\s+#.*)?\s*$/i);

		if (midiOutMatch) {
			midiOutputName = midiOutMatch[1];
		}
	}

	return {
		listMidiDevices,
		midiOutputName,
	};
}

async function logMidiOutputs(logger: BlockConsole): Promise<void> {
	const outputs = await getMidiOutputs();

	if (outputs.length === 0) {
		logger.push("No MIDI outputs available.");
		return;
	}

	logger.push(`MIDI outputs (${outputs.length})`);

	for (const output of outputs) {
		logger.push(`- ${output.name ?? "unnamed output"}`);
	}
}

function formatError(error: unknown): string {
	if (error instanceof Error) {
		return error.message;
	}

	return String(error);
}

function shouldRetryWithLayoutFallback(lilypondCode: string): boolean {
	return lilypondCode.includes("\\midi") && !lilypondCode.includes("\\layout");
}

function injectLayoutFallback(lilypondCode: string): string {
	const scoreRanges = findScoreRanges(lilypondCode);

	if (scoreRanges.length === 0) {
		return lilypondCode;
	}

	let output = lilypondCode;

	for (let index = scoreRanges.length - 1; index >= 0; index -= 1) {
		const range = scoreRanges[index];
		const scoreBody = output.slice(range.bodyStart, range.end);

		if (!scoreBody.includes("\\midi") || scoreBody.includes("\\layout")) {
			continue;
		}

		output = `${output.slice(0, range.end)}\n\\layout {}\n${output.slice(range.end)}`;
	}

	return output;
}

function findScoreRanges(lilypondCode: string): Array<{
	bodyStart: number;
	end: number;
}> {
	const ranges: Array<{ bodyStart: number; end: number }> = [];
	let index = 0;

	while (index < lilypondCode.length) {
		const scoreIndex = lilypondCode.indexOf("\\score", index);

		if (scoreIndex === -1) {
			break;
		}

		let braceIndex = scoreIndex + "\\score".length;

		while (
			braceIndex < lilypondCode.length &&
			/\s/.test(lilypondCode[braceIndex])
		) {
			braceIndex += 1;
		}

		if (lilypondCode[braceIndex] !== "{") {
			index = scoreIndex + "\\score".length;
			continue;
		}

		const end = findMatchingBrace(lilypondCode, braceIndex);

		if (end === -1) {
			break;
		}

		ranges.push({
			bodyStart: braceIndex + 1,
			end,
		});

		index = end + 1;
	}

	return ranges;
}

function findMatchingBrace(lilypondCode: string, openBraceIndex: number): number {
	let depth = 0;
	let inString = false;
	let inLineComment = false;

	for (let index = openBraceIndex; index < lilypondCode.length; index += 1) {
		const char = lilypondCode[index];
		const previousChar = index === 0 ? "" : lilypondCode[index - 1];

		if (inLineComment) {
			if (char === "\n") {
				inLineComment = false;
			}
			continue;
		}

		if (char === "%" && !inString) {
			inLineComment = true;
			continue;
		}

		if (char === "\"" && previousChar !== "\\") {
			inString = !inString;
			continue;
		}

		if (inString) {
			continue;
		}

		if (char === "{") {
			depth += 1;
			continue;
		}

		if (char === "}") {
			depth -= 1;

			if (depth === 0) {
				return index;
			}
		}
	}

	return -1;
}
