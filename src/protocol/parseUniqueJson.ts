/** Parse JSON while rejecting repeated keys instead of silently replacing values. */
export function parseUniqueJson(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  // An already-valid JSON string followed by a colon is an object key.
  const objects: Set<string>[] = [];
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/gs)) {
    const token = match[0];
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (token.endsWith(":")) {
      const key: string = JSON.parse(token.slice(0, -1));
      const keys = objects.at(-1)!;
      if (keys.has(key)) throw new SyntaxError("Duplicate JSON key");
      keys.add(key);
    }
  }
  return parsed;
}
