import { describe, expect, test } from "bun:test";
import { resolveEvidenceStatus } from "../../scripts/evidence-gate";

describe("verify evidence gate status (451 S3, Dot PR #5)", () => {
  test("full PASS stays PASS in dev and release", () => {
    const output = "PASS tree verified\nSUMMARY PASS pass=36 findings=0 inconclusive=0 errors=0";
    expect(resolveEvidenceStatus({ exitCode: 0, output, release: false })).toBe("PASS");
    expect(resolveEvidenceStatus({ exitCode: 0, output, release: true })).toBe("PASS");
  });

  test("shallow INCONCLUSIVE is not PASS in dev and FAILs release-mode", () => {
    const output =
      "INCONCLUSIVE tree source object unavailable in shallow clone\nSUMMARY INCONCLUSIVE pass=35 findings=0 inconclusive=1 errors=0";
    expect(resolveEvidenceStatus({ exitCode: 0, output, release: false })).toBe("INCONCLUSIVE");
    expect(resolveEvidenceStatus({ exitCode: 0, output, release: true })).toBe("FAIL");
  });

  test("findings, errors, and missing summary fail closed", () => {
    expect(resolveEvidenceStatus({ exitCode: 1, output: "SUMMARY FINDINGS", release: false })).toBe("FAIL");
    expect(resolveEvidenceStatus({ exitCode: 2, output: "SUMMARY ERROR", release: false })).toBe("FAIL");
    expect(resolveEvidenceStatus({ exitCode: 0, output: "no summary", release: false })).toBe("FAIL");
  });
});
