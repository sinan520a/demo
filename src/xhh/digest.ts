/** 日报 markdown 解析（preview / publish 共享，无副作用） */

export interface ParsedItem {
  num: number
  title: string
  paras: string[]
  images: { url: string; alt: string }[]
  sources: { name: string; url: string }[]
}

export interface ParsedSection {
  title: string
  items: ParsedItem[]
}

export interface ParsedDigest {
  mainTitle: string
  subtitle: string
  lead: string
  sections: ParsedSection[]
  closing: string
}

/** 行内 markdown 链接 */
const MD_LINK_RE = /\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g
/** 整行只由 markdown 链接（可选 来源： 前缀）组成 */
const LINK_LINE_RE = /^(?:来源[：:])?\s*(?:\[[^\]]*\]\([^)]+\)[\s、,，]*)+$/

export function parseDigest(md: string): ParsedDigest {
  const lines = md.split(/\r?\n/).map((l) => l.trimEnd())
  // 去 frontmatter
  let i = 0
  if (lines[0] === '---') {
    i = 1
    while (i < lines.length && lines[i] !== '---') i++
    i++
  }

  const digest: ParsedDigest = { mainTitle: '', subtitle: '', lead: '', sections: [], closing: '' }
  let curSection: ParsedSection | null = null
  let curItem: ParsedItem | null = null
  let inClosing = false

  const flushItem = () => {
    if (curItem && curSection) curSection.items.push(curItem)
    curItem = null
  }

  for (; i < lines.length; i++) {
    const l = lines[i].trim()
    if (!l) continue
    if (l === '---') {
      flushItem()
      inClosing = !inClosing && digest.sections.length > 0
      continue
    }
    // 主标题（容忍《ACG日报》/《ACG 日报》等写法）
    if (!digest.mainTitle && /《ACG\s*日报》/.test(l)) {
      digest.mainTitle = l
      continue
    }
    // 副标题（容忍有无 ** 包裹）
    const sub = /^(?:\*\*)?副标题[：:]\s*(.+?)(?:\*\*)?$/.exec(l)
    if (sub) {
      digest.subtitle = sub[1].trim()
      continue
    }
    // 分区标题（## 或 ###）
    const sec = /^#{2,3}\s+(.+)$/.exec(l)
    if (sec) {
      flushItem()
      curSection = { title: sec[1], items: [] }
      digest.sections.push(curSection)
      inClosing = false
      continue
    }
    // 条目标题：兼容 **N. 标题** 与 N. **标题** 两种写法
    const item = /^(?:\*\*(\d+)[\.、]\s*(.+?)\*\*|(\d+)[\.、]\s*\*\*(.+?)\*\*)$/.exec(l)
    if (item) {
      flushItem()
      curItem = {
        num: Number(item[1] ?? item[3]),
        title: (item[2] ?? item[4] ?? '').trim(),
        paras: [],
        images: [],
        sources: [],
      }
      continue
    }
    if (!curItem) {
      // 纯链接行不进正文
      if (LINK_LINE_RE.test(l)) continue
      const stripped = stripInlineLinks(l)
      if (!stripped) continue
      if (inClosing || digest.sections.length > 0) digest.closing += (digest.closing ? '\n' : '') + stripped
      else digest.lead += (digest.lead ? '\n' : '') + stripped
      continue
    }
    // 图片 ![alt](url)
    const img = /^!\[(.*?)\]\((https?:\/\/[^\s)]+)\)$/.exec(l)
    if (img) {
      curItem.images.push({ alt: img[1], url: img[2] })
      continue
    }
    // 来源行 / 纯链接行（可无 来源： 前缀）
    if (/^来源[：:]/.test(l) || LINK_LINE_RE.test(l)) {
      for (const m of l.matchAll(MD_LINK_RE)) {
        curItem.sources.push({ name: m[1], url: m[2] })
      }
      continue
    }
    const text = stripInlineLinks(l.replace(/来源[：:].*$/, '').trim())
    if (text) curItem.paras.push(text)
  }
  flushItem()
  return digest
}

export function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 段落文本中的行内 markdown 链接清除（保留文字、去掉 URL） */
function stripInlineLinks(s: string): string {
  return s.replace(/\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, '$1').replace(/\s{2,}/g, ' ').trim()
}

/** 日报 → 小黑盒文章 HTML（结构化排版：加粗条目标题/分区头/内联图片；不含来源链接与结尾总结） */
export function digestToArticleHtml(d: ParsedDigest): { html: string; imageUrls: string[] } {
  const imageUrls: string[] = []
  const parts: string[] = []

  if (d.subtitle) parts.push(`<p><b>${escHtml(d.subtitle)}</b></p>`)
  if (d.lead) parts.push(`<p>${escHtml(d.lead)}</p>`)

  for (const sec of d.sections) {
    parts.push(`<p><b>【${escHtml(sec.title)}】</b></p>`)
    for (const it of sec.items) {
      parts.push(`<p><b>${it.num}. ${escHtml(it.title)}</b></p>`)
      for (const p of it.paras) parts.push(`<p>${escHtml(p)}</p>`)
      for (const im of it.images) {
        imageUrls.push(im.url)
        parts.push(`<img src="__IMG_${imageUrls.length - 1}__" />`)
      }
    }
  }
  // 注意：结尾总结段（d.closing）按需求不进正文
  return { html: parts.join('\n'), imageUrls }
}

/** 日报纯文本（desc/字数统计用） */
export function digestPlainText(d: ParsedDigest): string {
  return (
    [d.subtitle, d.lead, d.closing].join('\n') +
    d.sections.flatMap((s) => s.items.flatMap((it) => [it.title, ...it.paras])).join('\n')
  )
}
