const field = (input: unknown, key: string): string | null => {
  if (typeof input !== "object" || input === null) return null;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : null;
};

/** One line for a tool row's header; unknown tools fall back to their name. */
export const toolSummary = (name: string, input: unknown): string => {
  switch (name) {
    case "Bash": {
      const command = field(input, "command");
      return command === null ? name : `Ran \`${command}\``;
    }
    case "Edit":
    case "MultiEdit": {
      const path = field(input, "file_path");
      return path === null ? name : `Edited ${path}`;
    }
    case "Write": {
      const path = field(input, "file_path");
      return path === null ? name : `Wrote ${path}`;
    }
    case "Read": {
      const path = field(input, "file_path");
      return path === null ? name : `Read ${path}`;
    }
    default:
      return name;
  }
};
