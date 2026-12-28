// @vitest-environment node
import { expect, it, vi } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
import { marked } from "marked";
import { preprocessMobileMarkdown } from "./preprocess";
import { splitMarkdown } from "./split-markdown";
import { RenderCache } from "./render-cache";
import { cachedHighlight, highlight } from "./shiki";

vi.mock("mdast-util-from-markdown", async (original) => {
  const parser = await original<typeof import("mdast-util-from-markdown")>();
  return { fromMarkdown: vi.fn(parser.fromMarkdown) };
});
const tokenize = vi.hoisted(() => vi.fn(() => [[{ content: "code" }]]));
vi.mock("@shikijs/core", () => ({
  createHighlighterCore: async () => ({ codeToTokensBase: tokenize }),
}));
vi.mock("react-native-shiki-engine", () => ({
  createNativeEngine: vi.fn(), isNativeEngineAvailable: () => true,
}));

it("parses and lexes a fenced comment once across 100 cell mounts", () => {
  const lexer = vi.spyOn(marked, "lexer");
  const source = "Before<br/>\n\n```ts\nconst ok = n < 1;\n```\n\nAfter";
  for (let i = 0; i < 100; i++) {
    const parts = splitMarkdown(preprocessMobileMarkdown(source));
    expect(parts[1]).toEqual({ type: "code", lang: "ts", code: "const ok = n < 1;" });
  }
  expect(fromMarkdown).toHaveBeenCalledOnce();
  expect(lexer).toHaveBeenCalledOnce();
  lexer.mockRestore();
});

it("reuses highlighter results only for the same source, grammar and theme", async () => {
  const first = await highlight("code", "typescript", "github-light");
  expect(cachedHighlight("code", "typescript", "github-light")).toBe(first);
  expect(await highlight("code", "typescript", "github-light")).toBe(first);
  expect(tokenize).toHaveBeenCalledOnce();
  expect(cachedHighlight("code", "javascript", "github-light")).toBeUndefined();
  expect(cachedHighlight("code", "typescript", "github-dark")).toBeUndefined();
  expect(cachedHighlight("edit", "typescript", "github-light")).toBeUndefined();
});

it("bounds retained input and evicts the least recently read entries", () => {
  const cache = new RenderCache<number>(2, 5);
  cache.set("a", 1);
  cache.set("bb", 2);
  expect(cache.get("a")).toBe(1);
  cache.set("c", 3);
  expect(cache.get("bb")).toBeUndefined();
  cache.set("dddd", 4);
  expect(cache.get("a")).toBeUndefined();
  cache.set("oversize", 5);
  expect(cache.get("oversize")).toBeUndefined();
  expect(cache.get("c")).toBe(3);
  expect(cache.get("dddd")).toBe(4);
});
