// Choosing generations by the words in their prompt, shared by the download and delete scripts.
//
//   --prompt lighthouse       only generations whose prompt contains the word "lighthouse"
//   --prompt "red barn"       a phrase: the words in this order
//   --prompt "lighthouse*"    * matches any letters, so this also finds "lighthouses"
//   --except storm            leave out generations whose prompt contains "storm"
//
// Matching ignores case and works on whole words, so "cat" doesn't match "catalog".
// Give --prompt or --except more than once to match any of several words.

const VALUE_OPTIONS = ["--prompt", "--except"];

// Splits the arguments into the prompt options and everything else.
// Accepts both "--prompt word" and "--prompt=word". Returns { prompts, excepts, rest, error }.
export function takePromptOptions(args) {
  const found = { "--prompt": [], "--except": [] };
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (!VALUE_OPTIONS.includes(flag)) { rest.push(arg); continue; }
    const value = inline ?? args[++i];
    if (value === undefined || value.startsWith("--") || !value.trim()) {
      return { error: `${flag} needs a word or phrase after it, e.g. ${flag} lighthouse` };
    }
    if (!/[\p{L}\p{N}]/u.test(value)) return { error: `${flag} "${value}" has no letters or numbers to match.` };
    found[flag].push(value.trim());
  }
  return { prompts: found["--prompt"], excepts: found["--except"], rest };
}

// One word or phrase as a regular expression: whole words, any case, any spacing between words.
function termRegex(term) {
  const body = term
    .split(/\s+/)
    .map((word) => word.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\p{L}\\p{N}]*"))
    .join("\\s+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])`, "iu");
}

// A test for a prompt: true when it contains one of `prompts` (or there are none) and none of `excepts`.
export function promptMatcher(prompts = [], excepts = []) {
  const want = prompts.map(termRegex);
  const avoid = excepts.map(termRegex);
  return (prompt) => {
    const text = prompt ?? "";
    if (want.length && !want.some((re) => re.test(text))) return false;
    return !avoid.some((re) => re.test(text));
  };
}

// A short description of the filter for the scripts' output, or "" when there isn't one.
export function describeFilter(prompts = [], excepts = []) {
  const quote = (list) => list.map((t) => `"${t}"`).join(" or ");
  const parts = [];
  if (prompts.length) parts.push(`prompt contains ${quote(prompts)}`);
  if (excepts.length) parts.push(`not ${quote(excepts)}`);
  return parts.join(", ");
}
