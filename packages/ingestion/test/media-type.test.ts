import { describe, expect, it } from "vitest";
import { ingestionMediaTypeForPath } from "../src/media-type.js";

describe("ingestionMediaTypeForPath", () => {
  it.each([
    ["record.json", "application/json"],
    ["notes.md", "text/markdown"],
    ["notes.markdown", "text/markdown"],
    ["record.yaml", "application/yaml"],
    ["record.yml", "application/yaml"],
    ["rows.csv", "text/csv"],
    ["notes.txt", "text/plain"],
    ["page.html", "text/html"],
    ["page.htm", "text/html"],
    ["source.pdf", "application/pdf"],
    ["rates.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ["scan.png", "image/png"],
    ["scan.jpg", "image/jpeg"],
    ["scan.jpeg", "image/jpeg"],
    ["scan.webp", "image/webp"],
    ["scan.tif", "image/tiff"],
    ["scan.tiff", "image/tiff"],
    ["opaque.bin", "application/octet-stream"]
  ])("classifies %s as %s", (sourcePath, expectedMediaType) => {
    expect(ingestionMediaTypeForPath(sourcePath)).toBe(expectedMediaType);
  });
});
