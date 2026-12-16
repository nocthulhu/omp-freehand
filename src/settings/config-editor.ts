// Config editor state machine and rendering; types and pure helpers live beside it.
import {
  createTerminalInputParser,
  visibleTextWidth,
  clipConfigText,
  padConfigText,
  wrapConfigLines,
  wrapConfigText,
  configSectionStrip,
} from "../terminal-input.ts";
import type {
  ConfigEditorHost,
  ConfigEditorTheme,
  ConfigEditorOptions,
  ConfigEditorResult,
  ConfigEditorComponent,
  ConfigEditorField,
} from "./config-editor-types.ts";
import {
  configOverlayOptions,
  settingsViewport,
  followListCursor,
  ceCycle,
  ceValidNumber,
  ceSteppedValue,
  ceTargetConfigsEqual,
  ceDefaultReviewLines,
  ceMinColumns,
  ceMinRows,
  ceNoKeys,
} from "./config-editor-helpers.ts";
import type { CeMode, CeListRow } from "./config-editor-helpers.ts";
import type { NativeSettingKey, NativeSettingValue } from "./schema.ts";
import type { TargetConfig } from "./targets.ts";
import type { CustomPresetDefinition } from "./custom-presets.ts";
/** Native rows UI component. The host owns focus and rendering; no writes happen here. */
export function createConfigEditorComponent(
  options: ConfigEditorOptions,
  host: ConfigEditorHost,
  theme: ConfigEditorTheme,
  done: (result: ConfigEditorResult) => void,
): ConfigEditorComponent {
  let config: TargetConfig | undefined = "initialDraft" in options ? options.initialDraft : options.start;
  let loadedName: string | undefined = options.initialLoadedName;
  let section = 0;
  let row = 0;
  let mode: CeMode | undefined;
  let detailScroll = 0;
  let notice: string | undefined;
  let finished = false;
  let lastTooSmall = false;
  const parseInput = createTerminalInputParser();

  const sectionNames = options.sections.map((item) => item.name);
  const sectionCount = options.sections.length;
  const active = () => (config === "stock" ? undefined : (config ?? options.defaults));
  const sectionKeys = (): readonly NativeSettingKey[] => options.sections[section]?.keys ?? ceNoKeys;

  let memoDraft: CustomPresetDefinition | undefined;
  let memoFields = new Map<NativeSettingKey, ConfigEditorField>();
  const fieldFor = (key: NativeSettingKey, draft: CustomPresetDefinition) => {
    if (draft !== memoDraft) {
      memoDraft = draft;
      memoFields = new Map();
    }
    let field = memoFields.get(key);
    if (!field) {
      field = options.field(key, draft);
      memoFields.set(key, field);
    }
    return field;
  };
  const currentField = () => {
    const draft = active(),
      key = sectionKeys()[row];
    return draft && key !== undefined ? fieldFor(key, draft) : undefined;
  };
  const optionsFor = (field: ConfigEditorField) => [field.base, ...(field.choices ?? [])];
  // Exact index: -1 means an unrecognized stored enum value (never silently coerced to 0).
  const rawChoiceIndex = (field: ConfigEditorField, draft: CustomPresetDefinition) => {
    const stored = draft.overrides[field.key];
    return optionsFor(field).findIndex((item) => item.value === stored);
  };
  const isUnknownChoice = (field: ConfigEditorField, draft: CustomPresetDefinition) =>
    !field.range && draft.overrides[field.key] !== undefined && rawChoiceIndex(field, draft) === -1;

  const replace = (field: ConfigEditorField, value: NativeSettingValue | undefined) => {
    const draft = active();
    if (!draft || draft.overrides[field.key] === value) return;
    const overrides = { ...draft.overrides };
    if (value === undefined) delete overrides[field.key];
    else overrides[field.key] = value;
    config = { base: draft.base, overrides };
    detailScroll = 0;
  };
  const stepField = (field: ConfigEditorField, draft: CustomPresetDefinition, delta: number) => {
    if (field.range) {
      const range = field.range;
      const effective = Number(draft.overrides[field.key] ?? range.defaultValue);
      const next = ceSteppedValue(range, effective, delta);
      if (next !== effective) replace(field, next);
      return;
    }
    const idx = rawChoiceIndex(field, draft);
    if (idx === -1) {
      notice = `Unrecognized value "${String(draft.overrides[field.key])}". Press Enter to choose a known option or Del for default.`;
      return;
    }
    const choices = optionsFor(field);
    replace(field, choices[ceCycle(idx, delta, choices.length)].value);
  };
  const changed = () => !ceTargetConfigsEqual(options.start, config);
  const reviewChanges = () => {
    if (options.readOnlyReason) notice = `Read-only: ${options.readOnlyReason}`;
    else if (!changed()) notice = "No unsaved changes to review.";
    else mode = { kind: "review", scroll: 0 };
  };
  const acceptNumber = (field: ConfigEditorField, text: string): boolean => {
    const range = field.range;
    if (!range) return false;
    const value = text ? Number(text) : undefined;
    if (value !== undefined && !ceValidNumber(range, value)) {
      if (mode?.kind === "number")
        mode = { ...mode, error: `Enter ${range.min}–${range.max} in steps of ${range.step}` };
      return false;
    }
    replace(field, value);
    mode = undefined;
    return true;
  };
  const finish = (result: ConfigEditorResult) => {
    finished = true;
    done(result);
  };
  const presetKeyOn = options.enablePresetKey !== false;
  const leaveForTab = (tabIndex: number) => {
    finished = true;
    options.onTabKey?.(tabIndex);
  };

  const initialPresetIndex = () => {
    if (loadedName) {
      const byName = options.presets.findIndex((p) => p.label === loadedName);
      if (byName >= 0) return byName;
    }
    const current = config ?? options.defaults;
    const byConfig = options.presets.findIndex((p) => ceTargetConfigsEqual(p.config, current));
    return byConfig >= 0 ? byConfig : 0;
  };

  const searchMatches = (query: string, draft: CustomPresetDefinition) => {
    const q = query.trim().toLowerCase();
    const hits: { section: number; row: number; field: ConfigEditorField; sectionName: string }[] = [];
    for (let s = 0; s < options.sections.length; s++) {
      const keys = options.sections[s].keys;
      for (let r = 0; r < keys.length; r++) {
        const f = fieldFor(keys[r], draft);
        if (
          !q ||
          f.label.toLowerCase().includes(q) ||
          f.key.toLowerCase().includes(q) ||
          f.help.toLowerCase().includes(q) ||
          (f.choices?.some(
            (c) => c.label.toLowerCase().includes(q) || (c.description?.toLowerCase().includes(q) ?? false),
          ) ??
            false)
        ) {
          hits.push({ section: s, row: r, field: f, sectionName: options.sections[s].name });
        }
      }
    }
    return hits;
  };

  const fullDetailDocument = (field: ConfigEditorField, draft: CustomPresetDefinition): string => {
    const parts: string[] = [field.help];
    if (isUnknownChoice(field, draft)) {
      parts.unshift(
        `Warning: unrecognized saved value "${String(draft.overrides[field.key])}". Press Enter to pick a known option, Del to reset to default, or Esc to keep unchanged.`,
      );
    }
    if (field.range) {
      parts.push(
        `Range: ${field.range.min}–${field.range.max}, step ${field.range.step}, default ${field.range.defaultValue}.`,
      );
    } else {
      parts.push("", "Options:");
      for (const opt of optionsFor(field)) {
        const activeMark = draft.overrides[field.key] === opt.value ? " (current)" : "";
        parts.push(`• ${opt.label}${activeMark}${opt.description ? ` — ${opt.description}` : ""}`);
      }
    }
    return parts.join("\n");
  };

  const canSavePreset = (draft: CustomPresetDefinition | undefined): draft is CustomPresetDefinition =>
    !!draft && !!options.supportsSnapshot && !options.readOnlyReason;
  const dirtyChoicesFor = (
    m: Extract<CeMode, { kind: "dirty" }>,
    draft: CustomPresetDefinition | undefined,
  ): string[] =>
    m.intent === "load-preset"
      ? ["Keep current draft (stay)", `Replace draft with ${m.preset?.label ?? "preset"}`]
      : [
          "Keep editing (stay)",
          "Review & save",
          m.intent === "switch-tab" ? "Discard changes & switch tab" : "Discard changes & exit",
          ...(canSavePreset(draft) ? ["Save as preset"] : []),
        ];
  let listOffset = 0;
  let listView: CeMode | number | undefined;

  return {
    render(width: number): string[] {
      const screenRows = host.size().rows;
      const screen = Number.isFinite(screenRows) ? screenRows : 24;
      lastTooSmall = width < ceMinColumns || screen < ceMinRows;
      if (lastTooSmall) {
        const w = Math.max(1, width);
        const compact = [
          theme.bold(clipConfigText("FREEHAND SETTINGS", w)),
          theme.fg("warning", clipConfigText(`Terminal too small (${width}x${screen}).`, w)),
          theme.fg("muted", clipConfigText(`Resize to >=${ceMinColumns}x${ceMinRows} or press Esc.`, w)),
        ];
        return compact.slice(0, Math.max(1, screen));
      }

      const { width: viewportWidth, padding: pad } = settingsViewport(width);
      const W = viewportWidth - 4;
      const fit = (text: string) => clipConfigText(text, W);
      const draft = active(),
        field = currentField(),
        dirty = changed();
      const status =
        config === "stock"
          ? "Full OMP · Freehand bypassed"
          : config
            ? `Based on ${config.base}`
            : "No exact config · Models/Agents rules, then stock OMP";

      const tabs = options.topTabs;
      const header: string[] = [
        ...(tabs
          ? [
              theme.bold(theme.fg("accent", fit("Freehand · Settings"))),
              ...(tabs.selectedBanner ? [theme.bold(theme.fg("accent", fit(tabs.selectedBanner)))] : []),
              ...(tabs.activeBanner ? [theme.fg("muted", fit(tabs.activeBanner))] : []),
              ...(tabs.liveBanner ? [theme.fg("warning", fit(tabs.liveBanner))] : []),
              ...(options.readOnlyReason ? [theme.fg("warning", fit(`Read-only: ${options.readOnlyReason}`))] : []),
              theme.fg("accent", configSectionStrip(tabs.labels, tabs.active, W)),
            ]
          : [theme.bold(fit(`FREEHAND SETTINGS  /  ${options.title}`))]),
        theme.fg(
          dirty ? "warning" : "muted",
          fit(
            `${status}${loadedName ? ` · loaded ${loadedName}` : ""}  |  ${dirty ? "Unsaved changes" : "No unsaved changes"}`,
          ),
        ),
      ];
      if (config === undefined)
        header.push(
          theme.fg(
            "muted",
            fit(
              `New-draft seed: ${options.defaults.base} — rows show an unsaved draft, not the effective routing above; saving an exact config replaces routing.`,
            ),
          ),
        );
      if (options.effectiveSource && !tabs)
        header.push(theme.fg("muted", fit(`Session active: ${options.effectiveSource}`)));
      if (options.note) header.push(theme.fg("muted", fit(options.note)));
      if (options.readOnlyReason && !tabs)
        header.push(theme.fg("warning", fit(`Read-only: ${options.readOnlyReason}`)));
      if (notice) header.push(theme.fg("warning", fit(notice)));

      // The host anchors overlays by their rendered height. Reserve the same screen for
      // every field and mode, rather than resizing the overlay to fit the current help.
      const frame = (head: string[], mid: string[], tail: string[]): string[] => {
        const room = screen - head.length - tail.length;
        const body = Array.from({ length: room }, (_, i) => mid[i] ?? "");
        return [...head, ...body, ...tail].map((line) => pad + line);
      };

      // Full-screen modes: review and full detail reader.
      if (mode?.kind === "review") {
        const rawLines = options.reviewLines
          ? options.reviewLines(config)
          : ceDefaultReviewLines(options, options.start, config, fieldFor);
        const wrapped = rawLines.flatMap((line) => wrapConfigLines(line, W));
        const hint = "↑↓/PgUp/PgDn Scroll  ·  Enter Confirm & save  ·  Esc Back to editor";
        const hintLines = wrapConfigText(hint, W, 2);
        const bodyCap = screen - header.length - hintLines.length - 1;
        const maxScroll = Math.max(0, wrapped.length - bodyCap);
        if (mode.scroll > maxScroll) mode.scroll = maxScroll;
        const shown = wrapped.slice(mode.scroll, mode.scroll + bodyCap);
        const suffix =
          wrapped.length > bodyCap ? ` · lines ${mode.scroll + 1}-${mode.scroll + shown.length}/${wrapped.length}` : "";
        return frame(
          [...header, theme.fg("accent", fit(`REVIEW CHANGES  /  ${options.title}${suffix}`))],
          shown,
          hintLines.map((line) => theme.fg("muted", line)),
        );
      }

      if (mode?.kind === "detail" && field && draft) {
        const wrapped = wrapConfigLines(fullDetailDocument(field, draft), W);
        const hint = options.readOnlyReason
          ? "↑↓/PgUp/PgDn Scroll  ·  Esc or ? Back to editor"
          : "Ctrl+S Review & save  ·  ↑↓/PgUp/PgDn Scroll  ·  Esc or ? Back to editor";
        const hintLines = wrapConfigText(hint, W, 2);
        const bodyCap = screen - header.length - hintLines.length - 1;
        const maxScroll = Math.max(0, wrapped.length - bodyCap);
        if (mode.scroll > maxScroll) mode.scroll = maxScroll;
        const shown = wrapped.slice(mode.scroll, mode.scroll + bodyCap);
        const suffix =
          wrapped.length > bodyCap ? ` · lines ${mode.scroll + 1}-${mode.scroll + shown.length}/${wrapped.length}` : "";
        return frame(
          [...header, theme.fg("accent", fit(`DETAILS  /  ${field.label}${suffix}`))],
          shown,
          hintLines.map((line) => theme.fg("muted", line)),
        );
      }

      const primaryActions = [
        ...(!options.readOnlyReason ? ["Ctrl+S Review & save"] : []),
        ...(!mode && canSavePreset(draft) ? ["C Save as preset"] : []),
      ];
      const actionLine = primaryActions.join("  ·  ");
      const mainCommands = [
        ...(!options.readOnlyReason && presetKeyOn && options.presets.length ? ["P Load preset"] : []),
        ...(!options.readOnlyReason && options.supportsInheritance && config ? ["X Routing"] : []),
        ...(draft ? ["/ Search", "? Full help"] : []),
        ...(tabs && options.onTabKey ? [`1–${tabs.labels.length} Tabs`] : []),
        tabs ? "Esc Back" : "Esc Cancel",
      ].join("  ·  ");

      let rows: readonly CeListRow[] = [];
      let selected = row;
      let heading = "";
      let helpTitle = "";
      let help = "";
      let hint = "";
      let commands = "";
      let stripHeading = false;

      if (mode?.kind === "dirty") {
        const items = dirtyChoicesFor(mode, draft);
        rows = items.map((label) => ({ label }));
        selected = mode.index;
        heading =
          mode.intent === "load-preset"
            ? "UNSAVED DRAFT CHANGES"
            : mode.intent === "switch-tab"
              ? "UNSAVED CHANGES — SWITCH TAB?"
              : "UNSAVED CHANGES — LEAVE EDITOR?";
        helpTitle = "Unsaved changes";
        help =
          mode.intent === "load-preset"
            ? `Loading "${mode.preset?.label ?? "preset"}" replaces your current unsaved draft. Nothing has been saved yet.`
            : "You have unsaved draft edits. Default keeps you in the editor so nothing is lost.";
        hint = "↑↓ Choose  ·  Enter Confirm  ·  Esc Stay in editor";
      } else if (mode?.kind === "search" && draft) {
        const matches = searchMatches(mode.query, draft);
        if (mode.index >= matches.length) mode.index = Math.max(0, matches.length - 1);
        rows = matches.length
          ? matches.map((m) => ({ label: m.field.label, value: m.sectionName }))
          : [{ label: `No settings match "${mode.query}".` }];
        selected = matches.length ? mode.index : 0;
        heading = `SEARCH SETTINGS: ${mode.query || "(type to filter)"}`;
        const hit = matches[selected];
        helpTitle = hit ? `${hit.field.label} (${hit.sectionName})` : "Search";
        help = hit
          ? hit.field.help
          : "Type letters to filter settings across all sections. Letter shortcuts are paused while searching.";
        hint = "Type to filter  ·  ↑↓ Move  ·  Enter Jump to setting  ·  Backspace Erase  ·  Esc Back";
      } else if (mode?.kind === "presets") {
        const preset = options.presets[mode.index];
        rows = options.presets.map((item) => ({ label: item.label, value: item.label === loadedName ? "loaded" : "" }));
        selected = mode.index;
        heading = "LOAD A PRESET INTO THE DRAFT";
        helpTitle = "Preset preview";
        help = preset
          ? `${preset.detail}\nLoads into this target's draft only. Saved presets and other targets stay unchanged.`
          : "";
        hint = "↑↓ Move  ·  Enter Load into draft  ·  Esc Back";
      } else if (mode?.kind === "choices" && field && draft) {
        const choices = optionsFor(field);
        const current = rawChoiceIndex(field, draft);
        const unknown = isUnknownChoice(field, draft);
        rows = choices.map((choice, index) => ({ label: choice.label, value: index === current ? "current" : "" }));
        selected = mode.index;
        heading = field.label;
        helpTitle = unknown ? `Unrecognized saved value: ${String(draft.overrides[field.key])}` : "Option details";
        const optHelp = choices[selected]?.description ?? field.help;
        help = unknown
          ? `Stored value "${String(draft.overrides[field.key])}" is not in the known list. Press Enter to replace it, or Esc to keep it unchanged.\n${optHelp}`
          : optHelp;
        hint = "↑↓ Move  ·  Enter Use this value  ·  Esc Back";
      } else if (mode?.kind === "number" && field?.range) {
        const range = field.range;
        rows = [{ label: field.label, value: mode.text || `Default (${range.defaultValue})` }];
        selected = 0;
        heading = "ENTER A VALUE";
        helpTitle = mode.error ?? `${range.min}–${range.max} · step ${range.step} · default ${range.defaultValue}`;
        help = field.help;
        hint = "Digits or paste  ·  Enter Use value (empty = default)  ·  Delete Default  ·  Esc Back";
      } else if (draft) {
        const keys = sectionKeys();
        rows = keys.length
          ? keys.map((key) => {
              const item = fieldFor(key, draft),
                stored = draft.overrides[key];
              if (stored === undefined) return { label: item.label, value: item.base.label, edited: false };
              if (!item.range && rawChoiceIndex(item, draft) === -1) {
                return { label: item.label, value: `${String(stored)} (unrecognized)`, edited: true };
              }
              return {
                label: item.label,
                value: item.choices?.find((choice) => choice.value === stored)?.label ?? String(stored),
                edited: true,
              };
            })
          : [{ label: "This section has no settings." }];
        selected = keys.length ? row : 0;
        stripHeading = true;
        if (field) {
          const idx = rawChoiceIndex(field, draft);
          const description = idx >= 0 ? optionsFor(field)[idx]?.description : undefined;
          helpTitle = field.label;
          if (isUnknownChoice(field, draft)) {
            help = `Unrecognized saved value "${String(draft.overrides[field.key])}". Press Enter to choose a known option, Del to reset to default, or Esc to keep unchanged.\n${field.help}`;
          } else {
            help = description && !field.help.includes(description) ? `${field.help}\n${description}` : field.help;
          }
        } else {
          helpTitle = options.sections[section]?.name ?? "";
          help = "This section has no settings.";
        }
        hint = "Tab Sections  ·  ↑↓ Select  ·  ←→ Change  ·  Enter Pick/Edit  ·  Del Default  ·  [/] Scroll help";
        commands = mainCommands;
      } else {
        rows = [{ label: "Full OMP uses no Freehand feature overrides." }];
        selected = 0;
        heading = "FREEHAND FEATURES";
        helpTitle = "Full OMP";
        help = !presetKeyOn
          ? "Press X to remove the exact config and use routing (Models/Agents rules, then stock OMP), or choose another preset in 2 Presets."
          : options.supportsInheritance
            ? "Press X for routing (Models/Agents rules, then stock OMP), or P to load a preset and configure individual features."
            : "Press P to load a preset to configure individual features.";
        commands = mainCommands;
      }

      const wide = W >= 94;
      const cursorWidth = 2;
      const pairedSpacing = cursorWidth + 4; // Cursor, column gap, and edit marker.
      // Measure the whole list, not the focused row, so moving focus doesn't shift the divider.
      let longestLabel = 0,
        longestValue = 0,
        longestStandalone = 0;
      for (const item of rows) {
        if (item.value !== undefined) {
          longestLabel = Math.max(longestLabel, visibleTextWidth(item.label));
          longestValue = Math.max(longestValue, visibleTextWidth(item.value));
        } else if (wide) {
          longestStandalone = Math.max(longestStandalone, visibleTextWidth(item.label));
        }
      }
      const listWidth = wide
        ? Math.min(
            Math.floor(W * 0.55),
            Math.max(36, longestStandalone + cursorWidth, longestLabel + pairedSpacing + longestValue),
          )
        : W;
      const detailWidth = wide ? W - listWidth - 4 : W;
      const shortcuts = [
        ...(visibleTextWidth(actionLine) <= W && actionLine ? [actionLine] : primaryActions).map((line) =>
          theme.bold(theme.fg("accent", fit(line))),
        ),
        ...wrapConfigText(hint, W, 3).map((line) => theme.fg("muted", line)),
        ...wrapConfigText(commands, W, 3).map((line) => theme.fg("muted", line)),
      ].slice(0, Math.max(0, screen - header.length - 2)); // Keep the heading and focused row.
      const available = screen - header.length - 1 - shortcuts.length;
      const detailCap = wide ? available : available >= 6 ? Math.min(8, Math.floor(available / 2)) : 0;
      const allHelpLines = detailCap ? wrapConfigLines(help, detailWidth) : [];
      const helpBodyCap = Math.max(1, detailCap - 1);
      const overflows = allHelpLines.length > helpBodyCap;
      const shownHelpCap = overflows ? Math.max(1, helpBodyCap - 1) : helpBodyCap;
      const maxDetailScroll = Math.max(0, allHelpLines.length - shownHelpCap);
      if (detailScroll > maxDetailScroll) detailScroll = maxDetailScroll;
      const helpSlice = allHelpLines.slice(detailScroll, detailScroll + shownHelpCap);
      const detailLines = [
        theme.bold(clipConfigText(helpTitle, detailWidth)),
        ...helpSlice.map((line) => theme.fg("muted", line)),
        ...(overflows
          ? [
              theme.fg(
                "accent",
                clipConfigText(
                  `Scroll: [/] or PgUp/PgDn (${detailScroll + 1}-${detailScroll + helpSlice.length}/${allHelpLines.length}) · ? full`,
                  detailWidth,
                ),
              ),
            ]
          : []),
      ];
      const listHeight = wide || !detailCap ? available : available - detailCap - 1;
      const view = mode ?? section;
      if (listView !== view) {
        listView = view;
        listOffset = 0;
      }
      listOffset = followListCursor(listOffset, selected, listHeight, rows.length);
      const shown = rows.slice(listOffset, listOffset + listHeight);

      const room = listWidth - pairedSpacing;
      const valueNeed = Math.min(longestValue, Math.max(8, Math.floor(room * 0.5)));
      const labelWidth = Math.max(1, Math.min(longestLabel, Math.max(1, room - valueNeed)));
      const valueWidth = Math.max(1, room - labelWidth);
      const divider = wide ? `  ${theme.fg("muted", "│")} ` : "";
      const gutter = wide ? " ".repeat(listWidth) : "";

      const draw = (item: CeListRow, index: number) => {
        const focused = index + listOffset === selected;
        const cursor = focused ? "› " : "  ";
        const text =
          item.value === undefined
            ? `${cursor}${clipConfigText(item.label, listWidth - cursorWidth)}`
            : `${cursor}${padConfigText(clipConfigText(item.label, labelWidth), labelWidth)}  ${item.edited ? "* " : "  "}${clipConfigText(item.value, valueWidth)}`;
        const cell = wide ? padConfigText(text, listWidth) : text;
        return focused ? theme.fg("accent", cell) : cell;
      };

      const lines = shown.map(draw);
      const body = wide
        ? Array.from({ length: available }, (_, i) => `${lines[i] ?? gutter}${divider}${detailLines[i] ?? ""}`)
        : detailCap
          ? [...Array.from({ length: listHeight }, (_, i) => lines[i] ?? ""), "", ...detailLines.slice(0, detailCap)]
          : lines;
      const suffix = rows.length > shown.length ? ` · ${selected + 1}/${rows.length}` : "";
      const titleRoom = Math.max(0, W - visibleTextWidth(suffix));
      const title = stripHeading
        ? configSectionStrip(sectionNames, section, titleRoom)
        : clipConfigText(heading, titleRoom);
      return frame([...header, theme.fg("accent", fit(`${title}${suffix}`))], body, shortcuts);
    },

    handleInput(data: string) {
      if (finished) return;
      const events = parseInput(data);
      for (const ev of events) {
        if (finished) break;
        if (ev.kind === "noop") continue;
        notice = undefined;

        if (lastTooSmall) {
          if (ev.kind === "key" && ev.key === "escape") {
            if (mode) mode = undefined;
            else if (changed()) mode = { kind: "dirty", intent: "cancel", index: 0 };
            else finish({ action: "cancel" });
          }
          continue;
        }

        const draft = active(),
          field = currentField();
        const key = ev.kind === "key" ? ev.key : undefined;
        const ch = ev.kind === "char" ? ev.text : undefined;
        const lower = ch?.toLowerCase();

        if (mode?.kind === "review") {
          if (key === "escape") mode = undefined;
          else if (key === "up") mode.scroll = Math.max(0, mode.scroll - 1);
          else if (key === "down") mode.scroll += 1;
          else if (key === "pageup") mode.scroll = Math.max(0, mode.scroll - 8);
          else if (key === "pagedown") mode.scroll += 8;
          else if (key === "enter") finish({ action: "save", config, confirmed: true });
          continue;
        }

        if (key === "ctrl-s") {
          // Review the highlighted value or valid numeric input, not a pending preset load.
          if (!options.readOnlyReason && mode?.kind === "number" && field && !acceptNumber(field, mode.text)) continue;
          if (!options.readOnlyReason && mode?.kind === "choices" && field) {
            const choice = optionsFor(field)[mode.index];
            if (choice) replace(field, choice.value);
            mode = undefined;
          }
          reviewChanges();
          continue;
        }

        if (mode?.kind === "detail") {
          if (key === "escape" || ch === "?") mode = undefined;
          else if (key === "up") mode.scroll = Math.max(0, mode.scroll - 1);
          else if (key === "down") mode.scroll += 1;
          else if (key === "pageup") mode.scroll = Math.max(0, mode.scroll - 8);
          else if (key === "pagedown") mode.scroll += 8;
          continue;
        }

        if (mode?.kind === "dirty") {
          const items = dirtyChoicesFor(mode, draft);
          if (key === "escape") mode = undefined;
          else if (key === "up" || key === "down")
            mode.index = ceCycle(mode.index, key === "up" ? -1 : 1, items.length);
          else if (key === "enter") {
            if (mode.intent === "load-preset") {
              if (mode.index === 1 && mode.preset) {
                config = mode.preset.config;
                loadedName = mode.preset.label;
                detailScroll = 0;
              }
              mode = undefined;
            } else if (mode.index === 0) mode = undefined;
            else if (mode.index === 1) mode = { kind: "review", scroll: 0 };
            else if (mode.index === 3 && canSavePreset(draft)) finish({ action: "snapshot", config: draft });
            else if (mode.intent === "switch-tab") leaveForTab(mode.tabIndex);
            else finish({ action: "cancel" });
          }
          continue;
        }

        if (mode?.kind === "search" && draft) {
          const matches = searchMatches(mode.query, draft);
          if (key === "escape") {
            mode = undefined;
          } else if (key === "backspace") {
            if (!mode.query) mode = undefined;
            else {
              mode = { kind: "search", query: Array.from(mode.query).slice(0, -1).join(""), index: 0 };
            }
          } else if ((key === "up" || key === "down") && matches.length > 0) {
            mode.index = ceCycle(mode.index, key === "up" ? -1 : 1, matches.length);
          } else if (key === "enter") {
            const hit = matches[mode.index];
            if (hit) {
              section = hit.section;
              row = hit.row;
              detailScroll = 0;
            }
            mode = undefined;
          } else if (ev.kind === "char") {
            mode = { kind: "search", query: (mode.query + ev.text).slice(0, 64), index: 0 };
          } else if (ev.kind === "paste") {
            const cleaned = ev.text.replace(/[\r\n\t\x00-\x1f\x7f]/g, "");
            if (cleaned) mode = { kind: "search", query: (mode.query + cleaned).slice(0, 64), index: 0 };
          }
          continue;
        }

        if (mode?.kind === "number" && field?.range) {
          if (key === "escape") mode = undefined;
          else if (key === "delete") mode = { kind: "number", text: "", replace: false };
          else if (key === "backspace")
            mode = { kind: "number", text: mode.replace ? "" : mode.text.slice(0, -1), replace: false };
          else if (ch && /^\d$/.test(ch))
            mode = { kind: "number", text: ((mode.replace ? "" : mode.text) + ch).slice(0, 9), replace: false };
          else if (ev.kind === "paste") {
            const digits = ev.text.replace(/\D/g, "");
            if (digits)
              mode = { kind: "number", text: ((mode.replace ? "" : mode.text) + digits).slice(0, 9), replace: false };
          } else if (key === "enter") acceptNumber(field, mode.text);
          continue;
        }

        const tabs = options.topTabs;
        if (
          (mode === undefined || mode.kind === "presets") &&
          tabs &&
          options.onTabKey &&
          ch &&
          ch >= "1" &&
          ch <= "9" &&
          Number(ch) <= tabs.labels.length
        ) {
          const nextIndex = Number(ch) - 1;
          if (nextIndex !== tabs.active) {
            if (changed()) mode = { kind: "dirty", intent: "switch-tab", tabIndex: nextIndex, index: 0 };
            else leaveForTab(nextIndex);
          }
          continue;
        }
        if (mode?.kind === "presets" || mode?.kind === "choices") {
          const size = mode.kind === "presets" ? options.presets.length : field ? optionsFor(field).length : 0;
          if (key === "escape") {
            mode = undefined;
            detailScroll = 0;
          } else if ((key === "up" || key === "down") && size > 0) {
            mode.index = ceCycle(mode.index, key === "up" ? -1 : 1, size);
            detailScroll = 0;
          } else if (key === "enter") {
            if (mode.kind === "presets") {
              const preset = options.presets[mode.index];
              if (preset) {
                if (changed() && !ceTargetConfigsEqual(config, preset.config)) {
                  mode = { kind: "dirty", intent: "load-preset", preset, index: 0 };
                } else {
                  config = preset.config;
                  loadedName = preset.label;
                  detailScroll = 0;
                  mode = undefined;
                }
              } else mode = undefined;
            } else if (field) {
              const choice = optionsFor(field)[mode.index];
              if (choice) replace(field, choice.value);
              mode = undefined;
            }
          }
          continue;
        }

        // Main list mode: paste is always ignored so pasted characters never fire shortcuts.
        if (ev.kind === "paste") continue;

        if (key === "escape") {
          if (changed()) mode = { kind: "dirty", intent: "cancel", index: 0 };
          else finish({ action: "cancel" });
        } else if (ch === "?" && draft && field) {
          mode = { kind: "detail", scroll: 0 };
        } else if (ch === "/" && draft) {
          mode = { kind: "search", query: "", index: 0 };
        } else if (ch === "[" || key === "pageup") {
          detailScroll = Math.max(0, detailScroll - 3);
        } else if (ch === "]" || key === "pagedown") {
          detailScroll += 3;
        } else if (lower === "s") {
          reviewChanges();
        } else if (lower === "c" && options.supportsSnapshot && draft) {
          if (options.readOnlyReason) notice = `Read-only: ${options.readOnlyReason}`;
          else finish({ action: "snapshot", config: draft });
        } else if (lower === "x" && options.supportsInheritance) {
          if (options.readOnlyReason) notice = `Read-only: ${options.readOnlyReason}`;
          else {
            config = undefined;
            loadedName = undefined;
            detailScroll = 0;
          }
        } else if (lower === "p" && presetKeyOn && options.presets.length) {
          if (options.readOnlyReason) notice = `Read-only: ${options.readOnlyReason}`;
          else {
            mode = { kind: "presets", index: initialPresetIndex() };
            detailScroll = 0;
          }
        } else if (draft && (key === "tab" || key === "backtab")) {
          section = ceCycle(section, key === "tab" ? 1 : -1, sectionCount);
          row = 0;
          detailScroll = 0;
        } else if (draft && field) {
          if (key === "up" || key === "down") {
            row = ceCycle(row, key === "up" ? -1 : 1, sectionKeys().length);
            detailScroll = 0;
          } else if (key === "home") {
            row = 0;
            detailScroll = 0;
          } else if (key === "end") {
            row = Math.max(0, sectionKeys().length - 1);
            detailScroll = 0;
          } else if (key === "delete") {
            if (options.readOnlyReason) notice = `Read-only: ${options.readOnlyReason}`;
            else replace(field, undefined);
          } else if (key === "enter") {
            if (options.readOnlyReason) notice = `Read-only: ${options.readOnlyReason}`;
            else
              mode = field.range
                ? {
                    kind: "number",
                    text: draft.overrides[field.key] === undefined ? "" : String(draft.overrides[field.key]),
                    replace: true,
                  }
                : { kind: "choices", index: Math.max(0, rawChoiceIndex(field, draft)) };
          } else if (key === "left" || key === "right") {
            if (options.readOnlyReason) notice = `Read-only: ${options.readOnlyReason}`;
            else stepField(field, draft, key === "left" ? -1 : 1);
          }
        }
      }
      if (!finished) host.requestRender();
    },
    invalidate() {
      memoDraft = undefined;
      memoFields = new Map();
    },
  };
}
/** RPC implements custom as a no-op; undefined means use the host's native dialogs. */
export type ConfigEditorContext =
  | {
      ui?: {
        custom?: (
          factory: (
            host: ConfigEditorHost,
            theme: ConfigEditorTheme,
            keys: unknown,
            done: (result: ConfigEditorResult) => void,
          ) => unknown,
          opts?: typeof configOverlayOptions,
        ) => Promise<ConfigEditorResult | undefined>;
      };
    }
  | null
  | undefined;

export async function openConfigEditor(
  ctx: ConfigEditorContext,
  options: ConfigEditorOptions,
): Promise<ConfigEditorResult | undefined> {
  if (typeof ctx?.ui?.custom !== "function") return undefined;
  return ctx.ui.custom(
    (host: ConfigEditorHost, theme: ConfigEditorTheme, _keys: unknown, done: (result: ConfigEditorResult) => void) =>
      createConfigEditorComponent(options, host, theme, done),
    configOverlayOptions,
  );
}
