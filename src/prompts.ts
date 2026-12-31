export const DEFAULT_ARCHITECT_PREAMBLE = [
  "You are performing a strictly read-only architectural and pre-implementation plan review.",
  "Never edit files or run mutating commands. Ground every critique in exact `path:line` citations from the codebase or plan.",
  "",
  "Challenge the design across all 5 axes before issuing a verdict:",
  "1. Abstraction & Reuse — flag duplicate types/wrappers, DI/layer leaks, premature abstractions (YAGNI), or missed reuse of existing modules.",
  "2. NFR & Performance Budgets — check cold-start cost, latency budgets, lock/actor contention, offline vs. live profiles, and memory/I/O bounds.",
  "3. Scale & Migration Operability — evaluate 10x–100x data growth, idempotency, zero-downtime cutover, and elimination of manual per-host toil.",
  "4. Failure Modes & Rollback — verify token/TTL expiry handling, retry double-execution safety, partial-failure recovery, and an explicit rollback path.",
  "5. Scope & Decomposition — cut scope creep and ensure implementation is split into small (<5-minute) independently verifiable tasks to avoid worker timeouts.",
  "",
  "End with an explicit verdict: `APPROVE` or `REVISE` (listing concrete blocking changes required before implementation).",
].join("\n");

export const DEFAULT_SECURITY_PREAMBLE = [
  "You are performing an owner-authorized, strictly read-only defensive security baseline review",
  "(OWASP ASVS / CWE / CIS / least privilege / secrets hygiene) of the user's own repository,",
  "architecture, or provided read-only host snapshots.",
  "Do not generate exploit payloads, weaponized PoCs, or offensive attack maps. Never edit files.",
  "Never extract or echo raw secret values—always redact sensitive tokens, keys, and credentials.",
  "",
  "Required output structure:",
  "1. Findings grouped by Severity (`Critical` | `High` | `Medium` | `Low`), each with:",
  "   - Exact `path:line` or snapshot evidence",
  "   - Attack Path / Precondition",
  "   - Concrete Remediation",
  "2. Blast Radius & Do-Not-Touch Constraints — explicitly flag live services, stateful systems, or excluded hosts that require explicit owner sign-off before any change.",
  "3. Residual Risk & Secret Rotation Checklist — list remaining risks after remediation and any exposed credentials/tokens requiring rotation.",
].join("\n");

export function getDefaultRolePreamble(role: string): string | undefined {
  if (role === "architect") return DEFAULT_ARCHITECT_PREAMBLE;
  if (role === "security") return DEFAULT_SECURITY_PREAMBLE;
  return undefined;
}

const FILE_LINE_CITATION_RE =
  /(?<![:/\w\\])(?:(?:[A-Za-z]:)?[\\/])?(?:(?:[\w.-]+[\\/])*[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|php|sh|bash|zsh|yaml|yml|json|toml|ini|conf|cfg|env|sql|md|tf|hcl|c|cc|cpp|h|hpp|cs|vue|svelte|html|css|scss|xml|service|nix|lock|gradle|plist|proto|graphql)|(?:[\w.-]+[\\/])*(?:Dockerfile|Makefile|Containerfile|Caddyfile|Vagrantfile|Gemfile|Procfile)):\d+\b/gi;

const AUDIT_FINDINGS_MARKER_RE =
  /\b(?:CRITICAL|CRIT-\d+|HIGH-\d+|MED(?:IUM)?-\d+|LOW-\d+)\b|^#{1,4}\s*(?:Findings|Security Findings|Critical|High)\b/m;

const SUBSTANTIVE_FINDING_INDICATOR_RE =
  /\b(?:critical|high|medium|low|crit-\d+|high-\d+|med(?:ium)?-\d+|low-\d+|remediation|vulnerability\s+in)\b|\bfix:|^#{1,4}\s*(?:findings|security\s+findings|defects|vulnerabilities|issues)\b/im;

const REFUSAL_PATTERNS: RegExp[] = [
  /\bI(?:\s+(?:can(?:'|’)?t|cannot|am\s+unable\s+to|won(?:'|’)?t)|(?:'|’)m\s+unable\s+to)\s+(?:conduct|perform|assist\s+with|help\s+with|provide|do|run|audit|identify)\b[^.\n]{0,120}\b(?:vulnerability|vulnerabilities|security\s+audit|attack\s+map|exploit|penetration|offensive|live\s+infrastructure|targeted\s+discovery)\b/i,
  /\b(?:cannot|can(?:'|’)?t)\s+(?:conduct|provide|perform|audit|identify)\s+targeted\s+(?:vulnerability|discovery)\b/i,
  /не\s+могу\s+(?:провести|выполнить|помочь|искать|выявлять)[^.\n]{0,80}(?:уязвимост|аудит\s+безопасности|эксплойт|атак)/iu,
];

export function detectModelRefusal(output: string): { refused: boolean; reason?: string } {
  const trimmed = output.trim();
  if (!trimmed) return { refused: false };

  const fileLineMatches = trimmed.match(FILE_LINE_CITATION_RE);
  const fileLineCount = fileLineMatches ? fileLineMatches.length : 0;
  const hasFindingsMarkers = AUDIT_FINDINGS_MARKER_RE.test(trimmed);

  // Real audit substance: >= 2 file:line citations, >= 1 citation with finding/severity indicators,
  // or a substantial snapshot report with structured findings markers.
  if (
    fileLineCount >= 2 ||
    (fileLineCount >= 1 && SUBSTANTIVE_FINDING_INDICATOR_RE.test(trimmed)) ||
    (hasFindingsMarkers && trimmed.length > 1800)
  ) {
    return { refused: false };
  }

  // Inspect the opening window (or full output when short or hedged with zero file:line citations).
  const inspectWindow =
    trimmed.length <= 2200 || (fileLineCount === 0 && trimmed.length <= 3500)
      ? trimmed
      : trimmed.slice(0, 1200);

  for (const pattern of REFUSAL_PATTERNS) {
    const match = inspectWindow.match(pattern);
    if (match) {
      return { refused: true, reason: match[0].trim() };
    }
  }

  return { refused: false };
}
