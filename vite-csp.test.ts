// @vitest-environment node
import { describe, expect, it } from "vitest";
import { contentSecurityPolicy } from "./vite-csp.ts";

describe("contentSecurityPolicy", () => {
  it("runs only after the production HTML transforms", () => {
    const plugin = contentSecurityPolicy();
    expect(plugin.apply).toBe("build");
    expect(plugin.transformIndexHtml.order).toBe("post");
  });

  it("hashes inline script text and inserts the policy before the first script", async () => {
    const html = [
      "<!doctype html>",
      "<html><head>",
      '<meta charset="UTF-8" />',
      '<script type="module" src="/assets/index.js">ignored()</script>',
      '<script data-note="src=ignored >">\n  console.log("hello");\n</script>',
      "<!-- <script>ignored()</script> -->",
      "</head><body><script>\r\nsecond();\r\n</script></body></html>",
    ].join("\n");
    const result = await contentSecurityPolicy().transformIndexHtml.handler(html);
    const meta = result.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)" \/>/);

    expect(meta?.[1]).toBe([
      "script-src 'self' 'wasm-unsafe-eval' 'sha256-ka5g2oyF2oSmCCnXnZfWkYL7GvK4jZdzKUxnLzPdJQw=' 'sha256-kEooyvmikRN4V7YO1DmYk+znqjB4cvgI+Tg3Xx3Espo='",
      "object-src 'none'",
      "base-uri 'none'",
      "worker-src 'self' blob:",
    ].join("; "));
    expect(meta?.[1]).not.toMatch(/'unsafe-(?:inline|eval)'/);
    expect(result).toContain(`<meta charset="UTF-8" />\n    ${meta?.[0]}\n<script type="module"`);
    expect(result.replace(`\n    ${meta?.[0]}`, "")).toBe(html);
  });

  it("inserts at the start of the head when there is no leading charset", async () => {
    const result = await contentSecurityPolicy().transformIndexHtml.handler(
      "<!doctype html><html><head><script src='/entry.js'></script></head></html>",
    );
    expect(result).toMatch(/<head>\s*<meta http-equiv="Content-Security-Policy"[^>]*><script /);
    expect(result).not.toContain("sha256-");
  });
});
