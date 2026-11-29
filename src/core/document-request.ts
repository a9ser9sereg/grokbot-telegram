export function takeQuoted(input: string): { content: string; rest: string } | null {
  const open = input[0];
  if (open !== "«" && open !== '"') return null;
  const close = open === "«" ? "»" : open;
  let depth = 1;
  for (let i = 1; i < input.length; i += 1) {
    if (open !== close && input[i] === open) depth += 1;
    if (input[i] === close && --depth === 0) return { content: input.slice(1, i), rest: input.slice(i + 1).trim() };
  }
  return null;
}
