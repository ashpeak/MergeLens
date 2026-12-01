import { createHash } from "node:crypto";

import type { SpecialistReviewPass } from "../ai/prompt-builder.js";
import type { ParsedFileChange } from "../diff/diff-parser.js";
import type { EvidenceFinding } from "./evidence-finding-engine.js";

/** Matching an exact added line proves source anchoring, not semantic correctness. */
export type CandidateVerification = {
  accepted: EvidenceFinding[];
  rejected: Array<{ path: string; line: number; reason: string }>;
};

function normalizeSource(value: string) {
  return value.trim().replace(/\s+/g, " ");
}

function addedLinesByPath(changes: ParsedFileChange[]) {
  const byPath = new Map<string, Map<number, string>>();

  for (const change of changes) {
    if (!change.patch || change.status === "removed") {
      continue;
    }

    const addedLines = new Map<number, string>();
    let newLine = 0;
    let insideHunk = false;

    for (const line of change.patch.split(/\r?\n/)) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk?.[1]) {
        newLine = Number(hunk[1]);
        insideHunk = true;
        continue;
      }

      if (!insideHunk || line.startsWith("\\ No newline")) {
        continue;
      }

      if (line.startsWith("+") && !line.startsWith("+++")) {
        addedLines.set(newLine, line.slice(1));
        newLine += 1;
      } else if (line.startsWith(" ")) {
        newLine += 1;
      } else if (!line.startsWith("-")) {
        // We never allow metadata or malformed patch lines as evidence.
        insideHunk = false;
      }
    }

    byPath.set(change.path, addedLines);
  }

  return byPath;
}

export function verifyAiCandidateFindings(input: {
  fileChanges: ParsedFileChange[];
  passes?: SpecialistReviewPass[];
  deterministicFindings?: EvidenceFinding[];
  minConfidence?: number;
  maxAccepted?: number;
}): CandidateVerification {
  const lineIndex = addedLinesByPath(input.fileChanges);
  const minConfidence = input.minConfidence ?? 0.85;
  const maxAccepted = input.maxAccepted ?? 10;
  const accepted: EvidenceFinding[] = [];
  const rejected: CandidateVerification["rejected"] = [];
  const occupiedLines = new Set(
    (input.deterministicFindings ?? []).map((finding) => (
      finding.path + ":" + finding.line
    ))
  );

  for (const pass of input.passes ?? []) {
    for (const candidate of pass.candidateFindings ?? []) {
      const locationKey = candidate.path + ":" + candidate.line;
      const sourceLine = lineIndex.get(candidate.path)?.get(candidate.line);
      const quotedEvidence = normalizeSource(candidate.evidence);
      const verifiedLine = sourceLine ?? "";
      const sourceEvidence = normalizeSource(verifiedLine);
      let reason: string | undefined;

      if (candidate.category !== pass.pass) {
        reason = "category_does_not_match_reviewer";
      } else if (candidate.confidence < minConfidence) {
        reason = "confidence_below_threshold";
      } else if (!sourceLine) {
        reason = "not_an_added_line_in_diff";
      } else if (
        quotedEvidence.length < 12 ||
        !(quotedEvidence === sourceEvidence || sourceEvidence.includes(quotedEvidence))
      ) {
        reason = "evidence_does_not_match_added_line";
      } else if (occupiedLines.has(locationKey)) {
        reason = "duplicate_changed_line";
      } else if (accepted.length >= maxAccepted) {
        reason = "review_comment_limit_reached";
      }

      if (reason) {
        rejected.push({
          path: candidate.path,
          line: candidate.line,
          reason
        });
        continue;
      }

      const fingerprint = createHash("sha256")
        .update([
          "ai-line-validated",
          candidate.category,
          candidate.path.toLowerCase(),
          sourceEvidence.toLowerCase()
        ].join("|"))
        .digest("hex");

      accepted.push({
        code: "AI_LINE_VALIDATED_ISSUE",
        source: "ai-line-validated",
        severity: candidate.severity,
        category: candidate.category,
        title: candidate.title,
        description: candidate.problem,
        impact: candidate.impact,
        path: candidate.path,
        line: candidate.line,
        evidence: verifiedLine.trim(),
        recommendation: candidate.recommendation,
        // Suggestions from an untrusted model must never become executable autofixes.
        agentPrompt: [
          "Investigate this MergeLens AI review candidate before editing.",
          "The cited line was checked against the PR diff; the bug claim was not independently proved.",
          "File: " + candidate.path,
          "Line: " + candidate.line,
          "Evidence: " + verifiedLine.trim(),
          "Possible issue: " + candidate.problem,
          "Impact if confirmed: " + candidate.impact,
          "Proposed fix after confirming: " + candidate.recommendation
        ].join("\n"),
        fingerprint,
        confidence: candidate.confidence
      });
      occupiedLines.add(locationKey);
    }
  }

  return { accepted, rejected };
}
