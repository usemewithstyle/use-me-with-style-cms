import type { Endpoint } from 'payload'
import sharp from 'sharp'
import {
  INSTAGRAM_GRAPH_FIELDS,
  INSTAGRAM_GRAPH_VERSION,
  applyHighlight,
  cleanCaptionForDisplay,
  findInstagramProductTag,
  indexInstagramProductTags,
  instagramLookSlug,
  instagramThumbnailUrl,
  instagramThumbnailWidth,
  isInstagramFeedConfigured,
  mapGraphMediaToPosts,
  resolveShopTheLookProducts,
  type GraphMediaItem,
  type HighlightedInstagramPost,
  type InstagramProductTagEntry,
  type InstagramPost,
} from '../lib/instagramFeed'

const MAX_LIMIT = 12
const DEFAULT_LIMIT = 6
// Instagram content doesn't change minute to minute, and the Graph API is
// rate-limited per app -- cache across requests so a busy storefront homepage
// doesn't hit Meta on every visitor. Cache lives in process memory, which is
// fine here since the CMS runs as a long-lived Railway service, not
// per-request serverless functions. This caches the raw recent-posts POOL
// only -- the highlight pick (see below) is re-applied on every request,
// uncached, so an admin changing it shows up immediately without waiting
// out the 15-minute TTL.
const CACHE_TTL_MS = 15 * 60 * 1000
let cache: { posts: InstagramPost[]; fetchedAt: number } | null = null

// The CMS runs in a 1 GB container. libvips' own operation cache and
// per-core threads hold on to native memory that never shows up in the JS
// heap, and re-rendering thumbnails for every storefront visitor is the most
// likely source of the memory creep behind the 2026-12-04/05 incidents. Keep sharp lean
// and remember a small number of rendered thumbnails instead of re-rendering
// the same handful of feed images for every visitor.
sharp.cache(false)
sharp.concurrency(1)
const THUMBNAIL_CACHE_MAX = 48
const thumbnailCache = new Map<string, Buffer>()

function rememberThumbnail(key: string, thumbnail: Buffer) {
  thumbnailCache.delete(key)
  thumbnailCache.set(key, thumbnail)
  while (thumbnailCache.size > THUMBNAIL_CACHE_MAX) {
    const oldest = thumbnailCache.keys().next().value
    if (oldest === undefined) break
    thumbnailCache.delete(oldest)
  }
}

async function fetchFromGraphApi(limit: number): Promise<InstagramPost[]> {
  const token = process.env.INSTAGRAM_ACCESS_TOKEN
  const igId = process.env.INSTAGRAM_PAGE_ID
  // Instagram Login tokens (IGAA...) use the Instagram Graph host and /me;
  // Page/Facebook tokens use graph.facebook.com with the configured account ID.
  const instagramLoginToken = token?.startsWith('IGAA')
  const graphHost = instagramLoginToken ? 'graph.instagram.com' : 'graph.facebook.com'
  const resource = instagramLoginToken ? 'me' : igId
  const url = `https://${graphHost}/${INSTAGRAM_GRAPH_VERSION}/${resource}/media?fields=${INSTAGRAM_GRAPH_FIELDS}&limit=${limit}&access_token=${encodeURIComponent(token ?? '')}`
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) })
  if (!res.ok) {
    throw new Error(`Instagram Graph API responded ${res.status}: ${await res.text()}`)
  }
  const data = (await res.json()) as { data?: GraphMediaItem[] }
  return mapGraphMediaToPosts(data.data ?? [])
}

async function fetchHighlightedPermalink(reqPayload: any): Promise<string | null> {
  try {
    const global = await reqPayload.findGlobal({ slug: 'instagram-spotlight' })
    const value = global?.highlightedPermalink
    return typeof value === 'string' && value.trim() ? value : null
  } catch (err) {
    // A missing/misconfigured global shouldn't take down the whole feed --
    // just means nothing gets highlighted this request.
    reqPayload.logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      '[instagram:spotlight-fetch-failed]',
    )
    return null
  }
}

async function fetchProductTags(reqPayload: any): Promise<Map<string, InstagramProductTagEntry>> {
  try {
    const global = await reqPayload.findGlobal({ slug: 'instagram-spotlight', depth: 2 })
    return indexInstagramProductTags(global?.productTags ?? [])
  } catch (err) {
    reqPayload.logger.error({ err: err instanceof Error ? err.message : String(err) }, '[instagram:product-tags-fetch-failed]')
    return new Map()
  }
}

// Shapes a pool post into the wire format the storefront consumes.
// `captionDisplay` is always server-computed (hashtags/newlines stripped,
// truncated) from the real Instagram caption -- "give each tile a reason to
// exist beyond a photo" applies to every post, not just a highlighted one.
function toApiPost(
  post: HighlightedInstagramPost,
  productTags: Map<string, InstagramProductTagEntry>,
  market: 'AO' | 'PT',
) {
  const association = findInstagramProductTag(productTags, post)
  return {
    id: post.id,
    lookSlug: instagramLookSlug(post.permalink),
    imageUrl: post.imageUrl,
    thumbnailUrl: instagramThumbnailUrl(post.id, 480),
    thumbnailLargeUrl: instagramThumbnailUrl(post.id, 960),
    mediaType: post.mediaType,
    videoUrl: post.videoUrl,
    permalink: post.permalink,
    caption: post.caption,
    captionDisplay: cleanCaptionForDisplay(post.caption),
    size: post.size,
    products: resolveShopTheLookProducts(association, market),
  }
}

export const instagramFeedEndpoints: Endpoint[] = [
  {
    path: '/instagram-feed',
    method: 'get',
    handler: async (req) => {
      const url = new URL(req.url ?? '', 'http://localhost')
      const limitParam = Number(url.searchParams.get('limit'))
      const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(Math.floor(limitParam), MAX_LIMIT) : DEFAULT_LIMIT
      const market: 'AO' | 'PT' = url.searchParams.get('market') === 'PT' ? 'PT' : 'AO'

      // Not configured yet -- tell the storefront so it can fall back to
      // the static placeholder grid, same "log instead of throw when
      // unconfigured" pattern used elsewhere (see lib/messaging.ts,
      // lib/payments/appypay.ts).
      if (!isInstagramFeedConfigured()) {
        return Response.json({ configured: false, posts: [] })
      }

      const now = Date.now()
      let pool: InstagramPost[] | null = cache && now - cache.fetchedAt < CACHE_TTL_MS ? cache.posts : null

      if (!pool) {
        try {
          pool = await fetchFromGraphApi(MAX_LIMIT)
          cache = { posts: pool, fetchedAt: now }
        } catch (err) {
          req.payload.logger.error(
            { err: err instanceof Error ? err.message : String(err) },
            '[instagram:feed-fetch-failed]',
          )
          // Serve a stale cache over an empty grid if we have one; otherwise
          // let the storefront fall back to placeholders for this request.
          pool = cache?.posts ?? null
          if (!pool) return Response.json({ configured: true, posts: [] })
        }
      }

      const highlightedPermalink = await fetchHighlightedPermalink(req.payload)
      const productTags = await fetchProductTags(req.payload)
      const posts = applyHighlight(pool, highlightedPermalink)
        .slice(0, limit)
        .map((post) => toApiPost(post, productTags, market))
      return Response.json({ configured: true, posts })
    },
  },
  {
    path: '/instagram-thumbnail/:id',
    method: 'get',
    handler: async (req) => {
      if (!isInstagramFeedConfigured()) return new Response('Not found', { status: 404 })

      const mediaId = String(req.routeParams?.id ?? '')
      const url = new URL(req.url ?? '', 'http://localhost')
      const width = instagramThumbnailWidth(url.searchParams.get('width'))
      const now = Date.now()
      let pool = cache && now - cache.fetchedAt < CACHE_TTL_MS ? cache.posts : null

      if (!pool) {
        try {
          pool = await fetchFromGraphApi(MAX_LIMIT)
          cache = { posts: pool, fetchedAt: now }
        } catch (err) {
          req.payload.logger.error(
            { err: err instanceof Error ? err.message : String(err) },
            '[instagram:thumbnail-feed-fetch-failed]',
          )
          pool = cache?.posts ?? null
        }
      }

      // Only proxy URLs returned by the authenticated Graph feed. This keeps
      // the endpoint from becoming an open image proxy/SSRF surface.
      const post = pool?.find((item) => item.id === mediaId)
      if (!post) return new Response('Not found', { status: 404 })

      try {
        const cacheKey = `${mediaId}:${width}`
        let thumbnail = thumbnailCache.get(cacheKey)
        if (!thumbnail) {
          const upstream = await fetch(post.imageUrl, {
            headers: { accept: 'image/*' },
            signal: AbortSignal.timeout(10_000),
          })
          if (!upstream.ok) return new Response('Image unavailable', { status: 502 })
          const source = Buffer.from(await upstream.arrayBuffer())
          thumbnail = await sharp(source)
            .resize({ width, withoutEnlargement: true })
            .webp({ quality: 78 })
            .toBuffer()
          rememberThumbnail(cacheKey, thumbnail)
        }
        return new Response(new Uint8Array(thumbnail), {
          headers: {
            'Content-Type': 'image/webp',
            'Cache-Control': 'public, max-age=31536000, immutable',
            'CDN-Cache-Control': 'public, max-age=31536000, immutable',
            'Vercel-CDN-Cache-Control': 'public, max-age=31536000, immutable',
          },
        })
      } catch (err) {
        req.payload.logger.error(
          { err: err instanceof Error ? err.message : String(err), mediaId },
          '[instagram:thumbnail-render-failed]',
        )
        return new Response('Image unavailable', { status: 502 })
      }
    },
  },
]
