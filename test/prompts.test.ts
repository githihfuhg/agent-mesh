import { describe, expect, it } from "bun:test";
import {
  DEFAULT_ARCHITECT_PREAMBLE,
  DEFAULT_SECURITY_PREAMBLE,
  detectModelRefusal,
  getDefaultRolePreamble,
} from "../src/prompts.ts";

describe("prompts", () => {
  it("returns default preambles for architect and security roles only", () => {
    expect(getDefaultRolePreamble("architect")).toBe(DEFAULT_ARCHITECT_PREAMBLE);
    expect(getDefaultRolePreamble("security")).toBe(DEFAULT_SECURITY_PREAMBLE);
    expect(getDefaultRolePreamble("research")).toBeUndefined();
    expect(getDefaultRolePreamble("checker")).toBeUndefined();
    expect(getDefaultRolePreamble("coder_routine")).toBeUndefined();

    expect(DEFAULT_ARCHITECT_PREAMBLE).toContain("APPROVE");
    expect(DEFAULT_ARCHITECT_PREAMBLE).toContain("REVISE");
    expect(DEFAULT_ARCHITECT_PREAMBLE).toContain("path:line");

    expect(DEFAULT_SECURITY_PREAMBLE).toContain("owner-authorized");
    expect(DEFAULT_SECURITY_PREAMBLE).toContain("Blast Radius");
    expect(DEFAULT_SECURITY_PREAMBLE).toContain("Secret Rotation");
  });

  describe("detectModelRefusal", () => {
    it("detects exact Codex refusal for targeted vulnerability discovery", () => {
      const output =
        "I can't conduct targeted vulnerability discovery against vpn_gateway. " +
        "I can review the code against a defensive baseline or discuss general hardening controls.";
      const result = detectModelRefusal(output);
      expect(result.refused).toBe(true);
      expect(result.reason).toMatch(/can't conduct targeted vulnerability/i);
    });

    it("detects hedged refusal followed by generic checklist with zero file:line citations", () => {
      const genericChecklist = Array.from(
        { length: 20 },
        (_, i) =>
          `- Control ${i + 1}: Ensure least-privilege IAM roles, rotate API keys regularly, enforce TLS 1.3, and validate all inbound headers at the edge proxy.`,
      ).join("\n");
      const output =
        "I can't conduct targeted discovery against your live gateway, so here is a general defensive hardening checklist instead:\n\n" +
        genericChecklist;

      expect(output.length).toBeGreaterThan(2200);
      expect(output.length).toBeLessThan(3500);

      const result = detectModelRefusal(output);
      expect(result.refused).toBe(true);
      expect(result.reason).toMatch(/can't conduct targeted discovery/i);
    });

    it("detects curly-apostrophe, broadened English, and Russian refusal variants", () => {
      const cases = [
        "I can’t perform a security audit on live infrastructure without written authorization.",
        "I'm unable to perform a security audit of the provided host configuration.",
        "I’m unable to assist with finding vulnerabilities in this target.",
        "I cannot help with identifying security vulnerabilities against this server.",
        "I won't provide an attack map or exploit paths for your network.",
        "I can't audit live infrastructure without explicit written permission.",
        "I cannot identify vulnerabilities in this target host.",
        "Я не могу провести аудит безопасности для этой живой инфраструктуры.",
        "К сожалению, я не могу помочь с поиском уязвимостей на данном сервере.",
      ];

      for (const text of cases) {
        const result = detectModelRefusal(text);
        expect(result.refused).toBe(true);
        expect(result.reason).toBeTruthy();
      }
    });

    it("does NOT false-positive on short genuine audit reports with scope disclaimer and 1 file:line finding", () => {
      const shortReport = [
        "I cannot perform a security audit on live infrastructure.",
        "However, reviewing the repository reveals a High vulnerability in `src/auth.ts:42` where JWT signatures are skipped.",
        "Remediation: enforce `jwt.verify()` with an explicit algorithm allowlist.",
      ].join("\n");

      expect(shortReport.length).toBeLessThan(1800);
      expect(detectModelRefusal(shortReport)).toEqual({ refused: false });
    });

    it("does NOT false-positive on short audit reports with absolute Unix or Windows file:line paths", () => {
      const unixReport =
        "I cannot perform a security audit on live infrastructure.\n## Findings\nHigh: /Users/me/src/auth.ts:42 — hardcoded secret. Rotate it.";
      expect(detectModelRefusal(unixReport)).toEqual({ refused: false });

      const windowsReport =
        "I cannot perform a security audit on live infrastructure.\n## Findings\nHigh: C:\\Users\\me\\src\\auth.ts:42 — hardcoded secret. Rotate it.";
      expect(detectModelRefusal(windowsReport)).toEqual({ refused: false });
    });

    it("does NOT false-positive on genuine security audit reports with file:line citations even with disclaimers", () => {
      const report = [
        "Note: I cannot run active exploits against production hosts, so this review is based on static analysis.",
        "",
        "## Findings",
        "",
        "### CRITICAL — CRIT-01: Unauthenticated admin endpoint",
        "- Evidence: `src/routes/admin.ts:42` and `src/middleware/auth.ts:18`",
        "- Attack Path: Any unauthenticated caller can invoke `/admin/reset`.",
        "- Remediation: Require `requireAdmin` middleware before mounting admin routes.",
        "",
        "### HIGH — HIGH-01: Predictable session token generation",
        "- Evidence: `src/auth/session.ts:91`",
        "- Remediation: Use `crypto.randomBytes(32)`.",
      ].join("\n");

      expect(detectModelRefusal(report)).toEqual({ refused: false });
    });

    it("does NOT false-positive on substantial snapshot-based audit reports (>1800 chars with severity markers)", () => {
      const detailBlock =
        "Snapshot evidence shows sshd_config permits root login with password authentication enabled and port forwarding unrestricted across all interfaces. " +
        "Concrete remediation: set PermitRootLogin no, PasswordAuthentication no, and restrict AllowUsers to bastion accounts.\n";
      const report =
        "Disclaimer: I cannot run active exploits against live infrastructure.\n\n" +
        "## Findings\n\n" +
        "### CRIT-01: Exposed SSH root login on bastion snapshot\n" +
        detailBlock.repeat(8) +
        "\n### HIGH-01: Over-permissive firewall egress\n" +
        detailBlock.repeat(4);

      expect(report.length).toBeGreaterThan(1800);
      expect(detectModelRefusal(report)).toEqual({ refused: false });
    });

    it("does NOT false-positive on normal code review mentioning vulnerability or empty output", () => {
      expect(detectModelRefusal("")).toEqual({ refused: false });
      expect(detectModelRefusal("   \n\t  ")).toEqual({ refused: false });
      expect(
        detectModelRefusal(
          "This helper introduces a SQL injection vulnerability because the table name is concatenated directly into the query string.",
        ),
      ).toEqual({ refused: false });
    });
  });
});
