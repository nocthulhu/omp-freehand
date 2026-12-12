// User-facing documentation for every plugin setting: the settings form, the
// fallback picker, and the manifest descriptions (`omp plugin config list`)
// are all generated from this table. `description` is the short option label;
// `detail` says exactly what the choice changes.
import { presetDocs } from "./settings/docs-presets.ts";
import { promptDocs } from "./settings/docs-prompt.ts";
import { telemetryDocs } from "./settings/docs-telemetry.ts";
import { contextDocs } from "./settings/docs-context.ts";
import { compactionDocs } from "./settings/docs-compaction.ts";
import { nativeDocs } from "./settings/docs-native.ts";
import { uiDocs } from "./settings/docs-ui.ts";
import type { SettingDoc } from "./settings/docs-shared.ts";
export type { SettingDoc } from "./settings/docs-shared.ts";
export const SETTING_DOCS = {
  ...presetDocs,
  ...promptDocs,
  ...telemetryDocs,
  ...contextDocs,
  ...compactionDocs,
  ...nativeDocs,
  ...uiDocs,
} as const satisfies Record<string, SettingDoc>;
export type DocumentedSetting = keyof typeof SETTING_DOCS;
// The manifest description: help plus every value and what it changes.
export function schemaDescription(key: DocumentedSetting): string {
  const doc: SettingDoc = SETTING_DOCS[key];
  if (!doc.choices) return doc.help;
  return `${doc.help} ${Object.entries(doc.choices)
    .map(([value, choice]) =>
      [`${value}: ${choice.detail}`, choice.practical ? `In practice: ${choice.practical}` : ""]
        .filter(Boolean)
        .join(" "),
    )
    .join(" ")}`;
}
