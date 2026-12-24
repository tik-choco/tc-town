import { createHash } from "node:crypto";
import { Window } from "happy-dom";
import type { Plugin } from "vite";

// The production template has an explicit head. Keep a leading charset first.
const headStart = /^(?:\s|<!--[\s\S]*?-->|<!doctype[^>]*>|<html(?:\s[^>]*)?>)*<head(?:\s[^>]*)?>(?:\s*<meta\s+charset\s*=[^>]+>)?/i;

async function insertPolicy(html: string): Promise<string> {
  const head = headStart.exec(html);
  if (!head) throw new Error("CSP requires an explicit <head> in the HTML template");

  const window = new Window({ settings: {
    disableJavaScriptEvaluation: true,
    disableJavaScriptFileLoading: true,
    disableCSSFileLoading: true,
    disableIframePageLoading: true,
  } });
  try {
    // Browsers normalize HTML line endings before hashing script text.
    const document = new window.DOMParser().parseFromString(html.replace(/\r\n?/g, "\n"), "text/html");
    const hashes = new Set(Array.from(document.querySelectorAll("script:not([src])"), (script) => {
      const hash = createHash("sha256").update(script.textContent).digest("base64");
      return `'sha256-${hash}'`;
    }));
    const policy = [
      ["script-src", "'self'", "'wasm-unsafe-eval'", ...hashes].join(" "),
      "object-src 'none'",
      "base-uri 'none'",
      // Newer mistlib versions may hash storage blocks in a blob worker.
      "worker-src 'self' blob:",
    ].join("; ");
    const meta = `<meta http-equiv="Content-Security-Policy" content="${policy}" />`;
    return `${head[0]}\n    ${meta}${html.slice(head[0].length)}`;
  } finally {
    await window.happyDOM.close();
  }
}

export function contentSecurityPolicy() {
  return {
    name: "tc-town:csp",
    apply: "build",
    enforce: "post",
    transformIndexHtml: { order: "post", handler: insertPolicy },
  } satisfies Plugin;
}
