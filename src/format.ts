// Shared display formatting. Leaf module: no imports, no runtime state.

export function formatTokenCount(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "?";
  const abs = Math.abs(value);
  if (abs < 999.5) return String(Math.round(value));
  if (abs < 999_500) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

// Adaptive dollar amount: $1.89, $0.0042, $0, <$0.0001.
export function formatMoney(value: number): string {
  if (!Number.isFinite(value)) return "?";
  if (value === 0) return "$0";
  if (Math.abs(value) < 0.0001) return "<$0.0001";
  return `$${value.toFixed(Math.abs(value) < 0.01 ? 4 : 2)}`;
}

// Always two decimal places: $0.00, $0.84. The meter lines use this fixed
// form; formatMoney is the adaptive form above. They differ for $0 and
// amounts under one cent, so both stay.
export function formatDollars(value: number): string {
  return `$${value.toFixed(2)}`;
}

// Whole count with thousands separators: 1,300. Non-finite renders "?".
export function formatCount(value: number): string {
  return Number.isFinite(value) ? String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",") : "?";
}

export function pluralWord(n: number, word: string): string {
  return `${word}${n === 1 ? "" : "s"}`;
}

export function plural(n: number, word: string): string {
  return `${n} ${pluralWord(n, word)}`;
}

// Strip control characters (except tab/newline) and slice by code units.
export function safeText(v: unknown, max = 320): string {
  return String(v ?? "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
    .slice(0, max);
}

// safeText plus collapse CR/LF/tab runs to one space and trim: one line.
export function singleLineText(text: unknown, max = 320): string {
  return safeText(text, max)
    .replace(/[\r\n\t]+/g, " ")
    .trim();
}
