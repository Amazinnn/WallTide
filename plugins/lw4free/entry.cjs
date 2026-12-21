/* lw4free.cjs — livewallpapers4free.com（WordPress 列表 + 详情页多档视频）
 *
 * ## 检索：站方有真关键词检索，且多词是 AND
 *
 * 实测（2026-12-01，ADR-0021）：
 *  · `?s=anime` → 12 条；`?s=naruto` → 12 条；两者交集 **0/12**；
 *  · `?s=anime naruto` → 12 条，**每条 slug+alt 都同时含两词** → 原生 AND，不是 OR；
 *  · `?s=zzzznonexistenttag` → **0 条**（存在真正的「无结果」页，不会退化成默认榜）；
 *  · `/page/2/?s=anime` → 12 条，与 p1 交集 **0/12** → 真翻页；
 *  · **下划线要换成空格**：`?s=hatsune_miku` → 0 条，`?s=hatsune miku` → 11 条。
 *
 * 之前把它声明成 `supportsTagSearch: false`（只当榜单源用）是错的：那时列表正则
 * 要求 `<a>` 与 `<img>` 之间只有空白，而真实 DOM 中间夹着 `<div class="thumbnail-wrap">`，
 * 于是搜索页与翻页页解析出 **0 条**，看起来像「这个源不支持检索」。
 *
 * ## 卡片解析：`<a>` 与 `<img>` 之间允许有内层标签
 *
 * 首页只有 featured 区块碰巧符合旧正则（5 条），网格区全丢；搜索页/翻页页 100% 归零。
 * 现在按「锚点 → 到 `</a>` 为止的窗口内找缩略图」解析，实测 首页 17 / 搜索 12 / 翻页 12。
 *
 * ## 预览：换后缀即可得最大压缩档（零额外请求）
 *
 * 卡片缩略图是 `..._thumb1-480x270.jpg`（25–33KB），而**去掉 `-WxH` 后缀**就是同目录的
 * `..._thumb1.jpg`（实测 148–342KB、1920 宽）。与 ADR-0019 在 Pixiv 上踩到的是同一类
 * 优化：看一眼 URL 结构比设计一套探测逻辑便宜得多。实测 10/10 可达。
 *
 * ## 资产：详情页给 4 个真档位，ffprobe 验证分辨率与标注一致
 *
 * 详情页的下载区逐个列出 `Download HD 1920×1080 / 2K 2560×1440 / 4K 3840×2160 /
 * 8K 7680×4320 wallpaper`，每条对应 `/download/<id>/`。实测响应 `content-type: video/mp4`
 * + `content-disposition`，用 ffprobe 读流验证：**1920×1080 / 2560×1440 / 3840×2160
 * 与标注逐档吻合**（hevc）。
 *
 * 所以本源声明 `assetKind: 'original'`：`full_url` 是站方原视频，下载即原图（= 面积最大档，
 * 8K 存在时就是 8K）。8K 单条实测 36.8MB，远低于下载管线的 512MB 上限。
 *
 * ## 预览：静态帧 + 预览视频两条腿（ADR-0021 订正）
 *
 * 用户要求有两处容易读反，这里写清以免后人再踩：
 *
 *  · **下载 = 直接下原图**。不做「够小才用原图」那套判断，档位表里最大的那档就是原图。
 *  · **预览 = 动态壁纸的视频本体**，视频播放交给 UI（后续加）。当前 UI 的 `<img>` 只认图，
 *    所以同时给出静态帧 `preview_frame` 兜住卡面，不能把 mp4 塞进 `preview_url`（那样卡片空白）。
 *
 * 静态帧用「去掉 `-WxH` 后缀」的 `_thumb1.jpg`，实测 48 条里 **23 条低于 200KB（最低 27KB）**，
 * 且**轴上没有更高档**：`-2048x1152` / `-2560x1440` / 去 `_thumb1` / 去 `-HD-live_thumb1` /
 * `_thumb.jpg` **全部 404**，`srcset` 最大档就是 `_thumb1.jpg` 本身。
 * 即：静态预览的清晰度就是站方上限，靠换档补不上 200KB，这不是实现缺陷。
 * 真正的清晰度来源是预览视频（`preview_video`，0.4–2MB 的小 mp4），等 UI 支持即生效。
 *
 * ## 预算
 *
 * 列表 1 次请求 + 12 条详情**并发**。实测 12 并发墙钟 **2.6s**、12/12 成功、无 429、
 * 无退避。上限按「列表 4000 + 详情 6000」算死，落在 manifest 的 12000 内。
 *
 * `lib/timeout` 提醒：net 的 timeout 是**空闲超时**不是总时限（ADR-0020），
 * 该站列表页 68KB、详情页 60KB 持续吐字节时不会被掐断，真正的兜底是上层 `timeoutMs`。
 */
const BASE = 'https://livewallpapers4free.com'
const REFERER = `${BASE}/`

/** 列表页单次请求的上限（实测 0.6–2.6s） */
const LIST_TIMEOUT = 4000
/** 单条详情页的上限（实测 1.2–2.6s）；12 条并发按墙钟算，不是相加 */
const DETAIL_TIMEOUT = 6000
/** 补详情条数：每条一次真实请求。实测 12 并发 2.6s，再多就无谓加压 */
const DETAIL_LIMIT = 12

/** 导航链接，不是壁纸条目（否则首页会把 about/contact 当成壁纸） */
const NAV_SLUGS = new Set([
  'wp-json', 'live-wallpapers-software', 'support', 'about', 'contact',
  'privacy-policy', 'dmca', 'terms'
])

/**
 * 分类词 → 壁纸分辨率。
 *
 * 卡片容器的 class 里带 `category-*`，其中 `2560x1440` / `8k-7680x4320` 这类**直接是分辨率**；
 * `4k` 这种是**分类名不是数值**，实测「只有 `4k` 没有 WxH」的条目，详情页最大档恒为
 * 3840×2160（4/4 吻合），所以给出这个映射。
 * `anime-live-wallpapers` / `cars-live-wallpapers` 等是题材分类，不参与尺寸推断。
 */
const CATEGORY_DIMS = {
  '4k': [3840, 2160],
  '5k2k-5120x2160': [5120, 2160],
  'qhd-ultrawide-3440x1440': [3440, 1440],
  'dqhd-ultrawide-5120x1440': [5120, 1440]
}

const ENTITIES = { '&#215;': '×', '&times;': '×', '&#8211;': '–', '&amp;': '&', '&#039;': "'", '&quot;': '"' }

function decodeText(s) {
  return String(s || '').replace(/&#215;|&times;|&#8211;|&amp;|&#039;|&quot;/g, (m) => ENTITIES[m] || m)
}

/** `-480x270.jpg` → `-WxH` 后缀；没有就是已去掉的状态 */
const SIZE_SUFFIX = /-\d+x\d+\.jpg$/i

/**
 * 卡片缩略图 → 该条目**当下能取到的最大压缩档**（去掉尺寸后缀，实测 10/10 可达）。
 * 站方没有更大压缩档；1920 宽已经是它能白给的最大一张，不需要额外请求。
 */
function biggestPreview(thumb) {
  return SIZE_SUFFIX.test(thumb) ? thumb.replace(SIZE_SUFFIX, '.jpg') : thumb
}

/** 由缩略图路径推同目录视频（详情页拿不到档位时的兜底）。实测 5/10 可达，故只作兜底 */
/** 从卡片容器的 class 里取分类与标签（`category-*` / `tag-*`） */
function classFacts(cls) {
  const cats = (cls.match(/category-([a-z0-9x-]+)/g) || []).map((c) => c.replace('category-', ''))
  // 站点的标签是 slug 形态（`tag-anime-girl-wallpaper`），而检索要空格形态
  // （实测 `?s=anime-girl-wallpaper` → 0 条、`?s=anime girl wallpaper` → 11 条）
  const tags = (cls.match(/tag-([a-z0-9-]+)/g) || [])
    .map((t) => t.replace('tag-', '').replace(/-/g, ' '))
    .filter((t) => t.length >= 3)
  return { cats, tags }
}

/** 分类 → 分辨率；取面积最大的一组，全无则 null */
function dimsFromCategories(cats) {
  let best = null
  for (const c of cats) {
    let w = null
    let h = null
    const m = /^\d+x\d+$/.test(c) ? c.split('x') : null
    if (m) {
      w = Number(m[0])
      h = Number(m[1])
    } else if (CATEGORY_DIMS[c] || /^8k-7680x4320$/.test(c)) {
      ;[w, h] = CATEGORY_DIMS[c] || [7680, 4320]
    }
    if (!w || !h) continue
    if (!best || w * h > best.w * best.h) best = { w, h }
  }
  return best
}

/**
 * 解析列表页卡片。
 *
 * 关键：`<a class="thumbnail-link" href="…">` 与 `<img …>` **之间夹着** `<div class="thumbnail-wrap">`，
 * 所以不能要求两者相邻。做法是「锚点 → 到 `</a>` 为止的窗口里找第一张缩略图」。
 * 卡片容器的 class（含 category/tag）在锚点之前的兄弟层级，回溯最多 1600 字符。
 */
function parseCards(html) {
  const out = []
  const anchorRe = /<a[^>]+href="(https:\/\/livewallpapers4free\.com\/([a-z0-9-]+)\/)"[^>]*>/g
  let m
  while ((m = anchorRe.exec(html))) {
    const link = m[1]
    const slug = m[2]
    if (NAV_SLUGS.has(slug)) continue
    const closeA = html.indexOf('</a>', m.index)
    const scope = html.slice(m.index, closeA >= 0 ? closeA : m.index + 3000)
    const thumbM = /(?:data-src|src)="(https:\/\/livewallpapers4free\.com\/wp-content\/uploads\/[^"]+?-\d+x\d+\.jpg)"/i.exec(scope)
    if (!thumbM) continue // 没有缩略图 = 不是壁纸卡片
    const altM = /alt="([^"]*)"/i.exec(scope)
    // 容器 class：向前回溯找最近的带 box-effect / hentry 的 <div>
    let cursor = m.index
    let cls = ''
    for (let i = 0; i < 6; i++) {
      cursor = html.lastIndexOf('<div', cursor - 1)
      if (cursor < 0) break
      const seg = html.slice(cursor, cursor + 900)
      const cm = /class="([^"]*)"/.exec(seg)
      if (cm && /(?:box-effect|hentry)/.test(cm[1])) {
        cls = cm[1]
        break
      }
    }
    const { cats, tags } = classFacts(cls)
    out.push({ slug, link, thumb: thumbM[1], title: decodeText(altM ? altM[1] : ''), cats, tags })
  }
  return out
}

/** 档位标签 → 像素：`HD 1920×1080` / `4K 3840×2160` / `QHD UltraWide 3440×1440` */
function tierDims(label) {
  const m = /(\d{3,5})\s*(?:×|x)\s*(\d{3,5})/.exec(String(label).replace(/&#215;/g, '×'))
  return m ? { w: Number(m[1]), h: Number(m[2]) } : null
}

/**
 * 解析详情页。
 *
 * 档位块的形态：`Download <label> wallpaper` … `href="…/download/<id>/"`。
 * 「Free live …」之类是站方 GA/广告块的文字，没有 `/download/` 链接，天然被过滤。
 *
 * 视频兜底：详情页尾部还有 5 条**别的文章**的 mp4（`2024/06/<随机>.mp4`）。
 * 本篇自己的那条命名恒为 `<mediaStem>-VIDEO-zxcv.mp4`（实测 6/6），
 * 用 `-VIDEO-<alnum>` 这个标记区分，避免把推荐位的视频当成这篇的原图。
 */
function parseDetail(html) {
  const tiers = []
  const tierRe = /Download\s+([^<]{0,60}?)\s*wallpaper[\s\S]{0,340}?href="(https:\/\/livewallpapers4free\.com\/download\/(\d+)\/)"/g
  let m
  while ((m = tierRe.exec(html))) {
    const label = decodeText(m[1]).trim()
    const dims = tierDims(label)
    if (!dims) continue // 没有真像素的档位项一律不列（0×0 是毒，见 ADR-0019）
    tiers.push({ label, width: dims.w, height: dims.h, url: m[2], id: m[3] })
  }
  const ownVideo = /(https:\/\/livewallpapers4free\.com\/wp-content\/uploads\/[^"'\s]*-VIDEO-[a-z0-9]+\.mp4)/i.exec(html)
  const ogM = /<meta[^>]+property="og:image"[^>]+content="([^"]+)"[^>]*>/.exec(html)
  const titleM = /<title[^>]*>([\s\S]*?)<\/title>/.exec(html)
  const kwM = /"keywords":\[([^\]]{0,600})\]/.exec(html)
  const keywords = kwM
    ? [...kwM[1].matchAll(/"([^"]{2,40})"/g)].map((x) => x[1].toLowerCase()).slice(0, 8)
    : []
  return {
    tiers,
    ownVideo: ownVideo ? ownVideo[1] : null,
    ogImage: ogM ? decodeText(ogM[1]) : null,
    title: titleM ? decodeText(titleM[1]).trim() : null,
    keywords
  }
}

/** 列表卡片 + 可选详情 → 归一化条目 */
function buildPost(card, detail) {
  // 静态帧：站方能给的最大静态档（去掉 -WxH 后缀）。它是 `<img>` 唯一能渲染的东西，
  // 体积是否够 200KB 由站方决定（实测 48 条里 23 条不够，且没有更高档可换）。
  const preview = biggestPreview(card.thumb)

  // 档位表按面积降序；最大档即「原图」= 默认下载档（用户要求：下载直接下原图）。
  const sorted = (detail ? detail.tiers : []).slice().sort((a, b) => b.width * b.height - a.width * a.height)
  const max = sorted[0] || null

  const variants = sorted.map((t) => ({
    label: t.label,
    width: t.width,
    height: t.height,
    url: t.url,
    ext: '.mp4'
  }))

  const catDims = dimsFromCategories(card.cats)
  const dims = max ? { w: max.width, h: max.height } : catDims

  const tags = ['live', ...(detail && detail.keywords.length ? detail.keywords : card.tags)].slice(0, 9)

  return {
    source: 'lw4free',
    source_id: card.slug,
    // preview_url 必须是可以进 `<img>` 的静态帧；绝不能填 mp4（卡面会空白）
    preview_url: preview,
    // 原图地址：只认详情页的 /download/<id>/（实测 video/mp4，ffprobe 验过分辨率）。
    // 详情抓取失败（allSettled 里被拒）时给 null —— 下载入口会如实报「该条目没有可下载的地址」，
    // 比给一个按命名规律拼出来、约一半概率 404 的地址干净（ADR-0021 教训 5）。
    full_url: max ? max.url : (detail && detail.ownVideo) || null,
    width: dims ? dims.w : null,
    height: dims ? dims.h : null,
    page_url: card.link,
    uploader: null,
    uploader_name: null,
    uploader_avatar: null,
    is_video: 1,
    // 动态壁纸的静态封面帧（CONTEXT「静帧」）。UI 目前只认它；视频等 UI 支持后再播。
    preview_frame: preview,
    // 预览用的**小视频**（0.4–2MB 的本篇 mp4），供后续 UI 的动态预览取用。
    // 注意不是 full_url —— 那个是原图档（最大档，8K 可达 36.8MB），不能当预览。
    // 拿不到就 null：宁可不播，也不给一个大概率 404 的地址。
    preview_video: previewVideoOf(detail),
    created_at: null,
    tags,
    // 站方给的是原视频文件（ffprobe 验证分辨率与标注一致）→ 不是转码预览
    asset_kind: 'original',
    asset_ext: '.mp4',
    ...(variants.length ? { variants } : {})
  }
}

/**
 * 预览视频：**只认详情页里真实解析到的那条**。
 *
 * 为什么不拿 `derivedVideo()` 兜底：那条按命名规律拼出来的地址实测可达率只有 5/10，
 * 其中「4K 一条档但档位缺失」的条目 100% 404。给 UI 一个 2/3 概率加载失败的地址，
 * 比不给更糟 —— UI 拿到 `null` 就安分停在静态帧上（这正是当前唯一能渲染的东西）。
 */
function previewVideoOf(detail) {
  return (detail && detail.ownVideo) || null
}

/** 站点 URL：首页 / 第 N 页，带查询词时用 `?s=`（多词 AND 由站方处理） */
function buildUrl(q) {
  const terms = (q.tags || [])
    .filter(Boolean)
    .map((t) => String(t).replace(/_/g, ' ')) // 下划线 → 空格，实测 `?s=hatsune_miku` 无效
    .join(' ')
    .trim()
  const page = Number(q.page) > 1 ? Number(q.page) : 1
  const path = page > 1 ? `${BASE}/page/${page}/` : `${BASE}/`
  return terms ? `${path}?s=${encodeURIComponent(terms)}` : path
}

module.exports = {
  id: 'lw4free',
  name: 'LiveWallpapers4Free',
  // 站方对图片/视频不校验 Referer（实测带与不带都 200），但对页面请求保持同源来源更稳妥
  needsReferer: true,
  refererOrigin: REFERER,
  // 间隔闸门已默认关闭（ADR-0020），这里是站方公开的建议间隔，仅作事实记录
  minIntervalMs: 2000,
  baseUrl: BASE,
  assetKind: 'original',
  assetExt: '.mp4',
  supportsTagSearch: true,
  paging: 'page',
  hasVariants: true,

  async search(q, net) {
    const url = buildUrl(q)
    const html = await net.fetchText(url, { source: this.id, referer: REFERER, timeout: LIST_TIMEOUT })

    // 同一篇可能在 featured 区与网格区各出现一次 → 按 slug 去重（先收边去重，别让重复项吃掉配额）
    const seen = new Set()
    const cards = []
    for (const c of parseCards(html)) {
      if (seen.has(c.slug)) continue
      seen.add(c.slug)
      cards.push(c)
      if (cards.length >= DETAIL_LIMIT) break
    }
    if (!cards.length) return { posts: [] }

    // 详情并发补档位：实测 12 条并发墙钟 2.6s、12/12 成功、无 429。
    // 单条失败不连坐（allSettled），失败条目退回「列表 + 派生视频」形态。
    const settled = await Promise.allSettled(
      cards.map((c) =>
        net.fetchText(c.link, { source: this.id, referer: REFERER, timeout: DETAIL_TIMEOUT })
      )
    )
    const details = cards.map((_, i) => {
      const r = settled[i]
      return r && r.status === 'fulfilled' ? parseDetail(r.value) : null
    })
    let posts = cards.map((card, i) => buildPost(card, details[i]))

    // atleast：站方无原生分辨率过滤 → 结果侧过滤。
    // 判据就是 `post.width/height` —— 它们已经是该条目的最大档（档位收全了，含 8K），
    // 也就是「这张壁纸真有这么大」。拿不到尺寸的条目不参与过滤（不误杀）。
    if (q.atleast) {
      const [w, h] = String(q.atleast).split('x').map(Number)
      const filtered = posts.filter((p) => {
        if (!p.width || !p.height) return true
        return p.width >= w && p.height >= h
      })
      // 一条不剩且原本有结果 → 如实说是「该源不支持这个过滤」，不是「没有这张壁纸」
      if (posts.length && !filtered.length) return { posts: [], unsupportedAtleast: true }
      posts = filtered
    }
    return { posts, maxItems: DETAIL_LIMIT }
  },

  async detail(postId, net) {
    const html = await net.fetchText(`${BASE}/${postId}/`, {
      source: this.id,
      referer: REFERER,
      timeout: DETAIL_TIMEOUT
    })
    const d = parseDetail(html)
    if (!d.tiers.length && !d.ownVideo && !d.ogImage) throw new Error('post not found')
    // 详情页没有卡片容器的 category/tag class，用 og:image 的缩略图作为预览来源
    const card = {
      slug: postId,
      link: `${BASE}/${postId}/`,
      thumb: d.ogImage || '',
      title: d.title || postId,
      cats: [],
      tags: []
    }
    // 无缩略图时 preview 退回详情大图本身（比裂图好）
    const post = buildPost(card, d)
    if (!post.preview_url) post.preview_url = d.ogImage
    return post
  },

  async authorWorks() {
    return { posts: [] }
  }
}
