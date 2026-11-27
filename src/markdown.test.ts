import { assert, test } from 'orca/testing'
import { clipMarkdown, cutInline, demoteHeadings, linkLabel, previewMarkdown, urlOfRef } from './markdown'

test('demoteHeadings turns headings into bold lines but leaves fenced code alone', () => {
  assert.equal(demoteHeadings('### MR 1 **done**\ntext'), '**MR 1 done**\ntext')
  assert.equal(demoteHeadings('# Title #\n###### six'), '**Title**\n**six**')
  assert.equal(demoteHeadings('```sh\n# a comment\n```\n## Real'), '```sh\n# a comment\n```\n**Real**')
  // Not headings: no space after the hashes, an empty heading, a closing `#` that is part of a word.
  assert.equal(demoteHeadings('#tag\n###'), '#tag\n###')
  assert.equal(demoteHeadings('## Learn C#'), '**Learn C#**')
})

test('previewMarkdown keeps short text and cuts long text on line boundaries', () => {
  assert.deepEqual(previewMarkdown('short', 600, 8), { text: 'short', clipped: false })
  const lines = Array.from({ length: 12 }, (_, i) => `- **item ${i}** [link](https://x.test/${i})`)
  const byLines = previewMarkdown(lines.join('\n'), 600, 8)
  assert.equal(byLines.clipped, true)
  assert.equal(byLines.text, lines.slice(0, 8).join('\n'))
  const byChars = previewMarkdown(lines.join('\n'), 100, 50)
  assert.equal(byChars.text, lines.slice(0, 2).join('\n'))
})

test('previewMarkdown closes a code fence it cut through', () => {
  const md = ['Intro', '```ts', 'const a = 1', 'const b = 2', 'const c = 3', '```', 'after'].join('\n')
  const { text, clipped } = previewMarkdown(md, 600, 4)
  assert.equal(clipped, true)
  assert.equal(text, ['Intro', '```ts', 'const a = 1', 'const b = 2', '```'].join('\n'))
})

test('cutInline backs off before an unclosed link, code span or bold', () => {
  assert.equal(cutInline('see [the merge request](https://x.test/very/long/path)', 20), 'see…')
  assert.equal(cutInline('run `npm run build --workspace`', 16), 'run…')
  assert.equal(cutInline('this is **really important** stuff', 18), 'this is…')
  assert.equal(cutInline('plain words that go on and on', 16), 'plain words that…')
})

test('a single long CJK line is cut inside the line without breaking Markdown', () => {
  const line = `两条独立交付分支将分别创建 MR 合入 **主干** 并完成定向验证${'，继续验证'.repeat(200)}`
  const { text, clipped } = previewMarkdown(line, 60, 8)
  assert.equal(clipped, true)
  assert.ok(text.endsWith('…'))
  assert.ok(text.length <= 61)
  assert.equal((text.match(/\*\*/g) ?? []).length % 2, 0)
})

test('clipMarkdown leaves short text alone and clips long text safely', () => {
  assert.equal(clipMarkdown(null, 10), null)
  assert.equal(clipMarkdown('short', 10), 'short')
  assert.equal(clipMarkdown('line one\nline two\nline three', 20), 'line one\nline two\n…')
})

test('linkLabel shortens merge requests, pull requests, issues and plain URLs', () => {
  assert.equal(linkLabel('https://git.example.test/team/demo-app/-/merge_requests/42'), 'demo-app !42')
  assert.equal(linkLabel('https://git.example.test/team/demo-app/merge_requests/7'), 'demo-app !7')
  assert.equal(linkLabel('https://github.example.test/org/repo/pull/12'), 'repo #12')
  assert.equal(linkLabel('https://github.example.test/org/repo/issues/3#note'), 'repo #3')
  assert.equal(linkLabel('https://docs.example.test/guide/setup'), 'docs.example.test/…/setup')
  assert.equal(linkLabel('https://docs.example.test/readme'), 'docs.example.test/readme')
  assert.equal(linkLabel('https://docs.example.test/'), 'docs.example.test')
  assert.equal(linkLabel('not a url'), 'not a url')
})

test('urlOfRef accepts only http(s) URLs', () => {
  assert.equal(urlOfRef('url:https://x.test/a'), 'https://x.test/a')
  assert.equal(urlOfRef('http://x.test'), 'http://x.test')
  assert.equal(urlOfRef('dispatch:ctx_1'), null)
  assert.equal(urlOfRef('url:javascript:alert(1)'), null)
  assert.equal(urlOfRef('https://x.test/a b'), null)
})
