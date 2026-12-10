import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseDigest, escHtml as esc, type ParsedDigest } from '../src/xhh/digest.ts'

/**
 * 日报 markdown → 小黑盒 App 风格预览页
 * 模拟小黑盒文章页（link_tag=11）的真实排版：
 * - 手机框 + 顶栏 + 作者卡片 + 关注按钮
 * - 短导语 + 分区（模拟社区话题分区）+ 图文条目
 * - 话题标签 chip、来源小链接、底部互动栏
 * - [cube_XX] 表情码渲染为表情 chip（小黑盒原生表情格式）
 */


/** 渲染正文：[cube_XX] 表情 chip + 普通文本 */
function renderText(s: string): string {
  const parts: string[] = []
  let last = 0
  for (const m of s.matchAll(/\[cube_[^\]]+\]/g)) {
    const idx = m.index ?? 0
    if (idx > last) parts.push(esc(s.slice(last, idx)))
    const name = m[0].slice(6, -1)
    parts.push(`<span class="emote" title="${esc(m[0])}">😄${esc(name)}</span>`)
    last = idx + m[0].length
  }
  if (last < s.length) parts.push(esc(s.slice(last)))
  return parts.join('')
}

function renderHtml(d: ParsedDigest, date: string, issue: number): string {
  const sections = d.sections
    .map(
      (sec) => `
    <div class="section">
      <div class="section-head"><span class="section-bar"></span>${esc(sec.title)}</div>
      ${sec.items
        .map(
          (it) => `
      <div class="news">
        <div class="news-title"><span class="num">${it.num}</span>${esc(it.title)}</div>
        ${it.paras.map((p) => `<p class="news-text">${renderText(p)}</p>`).join('')}
        ${it.images
          .map(
            (im) =>
              `<figure><img src="${esc(im.url)}" alt="${esc(im.alt)}" loading="lazy" onerror="this.parentNode.classList.add('imgerr');this.alt='图片加载失败（外链防盗链时需转存小黑盒图床）'"></figure>`,
          )
          .join('')}
        ${
          it.sources.length
            ? `<div class="src">${it.sources.map((s) => `<a href="${esc(s.url)}" target="_blank">${esc(s.name)}</a>`).join('<i>·</i>')}</div>`
            : ''
        }
      </div>`,
        )
        .join('')}
    </div>`,
    )
    .join('')

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>小黑盒预览 · ${esc(d.mainTitle)}</title>
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body {
    background:#2b2d35;
    font-family:"PingFang SC","Microsoft YaHei","Segoe UI",sans-serif;
    display:flex; justify-content:center; padding:32px 12px 80px;
  }
  .phone {
    width:100%; max-width:414px;
    background:#f4f5f7;
    border-radius:36px; overflow:hidden;
    box-shadow:0 24px 80px rgba(0,0,0,.55);
    border:8px solid #17181d;
  }
  .statusbar {
    background:#ffffff;
    padding:10px 22px 6px;
    display:flex; justify-content:space-between;
    font-size:12px; font-weight:600; color:#111;
  }
  .appbar {
    background:#ffffff;
    padding:10px 16px 12px;
    display:flex; align-items:center; gap:10px;
    border-bottom:1px solid #ececf0;
    position:sticky; top:0; z-index:5;
  }
  .appbar .back { font-size:20px; color:#333; }
  .appbar .title { font-size:16px; font-weight:600; color:#222; flex:1; }
  .appbar .more { color:#333; font-size:18px; letter-spacing:2px; }

  .post { padding:16px; }
  .author {
    display:flex; align-items:center; gap:10px;
    margin-bottom:14px;
  }
  .author .avatar {
    width:40px; height:40px; border-radius:50%;
    background:linear-gradient(135deg,#ff9d4d,#ff7e26);
    display:flex; align-items:center; justify-content:center;
    color:#fff; font-weight:700; font-size:15px;
  }
  .author .info { flex:1; }
  .author .name { font-size:15px; font-weight:600; color:#222; }
  .author .name .lv {
    display:inline-block; margin-left:6px;
    background:#fff1e6; color:#ff7e26; border:1px solid #ffd4b0;
    font-size:10px; font-weight:700; border-radius:4px; padding:0 4px;
    vertical-align:1px;
  }
  .author .meta { font-size:12px; color:#9b9ba3; margin-top:2px; }
  .follow {
    background:#ff7e26; color:#fff;
    font-size:13px; font-weight:600;
    border:none; border-radius:15px; padding:5px 16px;
  }

  .community {
    display:flex; gap:8px; margin-bottom:12px; flex-wrap:wrap;
  }
  .community .chip {
    background:#fff1e6; color:#ff7e26;
    font-size:12.5px; font-weight:500;
    border-radius:6px; padding:3px 10px;
  }

  .post-title {
    font-size:20px; font-weight:700; color:#17181d;
    line-height:1.4; margin-bottom:6px;
  }
  .post-subtitle {
    font-size:14.5px; color:#ff7e26; font-weight:600;
    margin-bottom:12px; line-height:1.5;
  }
  .lead {
    background:#ffffff; border-radius:10px;
    padding:14px 16px; margin-bottom:16px;
    font-size:14.5px; color:#444; line-height:1.8;
  }
  .lead::before { content:"📌 今日看点"; display:block; font-weight:700; color:#17181d; font-size:14px; margin-bottom:6px; }

  .section { margin-bottom:6px; }
  .section-head {
    display:flex; align-items:center; gap:8px;
    font-size:17px; font-weight:700; color:#17181d;
    margin:22px 0 14px;
  }
  .section-bar { width:4px; height:18px; background:#ff7e26; border-radius:2px; }

  .news {
    background:#ffffff; border-radius:10px;
    padding:16px; margin-bottom:12px;
  }
  .news-title {
    font-size:15.5px; font-weight:700; color:#222;
    line-height:1.5; margin-bottom:8px;
  }
  .news-title .num {
    color:#ff7e26; font-family:Consolas,monospace;
    margin-right:6px; font-weight:700;
  }
  .news-text {
    font-size:14.5px; color:#3c3c44; line-height:1.8;
    margin-bottom:4px;
  }
  .emote {
    display:inline-block;
    background:#fff1e6; color:#c85a11;
    font-size:12px; border-radius:4px;
    padding:0 5px; margin:0 1px;
    border:1px solid #ffd4b0;
  }
  .news figure { margin:10px 0 6px; }
  .news figure img {
    width:100%; border-radius:8px; display:block; background:#eee; min-height:56px;
  }
  figure.imgerr img { display:none; }
  figure.imgerr::after {
    content:"🖼️ " attr(data-alt, "图片（发布时将转存小黑盒图床）");
    display:block; background:#f6f6f8; color:#9b9ba3;
    font-size:12.5px; border-radius:8px; padding:24px 12px; text-align:center;
  }
  .src {
    margin-top:10px; padding-top:8px;
    border-top:1px dashed #ececf0;
    font-size:12px; color:#9b9ba3;
  }
  .src a { color:#7c6cf5; text-decoration:none; }
  .src a:hover { text-decoration:underline; }
  .src i { font-style:normal; margin:0 6px; color:#d5d5dc; }

  .closing {
    background:#ffffff; border-radius:10px;
    padding:16px; margin-top:8px;
    font-size:14.5px; color:#444; line-height:1.8; text-align:center;
  }
  .post-hashtags {
    display:flex; gap:6px; flex-wrap:wrap; margin:18px 2px 6px;
  }
  .post-hashtags .tag { color:#7c6cf5; font-size:13px; font-weight:500; }

  .actionbar {
    position:sticky; bottom:0;
    background:#ffffff; border-top:1px solid #ececf0;
    display:flex; padding:10px 16px calc(10px + env(safe-area-inset-bottom));
    gap:10px; align-items:center;
  }
  .actionbar .act {
    flex:1; text-align:center;
    color:#3c3c44; font-size:13px;
    background:#f6f6f8; border-radius:18px; padding:7px 0;
  }
  .actionbar .act b { font-weight:600; margin-left:4px; color:#6b6b73; }
  .actionbar .act.like b { color:#ff7e26; }
  .draft-badge {
    position:fixed; top:18px; right:18px;
    background:#e5484d; color:#fff;
    font-size:12px; font-weight:700;
    padding:4px 10px; border-radius:6px; letter-spacing:1px; z-index:10;
  }
  .hint {
    max-width:414px; width:100%;
    color:#8b8f9e; font-size:12px; text-align:center;
    position:fixed; bottom:10px; left:50%; transform:translateX(-50%);
    pointer-events:none;
  }
</style>
</head>
<body>
<div class="draft-badge">草稿 · XHH 预览</div>
<div class="phone">
  <div class="statusbar"><span>20:00</span><span>●●● 📶 🔋86%</span></div>
  <div class="appbar">
    <span class="back">‹</span>
    <span class="title">帖子详情</span>
    <span class="more">⋯</span>
  </div>

  <div class="post">
    <div class="author">
      <div class="avatar">盒</div>
      <div class="info">
        <div class="name">ACG日报 <span class="lv">Lv.5</span></div>
        <div class="meta">来自 动漫社区 · 今天 20:00 · IP属地：上海</div>
      </div>
      <button class="follow">+ 关注</button>
    </div>

    <div class="community">
      <span class="chip"># 动漫</span>
      <span class="chip"># 盒友杂谈</span>
    </div>

    <div class="post-title">${esc(d.mainTitle)}</div>
    <div class="post-subtitle">${esc(d.subtitle)}</div>

    <div class="lead">${renderText(d.lead)}</div>

    ${sections}

    <div class="closing">${renderText(d.closing)}</div>

    <div class="post-hashtags">
      <span class="tag">#ACG日报</span>
      <span class="tag">#第${issue}期</span>
      <span class="tag">#动漫资讯</span>
      <span class="tag">#游戏资讯</span>
      <span class="tag">#今日放送</span>
    </div>
  </div>

  <div class="actionbar">
    <div class="act like">👍<b>2.1万</b></div>
    <div class="act">💬<b>342</b></div>
    <div class="act">⭐<b>891</b></div>
    <div class="act">↗<b>分享</b></div>
  </div>
</div>
<div class="hint">小黑盒文章页模拟 · 实际发布时图片将转存小黑盒图床（COS）</div>
</body>
</html>`
}

function main() {
  const [dateArg, issueArg] = process.argv.slice(2)
  const date = dateArg ?? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date())
  const issue = Number(issueArg ?? 1)

  const mdPath = join('content', 'digests', `${date}.md`)
  const md = readFileSync(mdPath, 'utf8')
  const digest = parseDigest(md)

  const totalItems = digest.sections.reduce((n, s) => n + s.items.length, 0)
  console.log(`[xhh-preview] parsed: ${digest.sections.length} sections, ${totalItems} items`)

  mkdirSync('preview', { recursive: true })
  const outPath = join('preview', `xhh-${date}.html`)
  writeFileSync(outPath, renderHtml(digest, date, issue), 'utf8')
  console.log(`[xhh-preview] written ${outPath}`)
}

main()
