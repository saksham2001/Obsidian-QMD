import {
  App,
  ButtonComponent,
  Modal,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  Setting,
  setIcon,
} from "obsidian";
import { execFile } from "child_process";
import * as fs from "fs/promises";
import * as path from "path";

type SearchMode = "search" | "query" | "vsearch";
type RunState = "idle" | "loading" | "error";

interface QmdSearchSettings {
  qmdPath: string;
  defaultMode: SearchMode;
  maxResults: number;
  candidateLimit: number;
  autoUpdateBeforeSearch: boolean;
  minUpdateIntervalMinutes: number;
  timeoutMs: number;
  showRawDetails: boolean;
}

interface QmdResult {
  docid?: string;
  score?: number;
  file?: string;
  title?: string;
  context?: string;
  snippet?: string;
  [key: string]: unknown;
}

interface QmdRunResult {
  stdout: string;
  stderr: string;
}

const COMMON_QMD_PATHS = [
  "/opt/homebrew/bin/qmd",
  "/usr/local/bin/qmd",
  "/usr/bin/qmd",
  "/bin/qmd",
];

const COMMON_NPM_PATHS = [
  "/opt/homebrew/bin/npm",
  "/usr/local/bin/npm",
  "/usr/bin/npm",
  "/bin/npm",
];

const DEFAULT_SETTINGS: QmdSearchSettings = {
  qmdPath: "qmd",
  defaultMode: "search",
  maxResults: 10,
  candidateLimit: 40,
  autoUpdateBeforeSearch: true,
  minUpdateIntervalMinutes: 5,
  timeoutMs: 30000,
  showRawDetails: false,
};

const MODE_LABELS: Record<SearchMode, string> = {
  search: "Keyword",
  query: "Hybrid",
  vsearch: "Semantic",
};

export default class QmdSearchPlugin extends Plugin {
  settings: QmdSearchSettings;
  private statusEl: HTMLElement | null = null;
  private lastUpdateAt = 0;

  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass("qmd-statusbar");
    this.statusEl.hide();

    this.addCommand({
      id: "open-qmd-search",
      name: "Open search",
      callback: () => new QmdSearchModal(this.app, this).open(),
    });

    this.addCommand({
      id: "search-selected-text",
      name: "Search selected text",
      editorCallback: (editor) => {
        const selected = editor.getSelection().trim();
        new QmdSearchModal(this.app, this, selected).open();
      },
    });

    this.addCommand({
      id: "update-qmd-index",
      name: "Update qmd index",
      callback: async () => {
        await this.runWithNotice("Updating qmd index", () => this.updateIndex(true));
      },
    });

    this.addCommand({
      id: "embed-qmd-index",
      name: "Embed qmd index",
      callback: async () => {
        await this.runWithNotice("Embedding qmd index", () => this.embedIndex());
      },
    });

    this.addSettingTab(new QmdSearchSettingTab(this.app, this));
  }

  onunload() {
    this.statusEl = null;
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  setStatus(text: string | null) {
    if (!this.statusEl) return;
    if (text) {
      this.statusEl.setText(text);
      this.statusEl.show();
    } else {
      this.statusEl.setText("");
      this.statusEl.hide();
    }
  }

  async ensureReady() {
    if (!Platform.isDesktopApp) {
      throw new Error("QMD Search UI is desktop-only because it runs a local CLI.");
    }

    const vaultPath = this.getVaultPath();
    const configDir = this.getQmdConfigDir();
    const cacheRoot = this.getQmdCacheRoot();

    await fs.mkdir(configDir, { recursive: true });
    await fs.mkdir(cacheRoot, { recursive: true });
    await fs.writeFile(path.join(configDir, "index.yml"), this.buildQmdConfig(vaultPath), "utf8");
  }

  async updateIndex(force = false) {
    await this.ensureReady();
    const now = Date.now();
    const minIntervalMs = Math.max(0, this.settings.minUpdateIntervalMinutes) * 60_000;

    if (!force && this.lastUpdateAt && now - this.lastUpdateAt < minIntervalMs) {
      return;
    }

    this.setStatus("qmd: updating");
    try {
      await this.runQmd(["update"]);
      this.lastUpdateAt = Date.now();
    } finally {
      this.setStatus(null);
    }
  }

  async embedIndex() {
    await this.ensureReady();
    this.setStatus("qmd: embedding");
    try {
      return await this.runQmd(["embed"]);
    } finally {
      this.setStatus(null);
    }
  }

  async search(query: string, mode: SearchMode, maxResults: number, candidateLimit: number): Promise<QmdResult[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];

    await this.ensureReady();
    if (this.settings.autoUpdateBeforeSearch) {
      await this.updateIndex(false);
    }

    const args = [mode, trimmed, "--json", "-n", String(maxResults)];
    if (mode === "query") {
      args.push("-C", String(candidateLimit));
    }

    this.setStatus(`qmd: ${MODE_LABELS[mode].toLowerCase()}`);
    try {
      const { stdout } = await this.runQmd(args);
      const parsed = JSON.parse(stdout || "[]");
      if (!Array.isArray(parsed)) {
        throw new Error("qmd returned JSON, but not a result array.");
      }
      return parsed as QmdResult[];
    } finally {
      this.setStatus(null);
    }
  }

  async runQmd(args: string[]): Promise<QmdRunResult> {
    const qmdExecutable = await this.resolveQmdExecutable();
    const env = {
      ...process.env,
      PATH: this.buildCliPath(),
      QMD_CONFIG_DIR: this.getQmdConfigDir(),
      XDG_CACHE_HOME: this.getQmdCacheRoot(),
    };

    try {
      return await this.runExecutable(qmdExecutable, args, this.getVaultPath(), env, this.settings.timeoutMs);
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(this.formatQmdError(error as Error & { code?: string | number | null }, ""));
      }
      throw error;
    }
  }

  async installQmd(): Promise<QmdRunResult> {
    const npmExecutable = await this.resolveExecutable("npm", COMMON_NPM_PATHS);
    const env = {
      ...process.env,
      PATH: this.buildCliPath(),
    };

    this.setStatus("qmd: installing");
    try {
      return await this.runExecutable(npmExecutable, ["install", "-g", "@tobilu/qmd"], this.getVaultPath(), env, 120000);
    } finally {
      this.setStatus(null);
    }
  }

  async checkQmd(): Promise<QmdRunResult> {
    await this.ensureReady();
    return await this.runQmd(["status"]);
  }

  async resolveQmdExecutable(): Promise<string> {
    const configured = this.settings.qmdPath.trim() || "qmd";

    if (configured.includes("/") || configured.includes("\\")) {
      if (await this.isExecutableFile(configured)) return configured;
      throw new Error(`qmd executable was not found at ${configured}. Set an absolute qmd path in plugin settings.`);
    }

    for (const candidate of [configured, ...COMMON_QMD_PATHS]) {
      if (candidate === configured) continue;
      if (await this.isExecutableFile(candidate)) return candidate;
    }

    return configured;
  }

  isMissingQmdError(message: string): boolean {
    return message.includes("Could not find the qmd executable") || message.includes("qmd executable was not found");
  }

  toVaultPath(qmdFile: string | undefined): string | null {
    if (!qmdFile) return null;
    if (qmdFile.startsWith("qmd://vault/")) {
      return decodeURIComponent(qmdFile.replace("qmd://vault/", ""));
    }
    if (path.isAbsolute(qmdFile)) {
      const rel = path.relative(this.getVaultPath(), qmdFile);
      if (!rel.startsWith("..")) return rel.split(path.sep).join("/");
    }
    return qmdFile.endsWith(".md") ? qmdFile : null;
  }

  getVaultPath(): string {
    const adapter = this.app.vault.adapter as unknown as { getBasePath?: () => string };
    const basePath = adapter.getBasePath?.();
    if (!basePath) {
      throw new Error("Unable to resolve the local vault path. QMD Search UI requires Obsidian desktop.");
    }
    return basePath;
  }

  private getPluginDataDir(): string {
    return path.join(this.getVaultPath(), ".obsidian", "plugins", this.manifest.id);
  }

  private getQmdConfigDir(): string {
    return path.join(this.getPluginDataDir(), "qmd-config");
  }

  private getQmdCacheRoot(): string {
    return path.join(this.getPluginDataDir(), "qmd-cache");
  }

  private buildCliPath(): string {
    const parts = [
      process.env.PATH || "",
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ].filter(Boolean);
    return Array.from(new Set(parts.flatMap((part) => part.split(path.delimiter).filter(Boolean)))).join(path.delimiter);
  }

  private async resolveExecutable(executableName: string, commonPaths: string[]): Promise<string> {
    for (const candidate of commonPaths) {
      if (await this.isExecutableFile(candidate)) return candidate;
    }
    return executableName;
  }

  private async isExecutableFile(filePath: string): Promise<boolean> {
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  private async runExecutable(executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeout: number): Promise<QmdRunResult> {
    return new Promise((resolve, reject) => {
      execFile(
        executable,
        args,
        {
          cwd,
          env,
          shell: false,
          timeout,
          maxBuffer: 1024 * 1024 * 12,
        },
        (error, stdout, stderr) => {
          if (error) {
            const detail = stderr?.trim() || error.message;
            const wrapped = new Error(detail) as Error & { code?: string | number | null };
            wrapped.code = error.code;
            reject(wrapped);
            return;
          }
          resolve({ stdout, stderr });
        }
      );
    });
  }

  private formatQmdError(error: Error & { code?: string | number | null }, stderr: string): string {
    const detail = stderr?.trim() || error.message;
    if (error.code === "ENOENT") {
      return [
        "Could not find the qmd executable.",
        "Obsidian desktop often does not inherit your terminal PATH.",
        "Use the setup actions below, or set the plugin setting 'qmd path' to the absolute path from `command -v qmd`.",
        `Original error: ${detail}`,
      ].join("\n");
    }
    return detail;
  }

  private buildQmdConfig(vaultPath: string): string {
    const normalizedVaultPath = vaultPath.replace(/\\/g, "\\\\");
    return [
      "global_context: Markdown notes in this Obsidian vault.",
      "collections:",
      "  vault:",
      `    path: ${JSON.stringify(normalizedVaultPath)}`,
      '    pattern: "**/*.md"',
      "    ignore:",
      '      - ".obsidian/**"',
      '      - ".trash/**"',
      '      - "node_modules/**"',
      '      - ".qmd/**"',
      '      - ".git/**"',
      "    context:",
      "      /: Markdown notes in the active vault.",
      "",
    ].join("\n");
  }

  private async runWithNotice(label: string, action: () => Promise<unknown>) {
    new Notice(`${label}...`);
    try {
      await action();
      new Notice(`${label} complete`);
    } catch (error) {
      new Notice(`${label} failed`);
      console.error(error);
    }
  }
}

class QmdSearchModal extends Modal {
  private plugin: QmdSearchPlugin;
  private query: string;
  private mode: SearchMode;
  private maxResults: number;
  private candidateLimit: number;
  private showRawDetails: boolean;
  private runState: RunState = "idle";
  private errorMessage = "";
  private results: QmdResult[] = [];
  private searchToken = 0;

  private inputEl: HTMLInputElement;
  private resultEl: HTMLElement;
  private statusEl: HTMLElement;
  private modeEls: Record<SearchMode, HTMLButtonElement>;

  constructor(app: App, plugin: QmdSearchPlugin, initialQuery = "") {
    super(app);
    this.plugin = plugin;
    this.query = initialQuery;
    this.mode = plugin.settings.defaultMode;
    this.maxResults = plugin.settings.maxResults;
    this.candidateLimit = plugin.settings.candidateLimit;
    this.showRawDetails = plugin.settings.showRawDetails;
  }

  onOpen() {
    this.modalEl.addClass("qmd-search-modal");
    this.contentEl.empty();

    const shell = this.contentEl.createDiv({ cls: "qmd-shell" });
    const header = shell.createDiv({ cls: "qmd-header" });
    header.createDiv({ cls: "qmd-title", text: "QMD Search UI" });
    header.createDiv({ cls: "qmd-subtitle", text: "Search this vault with qmd" });

    const searchRow = shell.createDiv({ cls: "qmd-search-row" });
    this.inputEl = searchRow.createEl("input", {
      cls: "qmd-input",
      attr: {
        type: "text",
        placeholder: "Search notes, or type qmd search/query/vsearch ...",
        value: this.query,
      },
    });

    const runButton = searchRow.createEl("button", {
      cls: "qmd-icon-button qmd-run-button",
      attr: { "aria-label": "Search", title: "Search" },
    });
    setIcon(runButton, "search");

    const toolbar = shell.createDiv({ cls: "qmd-toolbar" });
    const modeGroup = toolbar.createDiv({ cls: "qmd-segmented" });
    this.modeEls = {
      search: this.createModeButton(modeGroup, "search", "search"),
      query: this.createModeButton(modeGroup, "query", "combine"),
      vsearch: this.createModeButton(modeGroup, "vsearch", "sparkles"),
    };

    const countSelect = toolbar.createEl("select", {
      cls: "qmd-select",
      attr: { "aria-label": "Result count", title: "Result count" },
    });
    [5, 10, 20, 50].forEach((count) => {
      const option = countSelect.createEl("option", { text: `${count} results`, value: String(count) });
      option.selected = count === this.maxResults;
    });

    const candidateSelect = toolbar.createEl("select", {
      cls: "qmd-select",
      attr: { "aria-label": "Hybrid candidate limit", title: "Hybrid candidate limit" },
    });
    [20, 40, 80, 120].forEach((count) => {
      const option = candidateSelect.createEl("option", { text: `C ${count}`, value: String(count) });
      option.selected = count === this.candidateLimit;
    });

    const updateButton = this.createToolbarButton(toolbar, "refresh-cw", "Update qmd index");
    const embedButton = this.createToolbarButton(toolbar, "database-zap", "Embed qmd index");
    const rawButton = this.createToolbarButton(toolbar, "braces", "Toggle raw qmd details");

    this.statusEl = shell.createDiv({ cls: "qmd-status", text: "Ready" });
    this.resultEl = shell.createDiv({ cls: "qmd-results" });

    this.inputEl.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void this.runSearch();
      }
    });
    this.inputEl.addEventListener("input", () => {
      this.query = this.inputEl.value;
    });
    runButton.addEventListener("click", () => void this.runSearch());
    countSelect.addEventListener("change", () => {
      this.maxResults = Number(countSelect.value);
      void this.runSearch();
    });
    candidateSelect.addEventListener("change", () => {
      this.candidateLimit = Number(candidateSelect.value);
      if (this.mode === "query") void this.runSearch();
    });
    updateButton.addEventListener("click", async () => {
      await this.runUtility("Updating index", () => this.plugin.updateIndex(true));
      await this.runSearch();
    });
    embedButton.addEventListener("click", async () => {
      await this.runUtility("Embedding index", () => this.plugin.embedIndex());
    });
    rawButton.addEventListener("click", () => {
      this.showRawDetails = !this.showRawDetails;
      rawButton.toggleClass("is-active", this.showRawDetails);
      this.renderResults();
    });

    this.updateModeButtons();
    this.renderResults();
    this.inputEl.focus();
    this.inputEl.select();

    if (this.query.trim()) {
      void this.runSearch();
    }
  }

  onClose() {
    this.contentEl.empty();
  }

  private createModeButton(parent: HTMLElement, mode: SearchMode, icon: string): HTMLButtonElement {
    const button = parent.createEl("button", {
      cls: "qmd-mode-button",
      attr: { "aria-label": MODE_LABELS[mode], title: MODE_LABELS[mode] },
    });
    setIcon(button, icon);
    button.addEventListener("click", () => {
      this.mode = mode;
      this.updateModeButtons();
      if (this.query.trim()) void this.runSearch();
    });
    return button;
  }

  private createToolbarButton(parent: HTMLElement, icon: string, title: string): HTMLButtonElement {
    const button = parent.createEl("button", {
      cls: "qmd-icon-button",
      attr: { "aria-label": title, title },
    });
    setIcon(button, icon);
    return button;
  }

  private updateModeButtons() {
    Object.entries(this.modeEls).forEach(([mode, el]) => {
      el.toggleClass("is-active", mode === this.mode);
    });
  }

  private async runSearch() {
    const parsed = this.parseInput(this.inputEl.value);
    this.query = parsed.query;
    this.mode = parsed.mode;
    this.updateModeButtons();

    if (!this.query.trim()) {
      this.results = [];
      this.runState = "idle";
      this.renderResults();
      return;
    }

    const token = ++this.searchToken;
    this.runState = "loading";
    this.errorMessage = "";
    this.renderResults();

    try {
      const results = await this.plugin.search(this.query, this.mode, this.maxResults, this.candidateLimit);
      if (token !== this.searchToken) return;
      this.results = results;
      this.runState = "idle";
      this.renderResults();
    } catch (error) {
      if (token !== this.searchToken) return;
      this.results = [];
      this.runState = "error";
      this.errorMessage = error instanceof Error ? error.message : String(error);
      this.renderResults();
    }
  }

  private async runUtility(label: string, action: () => Promise<unknown>) {
    this.runState = "loading";
    this.statusEl.setText(label);
    this.statusEl.addClass("is-loading");
    try {
      await action();
      this.statusEl.setText(`${label} complete`);
    } catch (error) {
      this.runState = "error";
      this.errorMessage = error instanceof Error ? error.message : String(error);
      this.renderResults();
    } finally {
      this.statusEl.removeClass("is-loading");
      if (this.runState === "loading") this.runState = "idle";
    }
  }

  private parseInput(value: string): { mode: SearchMode; query: string } {
    const trimmed = value.trim();
    const match = trimmed.match(/^qmd\s+(search|query|vsearch)\s+(.+)$/i);
    if (!match) return { mode: this.mode, query: trimmed };
    return { mode: match[1].toLowerCase() as SearchMode, query: match[2].trim() };
  }

  private renderResults() {
    this.resultEl.empty();
    this.statusEl.removeClass("is-loading");

    if (this.runState === "loading") {
      this.statusEl.setText(`${MODE_LABELS[this.mode]} search running`);
      this.statusEl.addClass("is-loading");
      this.resultEl.createDiv({ cls: "qmd-placeholder", text: "Searching..." });
      return;
    }

    if (this.runState === "error") {
      this.statusEl.setText("Search failed");
      if (this.plugin.isMissingQmdError(this.errorMessage)) {
        this.renderSetupPanel("qmd was not found", this.errorMessage);
        return;
      }
      const error = this.resultEl.createDiv({ cls: "qmd-error" });
      error.createDiv({ cls: "qmd-error-title", text: "qmd could not complete the request" });
      error.createEl("pre", { text: this.errorMessage });
      return;
    }

    if (!this.query.trim()) {
      this.statusEl.setText("Ready");
      this.renderSetupPanel("Search this vault", "Type a query and press Enter. If qmd is not installed yet, use the setup actions below.");
      return;
    }

    this.statusEl.setText(`${this.results.length} result${this.results.length === 1 ? "" : "s"}`);

    if (!this.results.length) {
      this.resultEl.createDiv({ cls: "qmd-placeholder", text: "No results found." });
      return;
    }

    this.results.forEach((result, index) => this.renderResult(result, index));
  }

  private renderSetupPanel(title: string, message: string) {
    const panel = this.resultEl.createDiv({ cls: "qmd-setup-panel" });
    panel.createDiv({ cls: "qmd-setup-title", text: title });
    panel.createDiv({ cls: "qmd-setup-message", text: message });

    const actions = panel.createDiv({ cls: "qmd-setup-actions" });

    const checkButton = actions.createEl("button", { cls: "qmd-icon-button", text: "Check qmd" });
    checkButton.addEventListener("click", async () => {
      await this.runUtility("Checking qmd", async () => {
        await this.plugin.checkQmd();
      });
      if (this.runState !== "error") {
        this.statusEl.setText("qmd is available");
        this.renderResults();
      }
    });

    const pathButton = actions.createEl("button", { cls: "qmd-icon-button", text: "Set qmd path" });
    pathButton.addEventListener("click", async () => {
      const current = this.plugin.settings.qmdPath || "qmd";
      const value = window.prompt("Enter the absolute path to qmd. You can find it with `command -v qmd` in your terminal.", current);
      if (!value) return;
      this.plugin.settings.qmdPath = value.trim() || "qmd";
      await this.plugin.saveSettings();
      this.statusEl.setText("qmd path saved");
    });

    const installButton = actions.createEl("button", { cls: "qmd-icon-button qmd-setup-install", text: "Install qmd with npm" });
    installButton.addEventListener("click", async () => {
      const confirmed = window.confirm("This will run `npm install -g @tobilu/qmd` on your computer. Continue?");
      if (!confirmed) return;
      await this.runUtility("Installing qmd", async () => {
        await this.plugin.installQmd();
      });
    });

    const docsButton = actions.createEl("button", { cls: "qmd-icon-button", text: "Open qmd docs" });
    docsButton.addEventListener("click", () => {
      window.open("https://github.com/tobi/qmd", "_blank");
    });
  }

  private renderResult(result: QmdResult, index: number) {
    const card = this.resultEl.createDiv({ cls: "qmd-result-card" });
    const vaultPath = this.plugin.toVaultPath(result.file);

    const top = card.createDiv({ cls: "qmd-result-topline" });
    top.createSpan({ cls: "qmd-result-rank", text: String(index + 1) });
    top.createSpan({ cls: "qmd-result-score", text: this.formatScore(result.score) });
    if (result.docid) top.createSpan({ cls: "qmd-result-docid", text: result.docid });

    const title = card.createEl("button", {
      cls: "qmd-result-title",
      text: result.title || vaultPath || result.file || "Untitled result",
    });
    title.addEventListener("click", (event) => {
      event.preventDefault();
      if (!vaultPath) return;
      const openInNewLeaf = event.metaKey || event.ctrlKey;
      void this.app.workspace.openLinkText(vaultPath, "", openInNewLeaf);
      this.close();
    });

    if (vaultPath || result.file) {
      card.createDiv({ cls: "qmd-result-path", text: vaultPath || result.file || "" });
    }

    if (result.snippet) {
      card.createEl("pre", { cls: "qmd-snippet", text: this.cleanSnippet(result.snippet) });
    }

    if (this.showRawDetails) {
      card.createEl("pre", { cls: "qmd-raw", text: JSON.stringify(result, null, 2) });
    }
  }

  private formatScore(score: unknown): string {
    if (typeof score !== "number") return "score n/a";
    return `score ${score.toFixed(3)}`;
  }

  private cleanSnippet(snippet: string): string {
    return snippet
      .replace(/^@@.*$/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
}

class QmdSearchSettingTab extends PluginSettingTab {
  plugin: QmdSearchPlugin;

  constructor(app: App, plugin: QmdSearchPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "QMD Search UI" });

    new Setting(containerEl)
      .setName("qmd path")
      .setDesc("Executable name or absolute path for qmd. On macOS, /opt/homebrew/bin/qmd is detected automatically when available.")
      .addText((text) =>
        text.setValue(this.plugin.settings.qmdPath).onChange(async (value) => {
          this.plugin.settings.qmdPath = value.trim() || "qmd";
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Default search mode")
      .setDesc("Mode used when the modal opens.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("search", "Keyword")
          .addOption("query", "Hybrid")
          .addOption("vsearch", "Semantic")
          .setValue(this.plugin.settings.defaultMode)
          .onChange(async (value) => {
            this.plugin.settings.defaultMode = value as SearchMode;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Maximum results")
      .setDesc("Default number of results shown in the modal.")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.maxResults))
          .onChange(async (value) => {
            this.plugin.settings.maxResults = this.parsePositiveInt(value, 10);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Candidate limit")
      .setDesc("Hybrid query candidate limit passed to qmd query.")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.candidateLimit))
          .onChange(async (value) => {
            this.plugin.settings.candidateLimit = this.parsePositiveInt(value, 40);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Auto-update before search")
      .setDesc("Run qmd update before searches when the update interval has elapsed.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoUpdateBeforeSearch).onChange(async (value) => {
          this.plugin.settings.autoUpdateBeforeSearch = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Minimum update interval")
      .setDesc("Minutes between automatic qmd update runs.")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.minUpdateIntervalMinutes))
          .onChange(async (value) => {
            this.plugin.settings.minUpdateIntervalMinutes = this.parsePositiveInt(value, 5);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("qmd timeout")
      .setDesc("Milliseconds before a qmd process is stopped.")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.timeoutMs))
          .onChange(async (value) => {
            this.plugin.settings.timeoutMs = this.parsePositiveInt(value, 30000);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Show raw details")
      .setDesc("Show raw qmd JSON fields by default.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.showRawDetails).onChange(async (value) => {
          this.plugin.settings.showRawDetails = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Check qmd")
      .setDesc("Runs qmd status with this vault's plugin-local config.")
      .addButton((button: ButtonComponent) =>
        button.setButtonText("Run status").onClick(async () => {
          try {
            await this.plugin.ensureReady();
            await this.plugin.runQmd(["status"]);
            new Notice("qmd is available");
          } catch (error) {
            new Notice("qmd status failed");
            console.error(error);
          }
        })
      );
  }

  private parsePositiveInt(value: string, fallback: number): number {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  }
}
