export function hasNoindexRobotsMeta(html: string) {
  return [...html.matchAll(/<meta\b[^>]*>/gi)].some(([tag]) =>
    getHtmlAttribute(tag, "name")?.toLowerCase() === "robots" &&
    getHtmlAttribute(tag, "content")?.toLowerCase().includes("noindex")
  );
}

function getHtmlAttribute(tag: string, name: string) {
  return tag.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, "i"))?.[1];
}
