import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { chromium } from 'playwright'

/**
 * 小黑盒 Web 扫码登录：
 * 打开 www.xiaoheihe.cn 登录窗口 → 用户用小黑盒 App 扫码 →
 * 轮询 cookie 直到出现会话 → 保存到 .xhh-session.json（不入库）
 */

const SESSION_FILE = '.xhh-session.json'
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000
const POLL_MS = 2000

// 会话成立的最小 cookie 集合（依公开研究：pkey 是网页会话关键项）
function hasSession(cookies: { name: string }[]): boolean {
  return cookies.some((c) => c.name === 'pkey')
}

async function main() {
  const browser = await chromium.launch({ headless: false, channel: 'msedge' })
  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  })
  const page = await context.newPage()

  console.log('[login] 打开小黑盒官网，请在窗口中点击「登录」并用 App 扫码...')
  await page.goto('https://www.xiaoheihe.cn/', { waitUntil: 'domcontentloaded', timeout: 45000 })

  const start = Date.now()
  let cookies = await context.cookies()
  while (!hasSession(cookies)) {
    if (Date.now() - start > LOGIN_TIMEOUT_MS) {
      console.log('[login] 超时未检测到会话，退出。')
      await browser.close()
      process.exit(1)
    }
    await page.waitForTimeout(POLL_MS)
    cookies = await context.cookies()
  }

  console.log('[login] 检测到会话 cookie，正在保存...')
  const session = {
    savedAt: new Date().toISOString(),
    cookies: cookies.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expires: c.expires,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: c.sameSite,
    })),
  }
  writeFileSync(SESSION_FILE, JSON.stringify(session, null, 2), 'utf8')
  console.log(`[login] 已保存 ${cookies.length} 个 cookie -> ${SESSION_FILE}`)
  await browser.close()
}

main().catch((e) => {
  console.error('[login] fatal:', e)
  process.exit(1)
})
