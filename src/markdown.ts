// Pure string helpers around Orca's own <Markdown> component, shared by the panel, the worker's
// CLI parsing and tests. Orca renders and sanitizes the Markdown; these only shape the source
// (heading size, safe previews) and label links. No imports, no globals beyond String/RegExp.

const FENCE = /^\s{0,3}(```|~~~)/

/** `#`…`######` headings become a bold line, so a comment's "### MR 1" does not render as a
 *  document heading inside a small bubble. Lines inside fenced code are left alone. */
export function demoteHeadings(md: string): string {
  let fence = false
  return md
    .split('\n')
    .map((line) => {
      if (FENCE.test(line)) fence = !fence
      if (fence) return line
      const m = /^\s{0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(line)
      const text = m?.[1]?.replace(/\*\*/g, '').trim()
      return text ? `**${text}**` : line
    })
    .join('\n')
}

/**
 * A preview of at most `maxChars` characters and `maxLines` lines, cut on a line boundary so no
 * link, code span or bold is split; an open code fence is closed. A first line longer than the
 * whole budget (CJK text without breaks) is cut inside the line by `cutInline`.
 */
export function previewMarkdown(md: string, maxChars = 600, maxLines = 8): { text: string; clipped: boolean } {
  const lines = md.split('\n')
  if (md.length <= maxChars && lines.length <= maxLines) return { text: md, clipped: false }
  const out: string[] = []
  let length = 0
  let fence = false
  for (const line of lines) {
    if (out.length >= maxLines || length + line.length > maxChars) {
      if (out.length === 0) out.push(cutInline(line, maxChars))
      break
    }
    out.push(line)
    length += line.length + 1
    if (FENCE.test(line)) fence = !fence
  }
  if (fence) out.push('```')
  return { text: out.join('\n').trimEnd(), clipped: true }
}

/** Cuts one line to about `max` characters (at a word break when one is near), backing off to
 *  before an unclosed `[`, `` ` `` or `**`, and ends it with `…`. */
export function cutInline(line: string, max: number): string {
  let s = line.slice(0, max)
  // Mid-word: step back to the last word break, when there is one near the end.
  const space = /\S/.test(line.charAt(max)) ? s.search(/\s\S*$/) : -1
  if (space > max * 0.6) s = s.slice(0, space)
  const bracket = s.lastIndexOf('[')
  if (bracket > s.lastIndexOf(')')) s = s.slice(0, bracket)
  if ((s.match(/`/g) ?? []).length % 2 === 1) s = s.slice(0, s.lastIndexOf('`'))
  if ((s.match(/\*\*/g) ?? []).length % 2 === 1) s = s.slice(0, s.lastIndexOf('**'))
  return `${s.trimEnd()}…`
}

/** Clips Markdown to `max` characters without breaking it; marks a cut with a trailing `…`. */
export function clipMarkdown(md: string | null, max: number): string | null {
  if (md === null || md.length <= max) return md
  const { text } = previewMarkdown(md, max - 2, Number.MAX_SAFE_INTEGER)
  return text.endsWith('…') ? text : `${text}\n…`
}

const HTTP_URL = /^https?:\/\/([^/?#\s]+)([^?#\s]*)/i

/** The http(s) URL a link ref names (`url:https://…` or a bare URL), or null. */
export function urlOfRef(ref: string): string | null {
  const url = ref.replace(/^url:/i, '').trim()
  return HTTP_URL.test(url) && !/\s/.test(url) && url.length <= 2048 ? url : null
}

const CHANGE_PATH = /^(merge_requests|pull|pulls|issues)$/

/**
 * A short label for a URL: GitLab `…/<repo>/-/merge_requests/42` → `<repo> !42`, GitHub
 * `…/<repo>/pull/7` or `/issues/7` → `<repo> #7`, otherwise `host/…/<last segment>`.
 */
export function linkLabel(url: string): string {
  const m = HTTP_URL.exec(url)
  if (!m) return url
  const host = m[1] as string
  const parts = (m[2] ?? '').split('/').filter(Boolean)
  const at = parts.findIndex((p, i) => i > 0 && CHANGE_PATH.test(p) && /^\d+$/.test(parts[i + 1] ?? ''))
  if (at > 0) {
    const repo = parts.slice(0, at).filter((p) => p !== '-').pop() ?? host
    return `${repo} ${parts[at] === 'merge_requests' ? '!' : '#'}${parts[at + 1]}`
  }
  const last = parts[parts.length - 1]
  if (!last) return host
  const tail = last.length > 40 ? `${last.slice(0, 39)}…` : last
  return parts.length === 1 ? `${host}/${tail}` : `${host}/…/${tail}`
}
