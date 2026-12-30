import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...walkFiles(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

describe("MAGI Matisse Console visual & security contract", () => {
  const css = readFileSync("packages/ui/src/styles.css", "utf8");
  const indexHtml = readFileSync("index.html", "utf8");
  const uiSources = walkFiles("packages/ui/src")
    .filter((file) => file.endsWith(".ts") || file.endsWith(".tsx"))
    .map((file) => ({ file, content: readFileSync(file, "utf8") }));

  it("locks exact MAGI Matisse color tokens and local-only typography", () => {
    for (const token of [
      "--bg: #000000;",
      "--amber: #FF7A00;",
      "--amber-hi: #FF9B1A;",
      "--amber-dim: #4D2800;",
      "--green: #26E86C;",
      "--green-tint: #05180C;",
      "--red: #E61919;",
      "--red-tint: #1E0303;",
      "--bone: #ECE7DA;",
      "--bone-hi: #F5F1E6;",
      "--muted: #8E8778;",
      "--hair: #2E2B25;",
      '--f-serif: "Hiragino Mincho ProN", "Times New Roman", Georgia, serif;',
      '--f-cond: "DIN Condensed", "Arial Narrow", "Helvetica Neue", sans-serif;',
      '--f-mono: "SF Mono", Menlo, Consolas, ui-monospace, monospace;'
    ]) {
      expect(css).toContain(token);
    }

    expect(css).not.toMatch(/fonts\.googleapis\.com|fonts\.gstatic\.com|@fontsource|https?:\/\//i);
    expect(indexHtml).not.toMatch(/fonts\.googleapis\.com|fonts\.gstatic\.com|https?:\/\//i);
  });

  it("enforces zero border-radius, zero box-shadow, zero rgba slop, and zero gradients", () => {
    expect(css).toContain("border-radius: 0;");
    expect(css).toContain("box-shadow: none;");

    const radiusMatches = [...css.matchAll(/border-radius\s*:\s*([^;]+);/gi)];
    expect(radiusMatches.length).toBeGreaterThan(0);
    for (const match of radiusMatches) {
      expect(match[1]?.trim()).toBe("0");
    }

    const shadowMatches = [...css.matchAll(/box-shadow\s*:\s*([^;]+);/gi)];
    expect(shadowMatches.length).toBeGreaterThan(0);
    for (const match of shadowMatches) {
      expect(match[1]?.trim()).toBe("none");
    }

    expect(css).not.toMatch(/rgba\s*\(/i);
    expect(css).not.toMatch(/linear-gradient|radial-gradient|conic-gradient/i);
    expect(css).not.toContain("cestus-scan-layer");
  });

  it("enforces compressed Matisse serif wrapping geometry and overflow-free 1440x900 partitions", () => {
    expect(css).toContain("transform: scaleX(0.76);");
    expect(css).toContain("width: 131.5789%;");
    expect(css).toContain("clip-path: polygon(6px 0, 100% 0, calc(100% - 6px) 100%, 0 100%);");
    expect(css).toContain("grid-template-columns: minmax(0, 1fr) 310px;");
    expect(css).toContain("grid-template-columns: minmax(0, 1fr) 460px;");
    expect(css).toContain("font-variant-numeric: tabular-nums;");
  });

  it("forbids dangerouslySetInnerHTML, storage persistence, and query-string bearer tokens across UI sources", () => {
    for (const { file, content } of uiSources) {
      expect(content, `${file} must not use dangerouslySetInnerHTML`).not.toContain("dangerouslySetInnerHTML");
      expect(content, `${file} must not place bearer tokens in query strings`).not.toMatch(/[?&](?:token|auth|bearer)=/i);
      expect(content, `${file} must not persist tokens in browser storage`).not.toMatch(/\b(?:localStorage|sessionStorage)\b/);
    }
  });
});
