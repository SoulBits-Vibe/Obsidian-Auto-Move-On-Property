import {
	App,
	Modal,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	TFile,
	normalizePath,
	parseYaml,
} from "obsidian";

interface MoveRule {
	property: string;
	value: string;
	folder: string;
}

interface AutoMoveSettings {
	rules: MoveRule[];
	showMoveToast: boolean;
	showDebugToast: boolean;
	watchedFolders: string;
	watchRoot: boolean;
}

const DEFAULT_SETTINGS: AutoMoveSettings = {
	rules: [],
	showMoveToast: true,
	showDebugToast: false,
	watchedFolders: "",
	watchRoot: true,
};

function isMoveRule(value: unknown): value is MoveRule {
	return typeof value === "object" &&
		value !== null &&
		"property" in value &&
		typeof value.property === "string" &&
		"value" in value &&
		typeof value.value === "string" &&
		"folder" in value &&
		typeof value.folder === "string";
}

function parseSettings(data: unknown): Partial<AutoMoveSettings> {
	if (typeof data !== "object" || data === null) {
		return {};
	}

	const settings: Partial<AutoMoveSettings> = {};
	if ("rules" in data && Array.isArray(data.rules)) {
		settings.rules = data.rules.filter(isMoveRule);
	}
	if ("showMoveToast" in data && typeof data.showMoveToast === "boolean") {
		settings.showMoveToast = data.showMoveToast;
	}
	if ("showDebugToast" in data && typeof data.showDebugToast === "boolean") {
		settings.showDebugToast = data.showDebugToast;
	}
	if ("watchedFolders" in data && typeof data.watchedFolders === "string") {
		settings.watchedFolders = data.watchedFolders;
	}
	if ("watchRoot" in data && typeof data.watchRoot === "boolean") {
		settings.watchRoot = data.watchRoot;
	}

	return settings;
}

interface PlannedMove {
	file: TFile;
	fromPath: string;
	toFolder: string;
	toPath: string;
}

function extractFrontmatter(content: string): string | null {
	const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	return match ? match[1] : null;
}

function parseFrontmatter(yaml: string): unknown {
	try {
		return parseYaml(yaml);
	} catch {
		// Half-typed frontmatter is often invalid YAML. The values as written are still checked.
		return null;
	}
}

// Values exactly as written, so "1.0" or "007" can match before YAML turns them into numbers.
function getWrittenValues(yaml: string, property: string): string[] {
	const lines = yaml.split(/\r?\n/);
	const start = lines.findIndex((line) => line.startsWith(`${property}:`));
	if (start === -1) {
		return [];
	}

	const inline = lines[start].slice(property.length + 1).trim();
	if (inline) {
		return [inline];
	}

	const items: string[] = [];
	for (const line of lines.slice(start + 1)) {
		const item = line.match(/^\s*-\s+(.*)$/);
		if (!item) {
			break;
		}
		items.push(item[1].trim());
	}
	return items;
}

function getParsedValues(parsed: unknown, property: string): string[] {
	if (typeof parsed !== "object" || parsed === null) {
		return [];
	}

	const entry = Object.entries(parsed).find(([key]) => key === property);
	const value: unknown = entry ? entry[1] : null;
	const items: unknown[] = Array.isArray(value) ? value : [value];
	return items
		.filter((item) => typeof item === "string" || typeof item === "number" || typeof item === "boolean")
		.map((item) => String(item).trim());
}

function findMatchingRule(yaml: string, rules: MoveRule[]): MoveRule | null {
	const parsed = parseFrontmatter(yaml);
	for (const rule of rules) {
		const property = rule.property.trim();
		const value = rule.value.trim();
		if (!property || !value || !rule.folder.trim()) {
			continue;
		}

		if (
			getParsedValues(parsed, property).includes(value) ||
			getWrittenValues(yaml, property).includes(value)
		) {
			return rule;
		}
	}
	return null;
}

class AutoMoveOnPropertyPlugin extends Plugin {
	settings: AutoMoveSettings = DEFAULT_SETTINGS;
	private reportedProblems = new Set<string>();

	async onload(): Promise<void> {
		await this.loadSettings();
		this.addSettingTab(new AutoMoveSettingTab(this.app, this));

		this.addCommand({
			id: "sort-existing-notes",
			name: "Sort existing notes",
			callback: () => {
				void this.previewExistingNotes();
			},
		});

		this.registerEvent(
			this.app.vault.on("modify", async (file) => {
				if (file instanceof TFile && file.extension === "md") {
					await this.handleModifiedNote(file);
				}
			})
		);
	}

	private debug(message: string): void {
		if (this.settings.showDebugToast) {
			new Notice(`[Debug] ${message}`);
		}
	}

	private isWatched(path: string): boolean {
		const parent = path.split("/").slice(0, -1).join("/");
		if (parent === "") {
			return this.settings.watchRoot;
		}

		return this.settings.watchedFolders
			.split(",")
			.some((folder) => folder.trim() !== "" && normalizePath(folder.trim()) === parent);
	}

	private planMove(file: TFile, content: string, showDebug = true): PlannedMove | null {
		const debug = (message: string) => {
			if (showDebug) {
				this.debug(message);
			}
		};
		const yaml = extractFrontmatter(content);
		if (yaml === null) {
			debug(`No YAML frontmatter found in ${file.name}`);
			return null;
		}

		const rule = findMatchingRule(yaml, this.settings.rules);
		if (!rule) {
			debug(`No matching rule for ${file.name} (${this.settings.rules.length} checked)`);
			return null;
		}

		debug(`Match: ${rule.property}=${rule.value}`);
		const toFolder = normalizePath(rule.folder.trim());
		const toPath = toFolder === "/" ? file.name : `${toFolder}/${file.name}`;
		return toPath === file.path ? null : { file, fromPath: file.path, toFolder, toPath };
	}

	private async handleModifiedNote(file: TFile): Promise<void> {
		if (!this.isWatched(file.path)) {
			this.debug(`Skipping ${file.name} - not in a watched location`);
			return;
		}

		const move = this.planMove(file, await this.app.vault.read(file));
		if (!move) {
			return;
		}

		const problem = await this.moveNote(move);
		const problemKey = `${move.fromPath} -> ${move.toPath}`;
		if (!problem) {
			this.reportedProblems.delete(problemKey);
			if (this.settings.showMoveToast) {
				new Notice(`Moved: ${file.name} -> ${move.toFolder}`);
			}
		} else if (!this.reportedProblems.has(problemKey)) {
			// Notes save every few seconds while typing, so report each problem only once.
			this.reportedProblems.add(problemKey);
			new Notice(`Couldn't move ${file.name}: ${problem}`, 10000);
		}
	}

	/** Moves a note. Returns null on success, or the reason it stayed where it was. */
	async moveNote(move: PlannedMove): Promise<string | null> {
		if (move.file.path !== move.fromPath) {
			return "it was moved or renamed in the meantime.";
		}
		if (this.app.vault.getAbstractFileByPath(move.toPath)) {
			return `${move.toFolder} already has a note with that name.`;
		}

		try {
			if (move.toFolder !== "/" && !this.app.vault.getAbstractFileByPath(move.toFolder)) {
				await this.app.vault.adapter.mkdir(move.toFolder);
			}
			await this.app.fileManager.renameFile(move.file, move.toPath);
			return null;
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	}

	private async previewExistingNotes(): Promise<void> {
		const moves: PlannedMove[] = [];
		const blocked: PlannedMove[] = [];
		const claimed = new Set<string>();

		for (const file of this.app.vault.getMarkdownFiles()) {
			if (!this.isWatched(file.path)) {
				continue;
			}

			const move = this.planMove(file, await this.app.vault.cachedRead(file), false);
			if (!move) {
				continue;
			}
			if (claimed.has(move.toPath) || this.app.vault.getAbstractFileByPath(move.toPath)) {
				blocked.push(move);
			} else {
				claimed.add(move.toPath);
				moves.push(move);
			}
		}

		if (moves.length === 0 && blocked.length === 0) {
			new Notice("No notes to move. Everything in your watched folders is already in place.");
			return;
		}
		new SortPreviewModal(this.app, this, moves, blocked).open();
	}

	async moveAll(moves: PlannedMove[]): Promise<void> {
		let moved = 0;
		for (const move of moves) {
			const problem = await this.moveNote(move);
			if (problem) {
				new Notice(`Couldn't move ${move.file.name}: ${problem}`, 10000);
			} else {
				moved++;
			}
		}
		new Notice(`Moved ${countNotes(moved)}.`);
	}

	async loadSettings(): Promise<void> {
		const data: unknown = await this.loadData();
		this.settings = Object.assign({}, DEFAULT_SETTINGS, parseSettings(data));
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}
}

function countNotes(count: number): string {
	return count === 1 ? "1 note" : `${count} notes`;
}

class SortPreviewModal extends Modal {
	constructor(
		app: App,
		private plugin: AutoMoveOnPropertyPlugin,
		private moves: PlannedMove[],
		private blocked: PlannedMove[]
	) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText("Sort existing notes");

		if (this.moves.length > 0) {
			this.contentEl.createEl("p", { text: `${countNotes(this.moves.length)} will move:` });
			this.renderList(this.moves);
		}
		if (this.blocked.length > 0) {
			this.contentEl.createEl("p", {
				text: `${countNotes(this.blocked.length)} will stay put, because another note with the same name is in the way:`,
			});
			this.renderList(this.blocked);
		}

		const buttons = new Setting(this.contentEl);
		buttons.addButton((button) =>
			button
				.setButtonText(this.moves.length > 0 ? "Cancel" : "Close")
				.onClick(() => this.close())
		);
		if (this.moves.length > 0) {
			buttons.addButton((button) =>
				button
					.setButtonText(`Move ${countNotes(this.moves.length)}`)
					.setCta()
					.onClick(() => {
						this.close();
						void this.plugin.moveAll(this.moves);
					})
			);
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private renderList(moves: PlannedMove[]): void {
		const list = this.contentEl.createEl("ul");
		list.setCssStyles({ maxHeight: "35vh", overflowY: "auto", overflowWrap: "anywhere" });
		for (const move of moves) {
			list.createEl("li", { text: `${move.fromPath} \u2192 ${move.toFolder}` });
		}
	}
}

class AutoMoveSettingTab extends PluginSettingTab {
	plugin: AutoMoveOnPropertyPlugin;

	constructor(app: App, plugin: AutoMoveOnPropertyPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName("Always watch vault root")
			.setDesc("If enabled, notes in the vault root will always be watched.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.watchRoot)
					.onChange(async (value: boolean) => {
						this.plugin.settings.watchRoot = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Watched folders")
			.setDesc("Comma-separated list of folders to watch (e.g. folder1,folder/folder2). Does not affect vault root.")
			.addText((text) =>
				text
					.setPlaceholder("folder1,folder/folder2")
					.setValue(this.plugin.settings.watchedFolders || "")
					.onChange(async (value) => {
						this.plugin.settings.watchedFolders = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Show move notifications")
			.setDesc("Display a toast notification when a file is moved")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.showMoveToast)
					.onChange(async (value: boolean) => {
						this.plugin.settings.showMoveToast = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Show debug notifications")
			.setDesc("Display detailed debug toast notifications (for troubleshooting)")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.showDebugToast)
					.onChange(async (value: boolean) => {
						this.plugin.settings.showDebugToast = value;
						await this.plugin.saveSettings();
					})
			);

		const topBar = containerEl.createDiv();
		topBar.setCssStyles({
			display: "flex",
			gap: "10px",
			alignItems: "center",
			marginBottom: "12px",
		});

		const addBtn = topBar.createEl("button", { text: "+ Add Rule" });
		const filterInput = topBar.createEl("input");
		filterInput.type = "text";
		filterInput.placeholder = "filter rules...";
		filterInput.setCssStyles({
			flex: "1",
			padding: "4px 8px",
			borderRadius: "4px",
			border: "1px solid var(--background-modifier-border)",
			background: "var(--background-primary)",
			color: "var(--text-normal)",
		});

		new Setting(containerEl).setName("Move Rules").setHeading();
		const rulesContainer = containerEl.createDiv();

		const renderRules = (filter: string) => {
			rulesContainer.empty();
			const term = filter.toLowerCase();

			this.plugin.settings.rules.forEach((rule: MoveRule, idx: number) => {
				if (
					term &&
					!rule.property.toLowerCase().includes(term) &&
					!rule.value.toLowerCase().includes(term) &&
					!rule.folder.toLowerCase().includes(term)
				) {
					return;
				}

				const ruleSetting = new Setting(rulesContainer)
					.setName("Rule")
					.addText((text) =>
						text
							.setPlaceholder("Property")
							.setValue(rule.property)
							.onChange(async (value) => {
								rule.property = value;
								await this.plugin.saveSettings();
							})
					)
					.addText((text) =>
						text
							.setPlaceholder("Value")
							.setValue(rule.value)
							.onChange(async (value) => {
								rule.value = value;
								await this.plugin.saveSettings();
							})
					)
					.addText((text) =>
						text
							.setPlaceholder("Folder")
							.setValue(rule.folder)
							.onChange(async (value) => {
								rule.folder = value;
								await this.plugin.saveSettings();
							})
					)
					.addButton((btn) => {
						btn.buttonEl.addClass("mod-destructive");
						btn.setButtonText("Delete")
							.onClick(async () => {
								this.plugin.settings.rules.splice(idx, 1);
								await this.plugin.saveSettings();
								renderRules(filterInput.value);
							});
					});
				// Let the three fields wrap on narrow phone screens.
				ruleSetting.controlEl.setCssStyles({ flexWrap: "wrap" });
			});
		};

		addBtn.onclick = async () => {
			this.plugin.settings.rules.unshift({ property: "", value: "", folder: "" });
			await this.plugin.saveSettings();
			filterInput.value = "";
			renderRules("");
		};

		filterInput.addEventListener("input", () => renderRules(filterInput.value));
		renderRules("");
	}
}

export = AutoMoveOnPropertyPlugin;
