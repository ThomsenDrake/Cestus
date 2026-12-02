const readableTextMediaTypes = new Set([
  "application/json", "application/yaml", "text/csv", "text/html", "text/markdown", "text/plain"
]);

export function isReadableIngestionTextMediaType(mediaType: string | undefined): boolean {
  return readableTextMediaTypes.has(mediaType?.split(";")[0]?.trim().toLowerCase() ?? "");
}

export function ingestionMediaTypeForPath(sourcePath: string): string {
  const lowerPath = sourcePath.toLowerCase();

  if (lowerPath.endsWith(".json")) {
    return "application/json";
  }
  if (lowerPath.endsWith(".md") || lowerPath.endsWith(".markdown")) {
    return "text/markdown";
  }
  if (lowerPath.endsWith(".yaml") || lowerPath.endsWith(".yml")) {
    return "application/yaml";
  }
  if (lowerPath.endsWith(".csv")) {
    return "text/csv";
  }
  if (lowerPath.endsWith(".txt")) {
    return "text/plain";
  }
  if (lowerPath.endsWith(".html") || lowerPath.endsWith(".htm")) {
    return "text/html";
  }
  if (lowerPath.endsWith(".pdf")) {
    return "application/pdf";
  }
  if (lowerPath.endsWith(".xlsx")) {
    return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  }
  if (lowerPath.endsWith(".png")) {
    return "image/png";
  }
  if (lowerPath.endsWith(".jpg") || lowerPath.endsWith(".jpeg")) {
    return "image/jpeg";
  }
  if (lowerPath.endsWith(".webp")) {
    return "image/webp";
  }
  if (lowerPath.endsWith(".tif") || lowerPath.endsWith(".tiff")) {
    return "image/tiff";
  }

  return "application/octet-stream";
}
