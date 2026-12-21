// Only decorate failures owned by HTMLisp. User exceptions (even frozen
// ones) must keep their identity, message and stack.
export class RenderError extends Error {}
export class BindingError extends SyntaxError {}

export function frame(error: unknown, name: string, source?: string, offset = 0): never {
  if (error instanceof RenderError || error instanceof BindingError) {
    const lines = source?.slice(0, offset).split("\n");
    const position = lines ? ` at line ${lines.length}, column ${lines.at(-1)!.length + 1}` : "";
    error.message += `\n  in <${name}>${position}`;
  }
  throw error;
}
