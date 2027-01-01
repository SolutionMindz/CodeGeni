import type { ToolSpec } from "../llm/client";

/**
 * Tool definitions shown to the model. Names match the @codegeni/tools
 * registry; schemas are hand-written so descriptions can guide the model.
 */
export interface EshiToolSpec extends ToolSpec {
  /** true when the tool changes files or runs commands */
  mutating: boolean;
}

function tool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
  mutating = false
): EshiToolSpec {
  return {
    type: "function",
    mutating,
    function: { name, description, parameters: { type: "object", properties, required } }
  };
}

const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });
const bool = (description: string) => ({ type: "boolean", description });

export const ESHI_TOOLS: EshiToolSpec[] = [
  tool(
    "list_directory",
    "List files and folders in a workspace directory (path relative to the workspace root).",
    { path: str("Directory path, e.g. '.' or 'src'") },
    []
  ),
  tool(
    "search_files",
    "Find files by glob pattern, optionally only those whose content matches a regex. Returns paths and a matching line preview.",
    {
      pattern: str("Glob, e.g. '**/*.ts' or 'src/**/*.py'"),
      contentRegex: str("Optional regex to match inside files, e.g. 'class\\s+User'"),
      maxResults: int("Max results (default 50)")
    },
    ["pattern"]
  ),
  tool(
    "read_file",
    "Read a text file. For large files pass startLine/endLine (1-based, inclusive) to read a slice.",
    {
      path: str("File path relative to the workspace root"),
      startLine: int("First line to read (optional)"),
      endLine: int("Last line to read (optional)")
    },
    ["path"]
  ),
  tool(
    "find_symbol",
    "Find function/class definitions matching a name inside one source file.",
    { file: str("File path"), query: str("Symbol name or part of it") },
    ["file", "query"]
  ),
  tool(
    "git_status",
    "Show changed/untracked files in the git working tree.",
    {},
    []
  ),
  tool(
    "git_diff",
    "Show the git diff of the working tree, optionally for one path.",
    { path: str("Optional file path"), staged: bool("Show staged changes instead") },
    []
  ),
  tool(
    "codegeni_scan",
    "Run CodeGeni static analysis (flake8/pylint/bandit/radon/AST rules) on a path and return diagnostics.",
    { path: str("Path to scan, default '.'") },
    []
  ),
  tool(
    "edit_file",
    "Edit a file by replacing an exact snippet. oldText must match the file exactly (copy it from read_file output, including indentation) and be unique unless replaceAll is true. Prefer this over write_file for changes to existing files.",
    {
      path: str("File path"),
      oldText: str("Exact existing text to replace"),
      newText: str("Replacement text"),
      replaceAll: bool("Replace every occurrence")
    },
    ["path", "oldText", "newText"],
    true
  ),
  tool(
    "write_file",
    "Create a new file, or overwrite a file completely with the given content.",
    { path: str("File path"), content: str("Full file content") },
    ["path", "content"],
    true
  ),
  tool(
    "run_shell",
    "Run a shell command in the workspace root (tests, builds, linters, grep...). Returns stdout, stderr, and exit code. Do not use for interactive programs or long-running servers.",
    {
      command: str("Command line, run with /bin/sh -c"),
      timeoutMs: int("Timeout in ms (default 60000, max 120000)")
    },
    ["command"],
    true
  )
];

export function eshiToolsFor(mode: "auto" | "manual"): EshiToolSpec[] {
  return mode === "manual" ? ESHI_TOOLS.filter((t) => !t.mutating) : ESHI_TOOLS;
}
