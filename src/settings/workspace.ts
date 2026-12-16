// Settings workspace state machine and rendering; row model lives in workspace-rows.ts.
import { configuredTargetIds, getTargetConfig, presetReferences, targetDefaultDraft } from "../settings.ts";
import type { ConfigTarget } from "../settings.ts";
import {
  clipConfigText,
  configOverlayOptions,
  configSectionStrip,
  createConfigEditorComponent,
  createTerminalInputParser,
  followListCursor,
  padConfigText,
  settingsViewport,
  visibleTextWidth,
  wrapConfigLines,
  wrapConfigText,
} from "../config-editor.ts";
import type {
  ConfigEditorComponent,
  ConfigEditorHost,
  ConfigEditorOptions,
  ConfigEditorTheme,
} from "./config-editor-types.ts";
import type { ConfigEditorContext } from "./config-editor.ts";
import { PRESET_SECTIONS, buildTargetReviewLines, configEditorField } from "../ui.ts";
import { modelKey } from "../common.ts";
import { plural, singleLineText } from "../format.ts";
import type { PresetDraft } from "../ui.ts";
import type {
  WorkspaceAction,
  WorkspaceActionOptions,
  WorkspaceTab,
  SettingsWorkspaceComponent,
  SwScope,
  SwListKey,
  SwMode,
  SwRow,
  SwConfirm,
  SwWorkspaceUi,
  SwPreset,
} from "./workspace-types.ts";
import {
  swTabs,
  swTabLabels,
  swPresetsTab,
  swConfigTab,
  swKindWords,
  swMinColumns,
  swMinRows,
  swWideColumns,
  swOnboardingHint,
  swBuiltinLockedNotice,
} from "./workspace-types.ts";
import {
  swCycle,
  swListContentWidth,
  swReadOnlyReason,
  swEffectiveSourceLine,
  swLiveBanner,
  swSelectedLine,
  swBuildModelRows,
  swBuildRoleRows,
  swBuildPresetRows,
  swBuildAdvancedRows,
} from "./workspace-rows.ts";
export function createSettingsWorkspaceComponent(
  options: WorkspaceActionOptions,
  currentModel: string | null,
  tui: ConfigEditorHost,
  theme: ConfigEditorTheme,
  done: (action: WorkspaceAction) => void,
): SettingsWorkspaceComponent {
  const prefs = options.snapshot.preferences;
  const parseInput = createTerminalInputParser();
  const readOnlyReason = swReadOnlyReason(options.snapshot);
  const effectiveSource = swEffectiveSourceLine(options);
  const liveBanner = swLiveBanner(options);
  const configCount = configuredTargetIds(prefs, "model").length + configuredTargetIds(prefs, "role").length;
  const noConfigs = configCount === 0;
  const modelRows = swBuildModelRows(options, currentModel);
  const roleRows = swBuildRoleRows(options);
  const presetRows = swBuildPresetRows(options);
  const advancedRows = swBuildAdvancedRows(options, configCount);
  const listContentWidths = {
    models: swListContentWidth(modelRows),
    roles: swListContentWidth(roleRows),
    presets: swListContentWidth(presetRows),
    advanced: swListContentWidth(advancedRows),
  };

  let selectedTarget: ConfigTarget = { kind: "role", id: "default" };
  let tabIndex = Math.max(
    0,
    swTabs.findIndex((tab) => tab.id === (options.initialTab ?? "targets")),
  );
  let scope: SwScope = "roles";
  const cursor: Record<SwListKey, number> = { models: 0, roles: 0, presets: 0, advanced: 0 };
  const listOffsets = { ...cursor };
  let searchOffset = 0;
  let detailScroll = 0;
  let notice: string | undefined;
  let mode: SwMode | undefined;
  let embedded: ConfigEditorComponent | undefined;
  let finished = false;
  let lastTooSmall = false;

  const finish = (action: WorkspaceAction) => {
    if (finished) return;
    finished = true;
    done(action);
  };

  const currentTab = (): WorkspaceTab => swTabs[tabIndex].id;
  const listKey = (): SwListKey => {
    const tab = currentTab();
    if (tab === "targets") return scope;
    return tab === "presets" ? "presets" : "advanced";
  };
  const currentRows = (): SwRow[] => {
    const key = listKey();
    if (key === "models") return modelRows;
    if (key === "roles") return roleRows;
    return key === "presets" ? presetRows : advancedRows;
  };
  const currentRowIndex = (): number => {
    const size = currentRows().length;
    const key = listKey();
    const idx = size ? Math.max(0, Math.min(cursor[key], size - 1)) : 0;
    cursor[key] = idx;
    return idx;
  };
  const currentRow = (): SwRow | undefined => currentRows()[currentRowIndex()];
  const moveCursor = (idx: number) => {
    cursor[listKey()] = idx;
    detailScroll = 0;
  };
  const setScope = (next: SwScope) => {
    scope = next;
    detailScroll = 0;
  };
  const listLabel = (): string => {
    if (currentTab() === "targets") return scope === "models" ? "Models" : "Roles";
    return currentTab() === "presets" ? "Presets" : "Advanced";
  };
  const searchMatches = (query: string): { rowIndex: number; row: SwRow }[] => {
    const q = query.trim().toLowerCase();
    const hits: { rowIndex: number; row: SwRow }[] = [];
    currentRows().forEach((row, rowIndex) => {
      if (!q || row.searchText.includes(q)) hits.push({ rowIndex, row });
    });
    return hits;
  };

  const mountEditor = (preset: SwPreset | undefined): ConfigEditorComponent => {
    const target = selectedTarget;
    const before = getTargetConfig(prefs, target);
    const defaults = targetDefaultDraft() as PresetDraft;
    const editorOptions: ConfigEditorOptions = {
      title: `${swKindWords[target.kind]} · ${singleLineText(target.id, 80)}`,
      effectiveSource,
      readOnlyReason,
      start: before,
      defaults,
      ...(preset ? { initialDraft: preset.config, initialLoadedName: preset.name } : {}),
      sections: PRESET_SECTIONS,
      field: configEditorField,
      presets: [],
      enablePresetKey: false,
      supportsInheritance: true,
      supportsSnapshot: true,
      reviewLines: (next) =>
        buildTargetReviewLines(prefs, target, before, defaults, next, options.inventory.roleModels),
      topTabs: {
        labels: swTabLabels,
        active: swConfigTab,
        selectedBanner: swSelectedLine(prefs, target),
        activeBanner: `Active session: ${effectiveSource}`,
        ...(liveBanner ? { liveBanner } : {}),
      },
      onTabKey: (index) => setTab(index),
    };
    return createConfigEditorComponent(editorOptions, tui, theme, (result) => {
      if (result.action === "cancel") {
        setTab(swPresetsTab);
        tui.requestRender();
        return;
      }
      finish({ kind: "edit-target", target, result, before, defaults });
    });
  };

  const setTab = (next: number, preset?: SwPreset) => {
    tabIndex = next;
    mode = undefined;
    detailScroll = 0;
    embedded = next === swConfigTab ? mountEditor(preset) : undefined;
  };

  const openConfirm = (title: string, lines: string[], run: SwConfirm["run"]) => {
    mode = { kind: "confirm", confirm: { title, lines, scroll: 0, run } };
  };

  const activateRow = (row: SwRow) => {
    const kind = row.kind;
    switch (kind.type) {
      case "target":
        selectedTarget = kind.target;
        cursor.presets = 0;
        listOffsets.presets = 0;
        setTab(swPresetsTab);
        return;
      case "preset-keep-current":
        setTab(swConfigTab);
        return;
      case "target-warning":
      case "preset-invalid":
      case "advanced-explain":
      case "advanced-diagnostics":
        mode = { kind: "detail", title: row.detailTitle, lines: row.detailLines, scroll: 0 };
        return;
      case "preset-builtin":
      case "preset-custom":
        setTab(swConfigTab, { name: kind.name, config: kind.config });
        return;
      case "advanced-session-preset":
        openConfirm(
          `Review session preset · ${singleLineText(kind.name, 64)}`,
          [...row.detailLines, "Press Enter to apply to this session, or Esc to go back."],
          { kind: "session-preset", name: kind.name },
        );
        return;
      case "advanced-session-command":
        finish({ kind: "freehand-command", command: kind.command });
        return;
      case "advanced-reset-rules":
        openConfirm(
          `Confirm reset · /freehand ${kind.rule} reset`,
          [...row.detailLines, "Press Enter to reset this live process override, or Esc to go back."],
          { kind: "reset-rules", rule: kind.rule },
        );
        return;
      case "advanced-edit":
        if (options.snapshot.status !== "native") {
          notice = readOnlyReason ?? "Saved settings are unavailable in this OMP session.";
          return;
        }
        finish({ kind: "advanced" });
        return;
      case "advanced-reload":
        finish({ kind: "reload" });
        return;
      case "advanced-reset-all":
        if (readOnlyReason) {
          notice = readOnlyReason;
          return;
        }
        if (configCount === 0) {
          notice = "There are no model or role configs to reset.";
          return;
        }
        openConfirm(
          "Confirm reset · all model & role configs",
          [
            ...row.detailLines,
            "This cannot be undone from here. Press Enter to reset every model and role config, or Esc to go back.",
          ],
          { kind: "reset-all-targets" },
        );
        return;
    }
  };

  const triggerPresetAction = (row: SwRow | undefined, action: "rename" | "delete") => {
    if (!row) return;
    const kind = row.kind;
    if (kind.type === "preset-builtin") {
      notice = swBuiltinLockedNotice;
      return;
    }
    if (kind.type === "preset-invalid") {
      notice = "Repair the invalid customPresets document in 4 Advanced first.";
      return;
    }
    if (kind.type !== "preset-custom") return;
    if (readOnlyReason) {
      notice = readOnlyReason;
      return;
    }
    const name = kind.name;
    const refs = presetReferences(prefs, name, options.activeSessionPins);
    if (action === "rename") {
      if (refs.some((ref) => ref.includes("active session"))) {
        notice = `Cannot rename ${singleLineText(name, 48)}: an active session pin uses it. Run /freehand preset auto in pinned sessions first.`;
        return;
      }
      finish({ kind: "preset-action", name, action: "rename" });
      return;
    }
    if (refs.length) {
      notice = `Cannot delete ${singleLineText(name, 48)}: still used by ${refs.map((ref) => singleLineText(ref, 80)).join(", ")}.`;
      return;
    }
    finish({ kind: "preset-action", name, action: "delete" });
  };

  const fit = (text: string, width: number) => clipConfigText(text, Math.max(1, width));
  const selectedBanner = (width: number) =>
    theme.bold(theme.fg("accent", fit(swSelectedLine(prefs, selectedTarget), width)));

  const renderOverlay = (
    view: { title: string; lines: string[]; scroll: number },
    footer: string,
    cols: number,
    rows: number,
  ): string[] => {
    const { width: viewportWidth, padding } = settingsViewport(cols);
    const W = viewportWidth - 4;
    const inner = Math.max(1, W - 2);
    const wrapped = view.lines.flatMap((line) => (line ? wrapConfigLines(line, inner) : [""]));
    const bodyHeight = rows - 5;
    const maxScroll = Math.max(0, wrapped.length - bodyHeight);
    if (view.scroll > maxScroll) view.scroll = maxScroll;
    const slice = wrapped.slice(view.scroll, view.scroll + bodyHeight);
    const pos = maxScroll > 0 ? ` (${view.scroll + 1}-${view.scroll + slice.length}/${wrapped.length})` : "";
    const out: string[] = [
      selectedBanner(W),
      theme.bold(theme.fg("accent", fit(`${view.title}${pos}`, W))),
      theme.fg("muted", "─".repeat(W)),
    ];
    for (let i = 0; i < bodyHeight; i++) {
      out.push(` ${padConfigText(fit(slice[i] ?? "", inner), inner)} `);
    }
    out.push(theme.fg("muted", "─".repeat(W)));
    out.push(theme.fg("muted", fit(footer, W)));
    return out.map((line) => `${padding}${line}`).slice(0, rows);
  };

  const renderSearch = (search: Extract<SwMode, { kind: "search" }>, cols: number, rows: number): string[] => {
    const { width: viewportWidth, padding } = settingsViewport(cols);
    const W = viewportWidth - 4;
    const matches = searchMatches(search.query);
    const head = [
      selectedBanner(W),
      theme.bold(theme.fg("accent", fit(`Search ${listLabel()}`, W))),
      fit(`Query: ${singleLineText(search.query, 64)}█  (${plural(matches.length, "match")})`, W),
      theme.fg("muted", "─".repeat(W)),
    ];
    const foot = [
      theme.fg("muted", "─".repeat(W)),
      theme.fg("muted", fit("Type or paste to filter · ↑/↓ select · Enter jump · Backspace erase · Esc cancel", W)),
    ];
    const bodyHeight = Math.max(1, rows - head.length - foot.length);
    const idx = matches.length ? Math.min(search.index, matches.length - 1) : 0;
    search.index = idx;
    searchOffset = followListCursor(searchOffset, idx, bodyHeight, matches.length);
    const body: string[] = [];
    for (let i = 0; i < bodyHeight; i++) {
      const hit = matches[searchOffset + i];
      if (!hit) {
        body.push(i === 0 && !matches.length ? theme.fg("muted", fit("No matches.", W)) : "");
        continue;
      }
      const active = searchOffset + i === idx;
      const badge = hit.row.badge ? ` ${hit.row.badge}` : "";
      const line = fit(`${active ? "▸ " : "  "}${hit.row.label}${badge}`, W);
      body.push(active ? theme.bold(theme.fg("accent", line)) : line);
    }
    return [...head, ...body, ...foot].map((line) => `${padding}${line}`).slice(0, rows);
  };

  const renderBrowse = (cols: number, rows: number): string[] => {
    const { width: viewportWidth, padding } = settingsViewport(cols);
    const W = viewportWidth - 4;
    const wide = cols >= swWideColumns;
    const tab = currentTab();
    const list = currentRows();
    const header: string[] = [
      theme.bold(theme.fg("accent", fit("Freehand · Settings", W))),
      selectedBanner(W),
      theme.fg("muted", fit(`Active session: ${effectiveSource}`, W)),
      ...(liveBanner ? [theme.fg("warning", fit(liveBanner, W))] : []),
      ...(readOnlyReason ? [theme.fg("warning", fit(`Read-only: ${readOnlyReason}`, W))] : []),
      theme.fg("accent", configSectionStrip(swTabLabels, tabIndex, W)),
      theme.fg("muted", "─".repeat(W)),
    ];
    const sub: string[] = [];
    if (tab === "targets") {
      const scopeText = scope === "roles" ? "[Roles] / Models" : "Roles / [Models]";
      sub.push(
        theme.fg(
          "accent",
          fit(`Scope: ${scopeText}  ·  ${list.length} listed  ·  r Roles · m Models · ←/→ or Space switch`, W),
        ),
      );
      if (noConfigs) sub.push(theme.fg("warning", fit(swOnboardingHint, W)));
    } else if (tab === "presets") {
      sub.push(theme.fg("accent", fit("Preset preview → 3 Config for the selected target", W)));
    }
    const actions =
      tab === "targets"
        ? "Enter select → 2 Presets · ←/→ scope · / search · ? details"
        : tab === "presets"
          ? "Enter → 3 Config · r rename · d/x delete · / search · ? details"
          : "Enter run · ? details";
    const nav = `↑/↓ move · Tab/1-4 tabs · ${wide ? "[/] scroll · " : ""}Esc close`;
    const foot: string[] = [theme.fg("muted", "─".repeat(W))];
    if (notice) foot.push(theme.fg("warning", fit(`! ${notice}`, W)));
    const navRows = Math.max(0, rows - header.length - sub.length - foot.length - 1);
    foot.push(
      ...wrapConfigText(`${actions} · ${nav}`, W, 2)
        .slice(0, navRows)
        .map((line) => theme.fg("muted", line)),
    );
    const bodyHeight = rows - header.length - sub.length - foot.length;
    const sel = currentRowIndex();

    const renderList = (listWidth: number, cap: number): string[] => {
      if (!list.length)
        return [theme.fg("muted", fit("Nothing to show here. Press → for Roles or Esc to close.", listWidth))];
      const key = listKey();
      const start = followListCursor(listOffsets[key], sel, cap, list.length);
      listOffsets[key] = start;
      const out: string[] = [];
      for (let i = 0; i < cap; i++) {
        const item = list[start + i];
        if (!item) {
          out.push(" ".repeat(listWidth));
          continue;
        }
        const active = start + i === sel;
        const prefix = active ? "▸ " : "  ";
        const badge = item.badge ? ` ${item.badge}` : "";
        const budget = Math.max(4, listWidth - visibleTextWidth(prefix) - visibleTextWidth(badge));
        const line = padConfigText(`${prefix}${clipConfigText(item.label, budget)}${badge}`, listWidth);
        out.push(
          active ? theme.bold(theme.fg("accent", clipConfigText(line, listWidth))) : clipConfigText(line, listWidth),
        );
      }
      return out;
    };

    const body: string[] = [];
    const row = currentRow();
    if (wide) {
      const leftWidth = Math.max(30, Math.min(Math.floor(W * 0.55), listContentWidths[listKey()]));
      const rightWidth = Math.max(16, W - leftWidth - 3);
      const left = renderList(leftWidth, bodyHeight);
      const detail = row ? [row.detailTitle, "", ...row.detailLines] : ["Select a row to inspect details."];
      const wrapped = detail.flatMap((line) => (line ? wrapConfigLines(line, rightWidth) : [""]));
      detailScroll = Math.min(detailScroll, Math.max(0, wrapped.length - bodyHeight));
      for (let i = 0; i < bodyHeight; i++) {
        const text = padConfigText(fit(wrapped[detailScroll + i] ?? "", rightWidth), rightWidth);
        const right = detailScroll + i === 0 ? theme.bold(text) : theme.fg("muted", text);
        body.push(`${left[i] ?? " ".repeat(leftWidth)} ${theme.fg("muted", "│")} ${right}`);
      }
    } else {
      const summaryRows = bodyHeight >= 3 ? 2 : 0;
      body.push(...renderList(W, Math.max(1, bodyHeight - summaryRows)));
      if (summaryRows) {
        const summary = row ? `${row.detailTitle}: ${row.detailLines.find((line) => line.trim()) ?? ""}` : "";
        body.push(theme.fg("muted", "─".repeat(W)));
        body.push(theme.fg("muted", fit(summary || "Press ? for full details.", W)));
      }
    }

    return [...header, ...sub, ...body, ...foot].map((line) => `${padding}${line}`).slice(0, rows);
  };

  if (tabIndex === swConfigTab) embedded = mountEditor(undefined);

  return {
    invalidate() {
      embedded?.invalidate();
    },
    render(width: number): string[] {
      const size = tui.size();
      const cols = Math.max(1, width || size.columns || 80);
      const rows = Math.max(1, size.rows || 24);
      lastTooSmall = cols < swMinColumns || rows < swMinRows;
      if (lastTooSmall) {
        return [
          theme.bold(theme.fg("warning", fit("Freehand settings", cols))),
          theme.fg(
            "muted",
            fit(`Resize terminal to at least ${swMinColumns}x${swMinRows} (now ${cols}x${rows}).`, cols),
          ),
          theme.fg("muted", fit("Esc to close", cols)),
        ].slice(0, rows);
      }
      if (embedded) return embedded.render(cols);
      if (mode?.kind === "detail") return renderOverlay(mode, "↑/↓/PgUp/PgDn scroll · ? or Esc back", cols, rows);
      if (mode?.kind === "confirm")
        return renderOverlay(mode.confirm, "↑/↓/PgUp/PgDn scroll · Enter confirm · Esc back", cols, rows);
      if (mode?.kind === "search") return renderSearch(mode, cols, rows);
      return renderBrowse(cols, rows);
    },
    handleInput(data: string): void {
      if (finished) return;
      if (embedded && !lastTooSmall) {
        embedded.handleInput(data);
        if (!finished) tui.requestRender();
        return;
      }

      const events = parseInput(data);
      for (const ev of events) {
        if (finished) break;
        if (ev.kind === "noop") continue;

        if (lastTooSmall) {
          if (ev.kind === "key" && ev.key === "escape") {
            if (mode) mode = undefined;
            else if (embedded) embedded.handleInput("\x1b");
            else finish({ kind: "cancel" });
          }
          continue;
        }
        // A tab switch earlier in this chunk mounted the editor; the rest of the chunk is dropped.
        if (embedded) break;

        const key = ev.kind === "key" ? ev.key : undefined;
        const ch = ev.kind === "char" ? ev.text : undefined;
        const lower = ch?.toLowerCase();

        if (mode?.kind === "detail") {
          if (key === "escape" || ch === "?") mode = undefined;
          else if (key === "up") mode.scroll = Math.max(0, mode.scroll - 1);
          else if (key === "down") mode.scroll += 1;
          else if (key === "pageup") mode.scroll = Math.max(0, mode.scroll - 8);
          else if (key === "pagedown") mode.scroll += 8;
          else if (key === "home") mode.scroll = 0;
          continue;
        }

        if (mode?.kind === "confirm") {
          const confirm = mode.confirm;
          if (key === "escape") mode = undefined;
          else if (key === "up") confirm.scroll = Math.max(0, confirm.scroll - 1);
          else if (key === "down") confirm.scroll += 1;
          else if (key === "pageup") confirm.scroll = Math.max(0, confirm.scroll - 8);
          else if (key === "pagedown") confirm.scroll += 8;
          else if (key === "enter") finish(confirm.run);
          continue;
        }

        if (mode?.kind === "search") {
          const matches = searchMatches(mode.query);
          if (key === "escape") {
            mode = undefined;
          } else if (key === "backspace") {
            mode = mode.query
              ? { kind: "search", query: Array.from(mode.query).slice(0, -1).join(""), index: 0 }
              : undefined;
          } else if ((key === "up" || key === "down") && matches.length > 0) {
            mode.index = swCycle(mode.index, key === "up" ? -1 : 1, matches.length);
          } else if (key === "enter") {
            const hit = matches[mode.index];
            if (hit) moveCursor(hit.rowIndex);
            mode = undefined;
          } else if (ev.kind === "char") {
            mode = { kind: "search", query: (mode.query + ev.text).slice(0, 64), index: 0 };
          } else if (ev.kind === "paste") {
            const cleaned = ev.text.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]/g, "");
            if (cleaned) mode = { kind: "search", query: (mode.query + cleaned).slice(0, 64), index: 0 };
          }
          continue;
        }

        // Browse screen: paste is ignored outside search mode.
        if (ev.kind === "paste") continue;
        notice = undefined;

        if (key === "escape") {
          finish({ kind: "cancel" });
          continue;
        }
        if (key === "tab" || key === "backtab") {
          setTab(swCycle(tabIndex, key === "tab" ? 1 : -1, swTabs.length));
          continue;
        }
        if (ch && ch >= "1" && ch <= "4") {
          setTab(Number(ch) - 1);
          continue;
        }
        if (currentTab() === "targets") {
          if (key === "left" || key === "right" || ch === " ") {
            setScope(scope === "models" ? "roles" : "models");
            continue;
          }
          if (lower === "m") {
            setScope("models");
            continue;
          }
          if (lower === "r") {
            setScope("roles");
            continue;
          }
        }

        const list = currentRows();
        if (key === "up" || key === "down") {
          if (list.length) moveCursor(swCycle(currentRowIndex(), key === "up" ? -1 : 1, list.length));
          continue;
        }
        if (key === "home") {
          moveCursor(0);
          continue;
        }
        if (key === "end") {
          moveCursor(Math.max(0, list.length - 1));
          continue;
        }
        if (key === "pageup") {
          moveCursor(Math.max(0, currentRowIndex() - 8));
          continue;
        }
        if (key === "pagedown") {
          moveCursor(Math.min(Math.max(0, list.length - 1), currentRowIndex() + 8));
          continue;
        }
        if (ch === "[") {
          detailScroll = Math.max(0, detailScroll - 3);
          continue;
        }
        if (ch === "]") {
          detailScroll += 3;
          continue;
        }
        if (ch === "?") {
          const row = currentRow();
          if (row) mode = { kind: "detail", title: row.detailTitle, lines: row.detailLines, scroll: 0 };
          continue;
        }
        if (ch === "/") {
          if (currentTab() === "targets" || currentTab() === "presets") {
            searchOffset = 0;
            mode = { kind: "search", query: "", index: 0 };
          } else notice = "Search is available on Targets and Presets.";
          continue;
        }
        if (key === "enter") {
          const row = currentRow();
          if (row) activateRow(row);
          continue;
        }
        if (currentTab() === "presets" && lower === "r") {
          triggerPresetAction(currentRow(), "rename");
          continue;
        }
        if (currentTab() === "presets" && (lower === "d" || lower === "x")) {
          triggerPresetAction(currentRow(), "delete");
          continue;
        }
      }

      if (!finished) tui.requestRender();
    },
  };
}

export async function openSettingsWorkspace(
  ctx: ConfigEditorContext & { model?: { provider?: unknown; id?: unknown } },
  options: WorkspaceActionOptions,
): Promise<WorkspaceAction | undefined> {
  if (typeof ctx?.ui?.custom !== "function") return undefined;
  return (ctx?.ui as unknown as SwWorkspaceUi).custom(
    (host: ConfigEditorHost, theme: ConfigEditorTheme, _keys: unknown, done: (action: WorkspaceAction) => void) =>
      createSettingsWorkspaceComponent(options, modelKey(ctx), host, theme, done),
    configOverlayOptions,
  );
}
