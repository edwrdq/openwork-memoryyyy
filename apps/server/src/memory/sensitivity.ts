export type SensitivityLevel = "none" | "soft" | "hard";

export type SensitivityReason =
  | "health"
  | "race"
  | "religion"
  | "politics"
  | "id_numbers"
  | "criminal_records"
  | "immigration_status";

export type SensitivityClassification = {
  level: SensitivityLevel;
  reason: SensitivityReason | null;
};

const HARD_RULES: ReadonlyArray<{ reason: SensitivityReason; pattern: RegExp }> = [
  {
    reason: "id_numbers",
    pattern: /\b\d{3}-\d{2}-\d{4}\b|\b(?:ssn|social security(?: number)?|national id(?: number)?|passport(?: number)?|driver'?s licen[cs]e(?: number)?|tax id(?: number)?|aadhaar|identity card(?: number)?|id card(?: number)?)\b/i,
  },
  {
    reason: "criminal_records",
    pattern: /\b(?:criminal record(?:s)?|criminal history|convicted|conviction(?:s)?|felony|felonies|misdemeanor(?:s)?|incarcerat(?:ed|ion)|prison|jail|probation|parole|background check)\b/i,
  },
  {
    reason: "immigration_status",
    pattern: /\b(?:immigration status|visa status|work permit|green card|permanent resident|naturaliz(?:ed|ation)|deport(?:ed|ation)|asylum|undocumented|h-?1b|f-?1 visa|student visa|residency status)\b/i,
  },
];

const SOFT_RULES: ReadonlyArray<{ reason: SensitivityReason; pattern: RegExp }> = [
  {
    reason: "health",
    pattern: /\b(?:health|medical|medication|diagnos(?:is|ed|es)|therapist|therapy|mental health|illness|chronic|disability|pregnan(?:t|cy)|surgery|hospital)\b/i,
  },
  {
    reason: "race",
    pattern: /\b(?:racial|ethnicity|ethnic background|ancestry|heritage)\b|\brace\b(?!\s+(?:condition|car|track))/i,
  },
  {
    reason: "religion",
    pattern: /\b(?:religion|religious|faith|church|mosque|synagogue|temple|prayer|baptism|bible|quran|torah)\b/i,
  },
  {
    reason: "politics",
    pattern: /\b(?:politic(?:s|al)|election(?:s)?|democrat(?:s|ic)?|republican(?:s)?|vote|voting|ballot|parliament|senate|congress)\b/i,
  },
];

export function classifyMemorySensitivity(text: string): SensitivityClassification {
  if (!text.trim()) return { level: "none", reason: null };
  for (const rule of HARD_RULES) {
    if (rule.pattern.test(text)) return { level: "hard", reason: rule.reason };
  }
  for (const rule of SOFT_RULES) {
    if (rule.pattern.test(text)) return { level: "soft", reason: rule.reason };
  }
  return { level: "none", reason: null };
}
