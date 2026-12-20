// [name, icon label, colour (mostly GitHub Linguist), extensions or exact file names]
const types = [
  ["JavaScript", "JS", "#f1e05a", ".js", ".mjs", ".cjs", ".jsx"],
  ["TypeScript", "TS", "#3178c6", ".ts", ".mts", ".cts", ".tsx"],
  ["Python", "PY", "#3572a5", ".py", ".pyi"],
  ["Markdown", "MD", "#083fa1", ".md", ".markdown", ".mdx"],
  ["JSON", "{}", "#cb8a00", ".json", ".jsonc", ".json5"],
  ["YAML", "YML", "#cb171e", ".yaml", ".yml"],
  ["TOML", "TML", "#9c4221", ".toml"],
  ["CSS", "CSS", "#563d7c", ".css", ".scss", ".sass", ".less"],
  ["HTML", "<>", "#e34c26", ".html", ".htm"],
  ["XML", "XML", "#0060ac", ".xml", ".svg"],
  ["Shell", "SH", "#89e051", ".sh", ".bash", ".zsh", ".fish"],
  ["Go", "GO", "#00add8", ".go"],
  ["Rust", "RS", "#dea584", ".rs"],
  ["Java", "JV", "#b07219", ".java"],
  ["Kotlin", "KT", "#a97bff", ".kt", ".kts"],
  ["C", "C", "#555555", ".c", ".h"],
  ["C++", "C++", "#f34b7d", ".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx"],
  ["C#", "C#", "#178600", ".cs"],
  ["Ruby", "RB", "#701516", ".rb"],
  ["PHP", "PHP", "#4f5d95", ".php"],
  ["Lua", "LUA", "#000080", ".lua"],
  ["Swift", "SW", "#f05138", ".swift"],
  ["Scala", "SC", "#c22d40", ".scala"],
  ["SQL", "SQL", "#e38c00", ".sql"],
  ["Terraform", "TF", "#7b42bc", ".tf", ".tfvars"],
  ["Bicep", "BCP", "#519aba", ".bicep"],
  ["Config", "CFG", "#6e7781", ".ini", ".cfg", ".conf", ".properties", ".env"],
  ["Text", "TXT", "#6e7781", ".txt"],
  ["Dockerfile", "DK", "#384d54", "Dockerfile", "Containerfile"],
  ["Makefile", "MK", "#427819", "Makefile", "GNUmakefile"],
];
const byName = new Map();
for (const [name, label, color, ...matches] of types) {
  for (const match of matches) byName.set(match.toLowerCase(), { name, label, color });
}

const textColor = (color) => {
  const [r, g, b] = [1, 3, 5].map((index) => parseInt(color.slice(index, index + 2), 16));
  return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? "#1f2328" : "#fff";
};

export function fileType(path) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot).toLowerCase() : "";
  const known = byName.get(name.toLowerCase()) ?? byName.get(extension);
  const type = known ?? (extension
    ? { name: extension, label: extension.slice(1, 4).toUpperCase(), color: "#6e7781" }
    : { name: "No extension", label: "·", color: "#6e7781" });
  return { ...type, textColor: textColor(type.color) };
}
