// Global identity of a work item. Inside the tables an item is still (repo, issue), where the
// issue is the tracker's own id; this is how it is named across repos: a display id for people,
// and a stored, unique slug for branch names, CLI arguments and file names. The slug is stored,
// never parsed back, since `a-b/c#1` and `a/b-c#1` would both read as `a-b-c-1`.

export type IdentitySource = "github" | "jira" | "local";

/** Deepest nesting of parent links followed, so that a bad link cannot loop. GitHub allows eight levels. */
export const MAX_DEPTH = 8;

const LOCAL_KEY = /^L([1-9]\d*)$/;

/** The id as written for people everywhere: `owner/repo#123`, `PROJ-123`, `local-3`. */
export function displayId(source: IdentitySource, repo: string, id: string): string {
  if (source === "github") return `${repo}#${id}`;
  if (source === "local") {
    const found = LOCAL_KEY.exec(id);
    return found ? `local-${found[1]}` : id;
  }
  return id;
}

/** The slug an item gets when nothing else has it: lower case, anything but letters, digits and `-` is `-`. */
export function baseSlug(source: IdentitySource, repo: string, id: string): string {
  if (source === "jira") return id;
  const text = source === "local" ? displayId(source, repo, id) : `${repo}-${id}`;
  return text.toLowerCase().replace(/[^a-z0-9-]/g, "-");
}

/** A short, stable suffix, to tell apart two items whose slugs would be the same. */
export function shortHash(text: string): string {
  let hash = 0x811c9dc5;
  for (const char of text) {
    hash ^= char.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36).padStart(4, "0").slice(0, 6);
}

/** The slug for the item, with a hash of its identity appended when `taken` says the plain one is. */
export function uniqueSlug(
  source: IdentitySource,
  repo: string,
  id: string,
  taken: (slug: string) => boolean,
): string {
  const base = baseSlug(source, repo, id);
  if (!taken(base)) return base;
  const hashed = `${base}-${shortHash(`${source}:${repo.toLowerCase()}#${id}`)}`;
  for (let n = 2, slug = hashed; ; slug = `${hashed}-${n++}`) if (!taken(slug)) return slug;
}

/** A GitHub display id, `owner/repo#123`, as repo and number; null for any other text. */
export function parseGithubDisplay(value: string): { repo: string; id: string } | null {
  const found = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/.exec(value.trim());
  return found ? { repo: found[1]!, id: found[2]! } : null;
}

/** Whether the text names a slug or a display id rather than a bare number or key of the caller's repo. */
export const looksQualified = (value: string): boolean => parseGithubDisplay(value) !== null || /^local-\d+$/i.test(value.trim());
