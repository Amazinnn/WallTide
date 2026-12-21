/* pixiv.cjs — Pixiv 插画（www.pixiv.net ajax API，未登录即可用；登录后解锁 R-18）
 *
 * 实测（2026-12，取证见 ADR-0019）：
 *  · **未登录就能用 ajax 搜索**：`/ajax/search/artworks/<word>?word=&order=date_d&mode=all&p=N&s_mode=s_tag&type=all&lang=zh`
 *    实测 200 + 82KB JSON，`illustManga.total=353262`、`data=60` 条，`error=false`。
 *    → 不需要 sessionPage，走普通 Node 直连（带 Referer 即可）。
 *  · **翻页真生效**：p1/p2/p3 各 60 条，两两交集 **0**。
 *  · **两关键词真区分**：`miku`(730577) vs `cyberpunk`(42646) 交集 **0**；
 *    `风景`(353262) vs `miku` 交集 0。注意 `风景` vs `猫` 交集 2/60 —— 中文语义相邻词正常重叠。
 *  · **r18 参数未登录无效**：`mode=r18` 与 `mode=all` 返回同一批、且 xRestrict>0 的 0 条。
 *    → 登录后才会生效，插件照常传 mode，不假装能拿到。
 *  · **详情页有真档位**：`/ajax/illust/<id>/pages` 每页给出
 *    `thumb_mini / small / regular / original` 四档 url（多页作品每页一套）。
 *  · **原图必须带 Referer**：`i.pximg.net` 无 Referer → **403**（548B）；
 *    带 `Referer: https://www.pixiv.net/` → **200**（975KB master1200 / 1.49MB original）。
 *    `_master1200` 换成 `img-original` 且去掉 `_master1200` 就是原图；扩展名实测 **.jpg**
 *    （同一张图试 `.png` 会 404 —— 不按「Pixiv 都是 png」的刻板印象写死）。
 *  · 搜索条目自带 `width/height/pageCount` —— 尺寸无需进详情页。
 */
const BASE = 'https://www.pixiv.net'
const IMG_HOST = 'https://i.pximg.net'
const PAGE_ITEMS = 60

/** 排序：实测 date_d 生效（date 返回极旧作品，首条 id=258） */
const ORDERS = { new: 'date_d', old: 'date', popular: 'popular_desc' }

function searchUrl(word, page = 1, order = 'date_d', mode = 'all') {
  const params = new URLSearchParams({
    word,
    order,
    mode,
    p: String(Math.max(1, Number(page) || 1)),
    s_mode: 's_tag',
    type: 'all',
    lang: 'zh'
  })
  return `${BASE}/ajax/search/artworks/${encodeURIComponent(word)}?${params.toString()}`
}

/**
 * 从列表 thumb URL 提取完整时间戳 stem。
 *
 * 三种实测形态，stem 都在同一位置：
 *   c/250x250_80_a2/img-master/img/2026/12/01/.../<id>_p0_square1200.jpg
 *   c/250x250_80_a2/custom-thumb/img/2026/12/01/.../<id>_p0_custom1200.jpg
 *   c/250x250_80_a2/img-master/img/2026/12/01/.../<id>_square1200.jpg
 * 正则取到 `_p<n>` 或纯 id 为止，丢掉后面的尺寸/扩展名后缀。
 */
function stemOf(listUrl) {
  if (!listUrl) return null
  const m = /(?:img-master|img-original|custom-thumb)\/img\/(\d{4}\/\d{2}\/\d{2}\/\d{2}\/\d{2}\/\d{2}\/[0-9]+(?:_p\d+)?)/.exec(listUrl)
  return m ? m[1] : null
}

/** stem → master1200（1200 长边，固定 .jpg，实测 180/180 可达） */
function master1200Of(listUrl) {
  const stem = stemOf(listUrl)
  return stem ? `${IMG_HOST}/img-master/img/${stem}_master1200.jpg` : null
}

/**
 * 搜索条目 → 壁纸条目。
 *
 * **列表阶段直接给 master1200，不给 250×250 缩略。**
 *
 * 依据（180/180 实测）：列表 thumb URL 里已经含完整时间戳 stem
 *   c/250x250_80_a2/img-master/img/<Y>/<M>/<D>/<h>/<m>/<s>/<id>_p0_square1200.jpg
 *   c/250x250_80_a2/custom-thumb/img/<Y>/<M>/<D>/<h>/<m>/<s>/<id>_p0_custom1200.jpg
 * 把前缀换成 `img-master` 并把后缀换成 `_master1200.jpg` 就能拿到 1200 长边的大图 ——
 * 换字符串而已，**不需要额外请求，也不需要猜扩展名**（master1200 固定 .jpg）。
 * 实测 180/180 可达，体积中位 812KB。
 *
 * 另外按列表自带的尺寸丢太小：长边 <1200 的条目实测有 3/26 条不足 200KB
 * （最小 46KB），而长边 ≥1200 的 151 条里**一条都没有低于 200KB**（最小 276KB）。
 * 所以 `MIN_LONG_EDGE = 1200` 就够，不用再发请求探测体积。
 */
const MIN_LONG_EDGE = 1200

function postOf(item) {
  const tags = Array.isArray(item.tags) ? item.tags.filter((t) => typeof t === 'string' && t) : []
  const master = master1200Of(item.url)
  return {
    source: 'pixiv',
    source_id: String(item.id),
    /** 预览与列表下载都用 master1200（1200 长边 / 中位 812KB） */
    preview_url: master || item.url || '',
    /** 列表阶段的可下载档 = master1200；原图（可能 4K+）要进详情页用 /pages 拿 */
    full_url: master || item.url || '',
    width: item.width || null,
    height: item.height || null,
    page_url: `${BASE}/artworks/${item.id}`,
    uploader: item.userId ? String(item.userId) : null,
    uploader_name: item.userName || null,
    uploader_avatar: item.profileImageUrl || null,
    is_video: 0,
    preview_frame: null,
    created_at: item.createDate ? Math.floor(new Date(item.createDate).getTime() / 1000) : null,
    tags,
    title: (item.titleCaptionTranslation && item.titleCaptionTranslation.workTitle) || item.title || '',
    /** 列表给的是 master1200（1200 长边重编码）——不是原图，但也不是 250 缩略 */
    asset_kind: 'preview_only',
    asset_ext: '.jpg',
    page_count: item.pageCount || 1,
    x_restrict: item.xRestrict || 0,
    /** 该条目是否需要登录才能看（R-18 或 敏感分级） */
    restricted: (item.xRestrict || 0) > 0
  }
}

/**
 * `/ajax/illust/<id>/pages` → 档位表。
 *
 * 只给**原图**一档，不给「其它档」硬凑数量：
 *  · 单页作品：1 档 = 原图，尺寸用 `/illust` 接口报的 `width × height`（那是 p0 的真像素）
 *  · 多页作品：1 档 = 第 1 页原图，同样用 p0 的真像素；其余页尺寸**接口不报**，
 *    所以不列成档位（列了就只能填 0×0，前端 `pickMaxVariant` 会全部跳过，
 *    按钮 key 也会撞成同一个 `0x0`）。页数照实标在 `page_count` / `multi_page`。
 *
 * 为什么不加 master1200 档：列表阶段已经在用 master1200 当预览与下载档，
 * 详情页再列一遍会让「选档」变成同图两个名字；原图就是这里唯一该给的。
 */
function tiersOfPages(pages, masterSize) {
  const out = []
  const first = pages[0] && pages[0].urls
  if (!first || !first.original) return out
  const ext = (/\.(\w+)$/.exec(first.original) || [])[1]
  out.push({
    label: pages.length > 1 ? '第 1 页 原图' : '原图',
    width: masterSize?.width || 0,
    height: masterSize?.height || 0,
    url: first.original,
    ext: ext ? '.' + ext : '.jpg',
    page: 0
  })
  return out
}

/** 中文关键词 → Pixiv 搜索词：站方支持中文 tag（实测 `风景` 命中 353262 条），原样透传 */
function keywordOf(query) {
  const tags = (query.tags || []).filter(Boolean)
  if (!tags.length) return null
  // 多词用空格连接，交给源站做 AND（Pixiv 的 word 参数支持空格分隔多 tag）
  return tags.join(' ')
}

module.exports = {
  id: 'pixiv',

  async search(query, host) {
    const word = keywordOf(query)
    if (!word) return { posts: [], unsupportedTag: true }

    const order = ORDERS[query.rating === 'all' ? 'popular' : 'new'] || 'date_d'
    // mode 只在登录后才有意义（实测未登录时 r18 与 all 返回同一批），照常传，不假装
    const mode = query.rating === 'nsfw' ? 'r18' : 'all'
    const url = searchUrl(word, query.page, order, mode)

    // 登录态：有 cookie 就带上（R-18 才可能出现），没有也照常请求
    const json = await host.fetchJsonWithCookie(url, {
      cookieDomain: '.pixiv.net',
      referer: `${BASE}/`,
      headers: { 'Accept': 'application/json', 'Referer': `${BASE}/` }
    })

    const data = json?.body?.illustManga?.data || []
    // 长边 <1200 的原作实测会小于 200KB（最小 46KB）→ 直接丢掉，
    // 不靠逐条探测体积（那是 60 次额外往返）。长边 ≥1200 的 151 条实测**一条都没低于 200KB**。
    let posts = data
      .map(postOf)
      .filter((p) => p.source_id)
      .filter((p) => Math.max(p.width || 0, p.height || 0) >= MIN_LONG_EDGE)

    if (query.atleast) {
      const [w, h] = query.atleast.split('x').map(Number)
      const filtered = posts.filter((p) => (p.width || 0) >= w && (p.height || 0) >= h)
      if (posts.length && !filtered.length) return { posts: [], unsupportedAtleast: true }
      posts = filtered
    }
    return { posts, maxItems: posts.length, total: json?.body?.illustManga?.total ?? null }
  },

  async detail(id, host) {
    const pid = String(id)
    // 详情与 pages 各一次；pages 才是真 URL 与真扩展名的来源
    const [detail, pages] = await Promise.all([
      host.fetchJsonWithCookie(`${BASE}/ajax/illust/${encodeURIComponent(pid)}`, {
        cookieDomain: '.pixiv.net',
        referer: `${BASE}/artworks/${pid}`,
        headers: { Referer: `${BASE}/artworks/${pid}` }
      }),
      host.fetchJsonWithCookie(`${BASE}/ajax/illust/${encodeURIComponent(pid)}/pages`, {
        cookieDomain: '.pixiv.net',
        referer: `${BASE}/artworks/${pid}`,
        headers: { Referer: `${BASE}/artworks/${pid}` }
      })
    ])

    const b = detail?.body || {}
    const pageList = Array.isArray(pages?.body) ? pages.body : []
    // `/illust` 报的 width/height 是 p0 的真像素 → 当作第 1 页原图的尺寸
    const tiers = tiersOfPages(pageList, { width: b.width, height: b.height })
    const original = pageList[0]?.urls?.original || ''
    const ext = (/\.(\w+)$/.exec(original) || [])[1] ? '.' + (/\.(\w+)$/.exec(original) || [])[1] : '.jpg'

    return {
      source: 'pixiv',
      source_id: pid,
      preview_url: b.urls?.small || pageList[0]?.urls?.small || b.urls?.thumb || '',
      full_url: original || b.urls?.regular || '',
      width: b.width || null,
      height: b.height || null,
      page_url: `${BASE}/artworks/${pid}`,
      uploader: b.userId ? String(b.userId) : null,
      uploader_name: b.userName || null,
      uploader_avatar: b.profileImageUrl || null,
      is_video: 0,
      preview_frame: null,
      created_at: b.createDate ? Math.floor(new Date(b.createDate).getTime() / 1000) : null,
      tags: (b.tags?.tags || []).map((t) => t.tag).filter(Boolean),
      title: b.illustTitle || b.title || '',
      /** 详情阶段才确认真原图（且只有 pages 接口给 original） */
      asset_kind: original ? 'original' : 'preview_only',
      asset_ext: original ? ext : null,
      page_count: b.pageCount || pageList.length || 1,
      x_restrict: b.xRestrict || 0,
      variants: tiers,
      /** 多页作品：只有单页作品才能当壁纸直接下载；多页时 full_url 指向第 1 页并标明页数 */
      multi_page: (b.pageCount || 1) > 1
    }
  },

  async authorWorks(uploader, page, host) {
    const uid = String(uploader)
    const url = `${BASE}/ajax/user/${encodeURIComponent(uid)}/profile/all`
    const json = await host.fetchJsonWithCookie(url, {
      cookieDomain: '.pixiv.net',
      referer: `${BASE}/users/${uid}`,
      headers: { Referer: `${BASE}/users/${uid}` }
    })
    const ids = Object.keys(json?.body?.illusts || {}).sort((a, b) => Number(b) - Number(a))
    const start = ((Number(page) || 1) - 1) * PAGE_ITEMS
    const slice = ids.slice(start, start + PAGE_ITEMS)
    const posts = []
    for (const id of slice) {
      try {
        posts.push(await this.detail(id, host))
      } catch {
        // 单条失败不拖累整页
      }
    }
    return { posts }
  }
}
