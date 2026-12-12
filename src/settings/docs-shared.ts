// Shared documentation types and the inherit-choice helper used by every docs fragment.
export type ChoiceDoc = {
  readonly name: string;
  readonly description: string;
  readonly detail: string;
  readonly practical?: string;
};
export type SettingDoc = {
  readonly label: string;
  readonly help: string;
  readonly choices?: Readonly<Record<string, ChoiceDoc>>;
};

export const inherit = (fallback: string): ChoiceDoc => ({
  name: "Inherit",
  description: "Use the preset or saved profile",
  detail: `Use the value from the active preset or your saved Freehand profile; with neither, ${fallback}.`,
});
