import { escHtml } from './digest.ts'

/**
 * 任意 markdown → 小黑盒文章 HTML。
 * 支持：#/##/### 标题、**粗体**、![图](url)（收集为占位符，发布时替换 CDN）、
 * 行内链接（保留文字去 URL）、段落、引用（转普通段）、分隔线（忽略）。
 */

export interface GenericArticle {
  title: string
  /** 图片占位符 __IMG_n__，与 imageUrls 下标对应 */
  html: string
  imageUrls: string[]
}

function stripFrontmatter(md: string): { body: string; title?: string } {
  const m = md.match(/^---\n([\s\S]*?)\n---\n/)
  if (!m) return { body: md }
  const titleMatch = /^title:\s*(.+)$/m.exec(m[1])
  return { body: md.slice(m[0].length), title: titleMatch?.[1]?.trim() }
}

/** 行内格式：粗体保留，链接去 URL 留文字，代码标记去掉 */
function inline(s: string): string {
  return escHtml(s
    .replace(/\[([^\]]*)\]\((https?:\/\/[^)]+)\)/g, '$1'))
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/`([^`]+)`/g, '$1')
}

export function mdToArticleHtml(md: string, fallbackTitle?: string): GenericArticle {
  const { body, title: fmTitle } = stripFrontmatter(md)
  const lines = body.split(/\r?\n/)
  const imageUrls: string[] = []
  const parts: string[] = []
  let para: string[] = []
  let title = fmTitle ?? fallbackTitle ?? ''

  const flushPara = () => {
    if (para.length > 0) {
      parts.push(`<p>${inline(para.join(' '))}</p>`)
      para = []
    }
  }

  for (const raw of lines) {
    const l = raw.trim()
    if (!l) {
      flushPara()
      continue
    }
    // 分隔线
    if (/^(-{3,}|_{3,}|\*{3,})$/.test(l)) {
      flushPara()
      continue
    }
    // 一级标题 → 文章标题（首个）
    const h1 = /^#\s+(.+)$/.exec(l)
    if (h1) {
      if (!title) title = h1[1].replace(/[*#]/g, '').trim()
      else {
        flushPara()
        parts.push(`<p><b>${inline(h1[1])}</b></p>`)
      }
      continue
    }
    // 二三级标题 → 板块加粗行
    const h23 = /^#{2,3}\s+(.+)$/.exec(l)
    if (h23) {
      flushPara()
      parts.push(`<p><b>【${inline(h23[1].replace(/\*\*/g, ''))}】</b></p>`)
      continue
    }
    // 图片
    const img = /^!\[[^\]]*\]\((https?:\/\/[^)]+)\)$/.exec(l)
    if (img) {
      flushPara()
      imageUrls.push(img[1])
      parts.push(`<img src="__IMG_${imageUrls.length - 1}__" />`)
      continue
    }
    // 引用 > 转普通段
    const quote = /^>\s?(.*)$/.exec(l)
    if (quote) {
      flushPara()
      if (quote[1]) parts.push(`<p>${inline(quote[1])}</p>`)
      continue
    }
    para.push(l)
  }
  flushPara()

  if (!title) {
    const firstText = parts.find((p) => p.startsWith('<p>')) ?? ''
    title = firstText.replace(/<[^>]+>/g, '').slice(0, 25) || '未命名文章'
  }
  return { title: title.slice(0, 30), html: parts.join('\n'), imageUrls }
}
