const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildSync } = require('esbuild')
const Module = require('node:module')
const path = require('node:path')
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')

function load(file) {
  const built = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    packages: 'external',
    loader: { '.svg': 'dataurl', '.png': 'dataurl' }
  })
  const mod = new Module(path.resolve(file), module)
  mod.filename = path.resolve(file)
  mod.paths = module.paths
  mod._compile(built.outputFiles[0].text, mod.filename)
  return mod.exports
}

test('authDisplay formats reset timestamps and summarizes bottleneck plan limits', () => {
  const { formatLimitResetAt, getLimitsOverview } = load('src/renderer/src/services/authDisplay.ts')

  assert.equal(formatLimitResetAt(undefined), null)
  assert.equal(formatLimitResetAt('not-a-date'), null)
  const formatted = formatLimitResetAt('2026-11-28T16:30:00Z')
  assert.ok(formatted && formatted.length > 0)

  const overview = getLimitsOverview(
    { id: 'u1', plan: 'pro' },
    {
      fiveHours: { spent: 85, limit: 100, resetsAt: '2026-11-28T16:30:00Z' },
      week: { spent: 30, limit: 100, resetsAt: '2026-12-04T00:00:00Z' }
    }
  )

  assert.equal(overview.planLabel, 'PRO')
  assert.equal(overview.windows.length, 2)
  assert.equal(overview.remainingPercent, 15)
  assert.equal(overview.lowestWindow?.label, 'За 5 часов')
  assert.equal(overview.isLow, true)
  assert.equal(overview.isExhausted, false)

  const exhausted = getLimitsOverview(
    { id: 'u2', plan: 'free' },
    { fiveHours: { spent: 10, limit: 10 } }
  )
  assert.equal(exhausted.planLabel, 'Free')
  assert.equal(exhausted.remainingPercent, 0)
  assert.equal(exhausted.isLow, true)
  assert.equal(exhausted.isExhausted, true)
})

test('UsageLimitsList renders remaining percent, reset time, and exhausted state consistently', () => {
  const { UsageLimitsList } = load('src/renderer/src/components/subscription/UsageLimitsList.tsx')

  const normalHtml = renderToStaticMarkup(React.createElement(UsageLimitsList, {
    usage: {
      fiveHours: { remainingPercent: 80, resetsAt: '2026-11-28T16:30:00Z' },
      week: { remainingPercent: 50, resetsAt: '2026-12-04T00:00:00Z' }
    },
    compact: true
  }))
  assert.match(normalHtml, /За 5 часов/)
  assert.match(normalHtml, /За неделю/)
  assert.match(normalHtml, /Осталось/)
  assert.match(normalHtml, /80%/)
  assert.match(normalHtml, /50%/)
  assert.match(normalHtml, /Обновление:/)

  const exhaustedHtml = renderToStaticMarkup(React.createElement(UsageLimitsList, {
    usage: {
      fiveHours: { remainingPercent: 0, resetsAt: '2026-11-28T16:30:00Z' }
    }
  }))
  assert.match(exhaustedHtml, /Исчерпан · 0%/)

  const loadingHtml = renderToStaticMarkup(React.createElement(UsageLimitsList, {
    usage: null,
    busy: true
  }))
  assert.match(loadingHtml, /Загрузка данных о лимитах/)
})

test('TitleBarLimitsButton renders compact plan quota pill and TitleBar hides it when unauthenticated', () => {
  const { TitleBarLimitsButton } = load('src/renderer/src/components/subscription/TitleBarLimitsButton.tsx')
  const { TitleBar } = load('src/renderer/src/components/TitleBar.tsx')

  const pillHtml = renderToStaticMarkup(React.createElement(TitleBarLimitsButton, {
    profile: { id: 'u1', plan: 'pro' },
    usage: {
      fiveHours: { remainingPercent: 64 },
      week: { remainingPercent: 82 }
    }
  }))
  assert.match(pillHtml, /PRO/)
  assert.match(pillHtml, /лимит/)
  assert.match(pillHtml, /64%/)
  assert.match(pillHtml, /Лимиты тарифа: осталось 64%/)

  const fallbackPillHtml = renderToStaticMarkup(React.createElement(TitleBarLimitsButton, {
    profile: { id: 'u1', plan: 'free' },
    usage: null
  }))
  assert.match(fallbackPillHtml, /Free/)

  const prevWindow = global.window
  global.window = { api: undefined }
  try {
    const anonTitleBar = renderToStaticMarkup(React.createElement(TitleBar, {
      isSidebarOpen: true,
      sidebarWidth: 200
    }))
    assert.doesNotMatch(anonTitleBar, /Лимиты тарифа/)

    const authedTitleBar = renderToStaticMarkup(React.createElement(TitleBar, {
      isSidebarOpen: true,
      sidebarWidth: 200,
      limits: {
        profile: { id: 'u1', plan: 'pro' },
        usage: { fiveHours: { remainingPercent: 77 } }
      }
    }))
    assert.match(authedTitleBar, /лимит/)
    assert.match(authedTitleBar, /77%/)
    assert.match(authedTitleBar, /Лимиты тарифа: осталось 77%/)
  } finally {
    global.window = prevWindow
  }
})

test('ContextIndicator clearly labels chat context separately from plan limits', () => {
  const { ContextIndicator } = load('src/renderer/src/components/chat-input/ContextIndicator.tsx')
  const html = renderToStaticMarkup(React.createElement(ContextIndicator, {
    status: { estimatedTokens: 29317, limit: 500000, compacted: false },
    compacted: false
  }))
  assert.match(html, /Контекст/)
  assert.match(html, /6%/)
  assert.match(html, /не лимит тарифа/)
})

test('ProfileTab and NavigationRail render unified plan limits labels', () => {
  const { ProfileTab } = load('src/renderer/src/components/settings/tabs/ProfileTab.tsx')
  const { NavigationRail } = load('src/renderer/src/components/layout/NavigationRail.tsx')

  const profileHtml = renderToStaticMarkup(React.createElement(ProfileTab, {
    auth: {
      status: 'authenticated',
      subscriptionReady: true,
      profile: { displayName: 'Daniel', plan: 'pro' },
      avatarDataUrl: null,
      usage: {
        fiveHours: { remainingPercent: 80, resetsAt: '2026-11-28T16:30:00Z' },
        week: { remainingPercent: 50 }
      },
      history: null,
      error: null,
      scope: 'profile:read limits:read'
    },
    busy: false,
    onLogin: () => {},
    onCancelLogin: () => {},
    onRefresh: () => {},
    onLogout: () => {}
  }))
  assert.match(profileHtml, /Лимиты тарифа/)
  assert.match(profileHtml, /не контекст чата/)
  assert.match(profileHtml, /Осталось/)
  assert.match(profileHtml, /80%/)
  assert.match(profileHtml, /Обновление:/)

  const prevWindow = global.window
  global.window = { api: undefined }
  try {
    const railHtml = renderToStaticMarkup(React.createElement(NavigationRail, {
      view: 'chat',
      onNavigate: () => {},
      onSettings: () => {}
    }))
    assert.match(railHtml, /Профиль/)
  } finally {
    global.window = prevWindow
  }
})
