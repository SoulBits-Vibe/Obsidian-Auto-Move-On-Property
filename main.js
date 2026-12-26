"use strict";
const obsidian_1 = require("obsidian");
const DEFAULT_SETTINGS = {
    rules: [],
    showMoveToast: true,
    showDebugToast: false,
    watchedFolders: "",
    watchRoot: true,
};
function isMoveRule(value) {
    return typeof value === "object" &&
        value !== null &&
        "property" in value &&
        typeof value.property === "string" &&
        "value" in value &&
        typeof value.value === "string" &&
        "folder" in value &&
        typeof value.folder === "string";
}
function parseSettings(data) {
    if (typeof data !== "object" || data === null) {
        return {};
    }
    const settings = {};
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
function extractFrontmatter(content) {
    const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    return match ? match[1] : null;
}
function parseFrontmatter(yaml) {
    try {
        return (0, obsidian_1.parseYaml)(yaml);
    }
    catch (_a) {
        // Half-typed frontmatter is often invalid YAML. The values as written are still checked.
        return null;
    }
}
// Values exactly as written, so "1.0" or "007" can match before YAML turns them into numbers.
function getWrittenValues(yaml, property) {
    const lines = yaml.split(/\r?\n/);
    const start = lines.findIndex((line) => line.startsWith(`${property}:`));
    if (start === -1) {
        return [];
    }
    const inline = lines[start].slice(property.length + 1).trim();
    if (inline) {
        return [inline];
    }
    const items = [];
    for (const line of lines.slice(start + 1)) {
        const item = line.match(/^\s*-\s+(.*)$/);
        if (!item) {
            break;
        }
        items.push(item[1].trim());
    }
    return items;
}
function getParsedValues(parsed, property) {
    if (typeof parsed !== "object" || parsed === null) {
        return [];
    }
    const entry = Object.entries(parsed).find(([key]) => key === property);
    const value = entry ? entry[1] : null;
    const items = Array.isArray(value) ? value : [value];
    return items
        .filter((item) => typeof item === "string" || typeof item === "number" || typeof item === "boolean")
        .map((item) => String(item).trim());
}
function findMatchingRule(yaml, rules) {
    const parsed = parseFrontmatter(yaml);
    for (const rule of rules) {
        const property = rule.property.trim();
        const value = rule.value.trim();
        if (!property || !value || !rule.folder.trim()) {
            continue;
        }
        if (getParsedValues(parsed, property).includes(value) ||
            getWrittenValues(yaml, property).includes(value)) {
            return rule;
        }
    }
    return null;
}
class AutoMoveOnPropertyPlugin extends obsidian_1.Plugin {
    constructor() {
        super(...arguments);
        this.settings = DEFAULT_SETTINGS;
        this.reportedProblems = new Set();
    }
    async onload() {
        await this.loadSettings();
        this.addSettingTab(new AutoMoveSettingTab(this.app, this));
        this.addCommand({
            id: "sort-existing-notes",
            name: "Sort existing notes",
            callback: () => {
                void this.previewExistingNotes();
            },
        });
        this.registerEvent(this.app.vault.on("modify", async (file) => {
            if (file instanceof obsidian_1.TFile && file.extension === "md") {
                await this.handleModifiedNote(file);
            }
        }));
    }
    debug(message) {
        if (this.settings.showDebugToast) {
            new obsidian_1.Notice(`[Debug] ${message}`);
        }
    }
    isWatched(path) {
        const parent = path.split("/").slice(0, -1).join("/");
        return parent === "" ? this.settings.watchRoot : this.getWatchedFolderPaths().includes(parent);
    }
    getWatchedFolderPaths() {
        return this.settings.watchedFolders
            .split(",")
            .filter((folder) => folder.trim() !== "")
            .map((folder) => (0, obsidian_1.normalizePath)(folder.trim()));
    }
    /** Notes directly inside the watched locations. Reads only those folders, never the whole vault. */
    getWatchedNotes() {
        const folders = new Set();
        if (this.settings.watchRoot) {
            folders.add(this.app.vault.getRoot());
        }
        for (const path of this.getWatchedFolderPaths()) {
            folders.add(this.app.vault.getAbstractFileByPath(path));
        }
        const notes = [];
        for (const folder of folders) {
            if (!(folder instanceof obsidian_1.TFolder)) {
                continue;
            }
            for (const child of folder.children) {
                if (child instanceof obsidian_1.TFile && child.extension === "md") {
                    notes.push(child);
                }
            }
        }
        return notes;
    }
    planMove(file, content, showDebug = true) {
        const debug = (message) => {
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
        const toFolder = (0, obsidian_1.normalizePath)(rule.folder.trim());
        const toPath = toFolder === "/" ? file.name : `${toFolder}/${file.name}`;
        return toPath === file.path ? null : { file, fromPath: file.path, toFolder, toPath };
    }
    async handleModifiedNote(file) {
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
                new obsidian_1.Notice(`Moved: ${file.name} -> ${move.toFolder}`);
            }
        }
        else if (!this.reportedProblems.has(problemKey)) {
            // Notes save every few seconds while typing, so report each problem only once.
            this.reportedProblems.add(problemKey);
            new obsidian_1.Notice(`Couldn't move ${file.name}: ${problem}`, 10000);
        }
    }
    /** Moves a note. Returns null on success, or the reason it stayed where it was. */
    async moveNote(move) {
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
        }
        catch (error) {
            return error instanceof Error ? error.message : String(error);
        }
    }
    async previewExistingNotes() {
        const moves = [];
        const blocked = [];
        const claimed = new Set();
        for (const file of this.getWatchedNotes()) {
            const move = this.planMove(file, await this.app.vault.cachedRead(file), false);
            if (!move) {
                continue;
            }
            if (claimed.has(move.toPath) || this.app.vault.getAbstractFileByPath(move.toPath)) {
                blocked.push(move);
            }
            else {
                claimed.add(move.toPath);
                moves.push(move);
            }
        }
        if (moves.length === 0 && blocked.length === 0) {
            new obsidian_1.Notice("No notes to move. Everything in your watched folders is already in place.");
            return;
        }
        new SortPreviewModal(this.app, this, moves, blocked).open();
    }
    async moveAll(moves) {
        let moved = 0;
        for (const move of moves) {
            const problem = await this.moveNote(move);
            if (problem) {
                new obsidian_1.Notice(`Couldn't move ${move.file.name}: ${problem}`, 10000);
            }
            else {
                moved++;
            }
        }
        new obsidian_1.Notice(`Moved ${countNotes(moved)}.`);
    }
    async loadSettings() {
        const data = await this.loadData();
        this.settings = Object.assign({}, DEFAULT_SETTINGS, parseSettings(data));
    }
    async saveSettings() {
        await this.saveData(this.settings);
    }
}
function countNotes(count) {
    return count === 1 ? "1 note" : `${count} notes`;
}
class SortPreviewModal extends obsidian_1.Modal {
    constructor(app, plugin, moves, blocked) {
        super(app);
        this.plugin = plugin;
        this.moves = moves;
        this.blocked = blocked;
    }
    onOpen() {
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
        const buttons = new obsidian_1.Setting(this.contentEl);
        buttons.addButton((button) => button
            .setButtonText(this.moves.length > 0 ? "Cancel" : "Close")
            .onClick(() => this.close()));
        if (this.moves.length > 0) {
            buttons.addButton((button) => button
                .setButtonText(`Move ${countNotes(this.moves.length)}`)
                .setCta()
                .onClick(() => {
                this.close();
                void this.plugin.moveAll(this.moves);
            }));
        }
    }
    onClose() {
        this.contentEl.empty();
    }
    renderList(moves) {
        const list = this.contentEl.createEl("ul", { cls: "auto-move-preview-list" });
        for (const move of moves) {
            list.createEl("li", { text: `${move.fromPath} \u2192 ${move.toFolder}` });
        }
    }
}
function listFolderPaths(folder) {
    const paths = [];
    for (const child of folder.children) {
        if (child instanceof obsidian_1.TFolder) {
            paths.push(child.path, ...listFolderPaths(child));
        }
    }
    return paths;
}
/**
 * Suggests existing folders while typing. New folder names can still be typed by hand.
 * With `multiple`, the field holds a comma-separated list and only its last entry is completed.
 */
function suggestFolders(app, text, multiple, onPick) {
    const splitLastEntry = (value) => {
        const start = multiple ? value.lastIndexOf(",") + 1 : 0;
        return [value.slice(0, start), value.slice(start).trim()];
    };
    if ((0, obsidian_1.requireApiVersion)("1.4.10")) {
        class FolderSuggest extends obsidian_1.AbstractInputSuggest {
            getSuggestions(query) {
                const term = splitLastEntry(query)[1].toLowerCase();
                return listFolderPaths(app.vault.getRoot())
                    .filter((path) => path.toLowerCase().includes(term))
                    .sort((a, b) => a.localeCompare(b));
            }
            renderSuggestion(path, el) {
                el.setText(path);
            }
            selectSuggestion(path) {
                const value = splitLastEntry(text.getValue())[0] + path;
                text.setValue(value);
                onPick(value);
                this.close();
            }
        }
        new FolderSuggest(app, text.inputEl);
    }
}
const WATCH_ROOT = {
    key: "watchRoot",
    name: "Always watch vault root",
    desc: "If enabled, notes in the vault root will always be watched.",
};
const WATCHED_FOLDERS = {
    name: "Watched folders",
    desc: "Comma-separated list of folders to watch (e.g. folder1,folder/folder2). Does not affect vault root.",
    placeholder: "folder1,folder/folder2",
};
const NOTIFICATIONS = [
    {
        key: "showMoveToast",
        name: "Show move notifications",
        desc: "Display a toast notification when a file is moved",
    },
    {
        key: "showDebugToast",
        name: "Show debug notifications",
        desc: "Display detailed debug toast notifications (for troubleshooting)",
    },
];
function ruleMatchesFilter(rule, filter) {
    if (!rule) {
        return false;
    }
    const term = filter.trim().toLowerCase();
    const texts = [rule.property, rule.value, rule.folder];
    // A new, still empty rule always shows, so adding one while filtering doesn't hide it.
    return texts.every((text) => !text) || texts.some((text) => text.toLowerCase().includes(term));
}
class AutoMoveSettingTab extends obsidian_1.PluginSettingTab {
    constructor(app, plugin) {
        super(app, plugin);
        this.plugin = plugin;
    }
    /** Settings screen for Obsidian 1.13 and later, which also makes the settings searchable. */
    getSettingDefinitions() {
        const toggle = ({ key, name, desc }) => ({
            name,
            desc,
            control: { type: "toggle", key },
        });
        return [
            toggle(WATCH_ROOT),
            {
                name: WATCHED_FOLDERS.name,
                desc: WATCHED_FOLDERS.desc,
                render: (setting) => this.addWatchedFoldersField(setting),
            },
            ...NOTIFICATIONS.map(toggle),
            {
                type: "group",
                heading: "Move rules",
                items: [
                    {
                        name: "Add a move rule",
                        desc: "New rules appear at the top of the list.",
                        render: (setting) => {
                            setting.addButton((button) => button
                                .setButtonText("Add rule")
                                .setCta()
                                .onClick(async () => {
                                await this.addRule();
                                this.refreshRules();
                            }));
                        },
                    },
                ],
            },
            {
                type: "list",
                heading: "Your rules",
                emptyState: "No rules yet. Add one to start moving notes.",
                search: {
                    placeholder: "Filter rules...",
                    match: (def, query) => ruleMatchesFilter(this.plugin.settings.rules[Number(def.id)], query),
                },
                onDelete: (index) => {
                    void this.deleteRule(index).then(() => this.refreshRules());
                },
                items: this.plugin.settings.rules.map((rule, index) => ({
                    id: String(index),
                    name: "Rule",
                    aliases: [rule.property, rule.value, rule.folder],
                    render: (setting) => this.addRuleFields(setting, rule),
                })),
            },
        ];
    }
    refreshRules() {
        if ((0, obsidian_1.requireApiVersion)("1.13.0")) {
            this.update();
        }
    }
    /** Settings screen for Obsidian versions before 1.13. Keep it in step with getSettingDefinitions(). */
    display() {
        const { containerEl } = this;
        containerEl.empty();
        this.addToggle(WATCH_ROOT);
        this.addWatchedFoldersField(new obsidian_1.Setting(containerEl)
            .setName(WATCHED_FOLDERS.name)
            .setDesc(WATCHED_FOLDERS.desc));
        NOTIFICATIONS.forEach((toggle) => this.addToggle(toggle));
        const topBar = containerEl.createDiv({ cls: "auto-move-top-bar" });
        const addBtn = topBar.createEl("button", { text: "Add rule" });
        const filterInput = topBar.createEl("input");
        filterInput.type = "text";
        filterInput.placeholder = "Filter rules...";
        new obsidian_1.Setting(containerEl).setName("Move rules").setHeading();
        const rulesContainer = containerEl.createDiv();
        const renderRules = () => {
            rulesContainer.empty();
            this.plugin.settings.rules.forEach((rule, index) => {
                if (!ruleMatchesFilter(rule, filterInput.value)) {
                    return;
                }
                const setting = new obsidian_1.Setting(rulesContainer).setName("Rule");
                this.addRuleFields(setting, rule);
                setting.addButton((btn) => {
                    btn.buttonEl.addClass("mod-destructive");
                    btn.setButtonText("Delete")
                        .onClick(async () => {
                        await this.deleteRule(index);
                        renderRules();
                    });
                });
            });
        };
        addBtn.onclick = async () => {
            await this.addRule();
            filterInput.value = "";
            renderRules();
        };
        filterInput.addEventListener("input", renderRules);
        renderRules();
    }
    addToggle({ key, name, desc }) {
        new obsidian_1.Setting(this.containerEl)
            .setName(name)
            .setDesc(desc)
            .addToggle((toggle) => toggle
            .setValue(this.plugin.settings[key])
            .onChange(async (value) => {
            this.plugin.settings[key] = value;
            await this.plugin.saveSettings();
        }));
    }
    addWatchedFoldersField(setting) {
        const save = (value) => {
            this.plugin.settings.watchedFolders = value;
            void this.plugin.saveSettings();
        };
        setting.addText((text) => {
            text
                .setPlaceholder(WATCHED_FOLDERS.placeholder)
                .setValue(this.plugin.settings.watchedFolders)
                .onChange(save);
            suggestFolders(this.app, text, true, save);
        });
    }
    addRuleFields(setting, rule) {
        const fields = [
            ["property", "Property"],
            ["value", "Value"],
            ["folder", "Folder"],
        ];
        for (const [key, placeholder] of fields) {
            const save = (value) => {
                rule[key] = value;
                void this.plugin.saveSettings();
            };
            setting.addText((text) => {
                text
                    .setPlaceholder(placeholder)
                    .setValue(rule[key])
                    .onChange(save);
                if (key === "folder") {
                    text.inputEl.addClass("auto-move-folder");
                    suggestFolders(this.app, text, false, save);
                }
            });
        }
        setting.settingEl.addClass("auto-move-rule");
    }
    async addRule() {
        this.plugin.settings.rules.unshift({ property: "", value: "", folder: "" });
        await this.plugin.saveSettings();
    }
    async deleteRule(index) {
        this.plugin.settings.rules.splice(index, 1);
        await this.plugin.saveSettings();
    }
}
module.exports = AutoMoveOnPropertyPlugin;
