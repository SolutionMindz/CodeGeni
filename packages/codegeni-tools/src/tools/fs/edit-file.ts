import fs from "node:fs/promises";
import { z } from "zod";
import { ToolDefinition, ToolError } from "../../base";
import { resolveWorkspacePath } from "../../utils/path";
import { atomicWrite } from "../../utils/fs";

const inputSchema = z.object({
  path: z.string().min(1),
  oldText: z.string().min(1),
  newText: z.string(),
  replaceAll: z.boolean().default(false)
});

const outputSchema = z.object({
  path: z.string(),
  replacements: z.number().int().nonnegative()
});

/**
 * Exact find-and-replace edit. Safer than rewriting a whole file with
 * write_file, especially for smaller local models.
 */
export const editFileTool: ToolDefinition<typeof inputSchema, typeof outputSchema> = {
  name: "edit_file",
  description: "Replace an exact snippet of text in a workspace file",
  permissions: ["write_fs"],
  inputSchema,
  outputSchema,
  async execute(input, context) {
    const targetPath = resolveWorkspacePath(context.workspaceRoot, input.path);
    const original = await fs.readFile(targetPath, "utf-8");
    const count = original.split(input.oldText).length - 1;
    if (count === 0) {
      throw new ToolError(
        "EDIT_NO_MATCH",
        `oldText was not found in ${input.path}. Read the file again and copy the text exactly, including whitespace.`
      );
    }
    if (count > 1 && !input.replaceAll) {
      throw new ToolError(
        "EDIT_AMBIGUOUS",
        `oldText occurs ${count} times in ${input.path}. Include more surrounding lines so it is unique, or set replaceAll.`
      );
    }
    const updated = input.replaceAll
      ? original.split(input.oldText).join(input.newText)
      : original.replace(input.oldText, () => input.newText);
    await atomicWrite(targetPath, updated);
    return { path: input.path, replacements: input.replaceAll ? count : 1 };
  }
};
