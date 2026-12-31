import { config, graphql } from '@keystone-6/core'
import { listDefinition as lists } from './lists'
import appConfig from './config'
import { createPreviewMiniApp } from './express-mini-apps/preview/app'
import { registerPublicPages } from './express-mini-apps/public-pages'
import envVar from './environment-variables'
import {
  applyPostTagCandidates,
  suggestAndApplyPostTags,
} from './services/ai-post-tags-suggestion'
import {
  applyPhotoImageLabelTags,
  suggestPhotoTagsFromImageLabels,
} from './services/photo-image-tag-suggestion'
import { suggestPostIdea } from './services/post-idea-suggestion'
import {
  findExactPHashDuplicatePhotos,
  findNearPHashDuplicatePhotos,
} from './services/photo-phash-duplicates'
import { findSimilarPhotos } from './services/photo-similarity'
import {
  findSimilarRssArticlesByPostTitle,
  checkRssTitleSimilarity,
} from './services/post-title-similarity'
import { getMemberFavoriteStats } from './services/member-favorite-stats'
import { checkTagNameSimilarity } from './services/tag-similarity-check'
import type {
  MemberFavoriteSectionStats,
  MemberFavoriteStats,
} from './services/member-favorite-stats'
import express from 'express'
import { statelessSessions } from '@keystone-6/core/session'
import { dataServiceHandler } from './services/data-service'
import { withGoogleAuth } from './services/google-oauth'
import { ACL } from './type'
import { registerMcpRoutes } from './mcp'
import { readMcpConfig } from './mcp/config'
import { createDraftRunner } from './mcp/drafts'

const mcpConfig = readMcpConfig()

const session = statelessSessions(appConfig.session)

const extendPrismaSchemaWithVectors = (schema: string) => {
  let nextSchema = schema

  if (
    !nextSchema.includes('textEmbedding3Small Unsupported("vector(1536)")?') ||
    !nextSchema.includes('bgeM3Embedding     Unsupported("vector(1024)")?')
  ) {
    nextSchema = nextSchema.replace(
      /(model Tag \{[\s\S]*?heroImageId\s+Int\?\s+@map\("heroImage"\))/,
      `$1
  textEmbedding3Small Unsupported("vector(1536)")?
  bgeM3Embedding     Unsupported("vector(1024)")?`
    )
  }

  if (!nextSchema.includes('titleEmbedding Unsupported("vector(1536)")?')) {
    nextSchema = nextSchema.replace(
      /(model Post \{[\s\S]*?title\s+String\s+@default\(""\))/,
      `$1
  titleEmbedding                     Unsupported("vector(1536)")?`
    )
  }

  if (
    !nextSchema.includes('model RssArticle {') ||
    !nextSchema.includes(
      'titleEmbedding                     Unsupported("vector(1536)")?'
    )
  ) {
    nextSchema = nextSchema.replace(
      /(model RssArticle \{[\s\S]*?title\s+String\s+@default\(""\))/,
      `$1
  titleEmbedding                     Unsupported("vector(1536)")?`
    )
  }

  if (
    nextSchema.includes('model PostVector {') &&
    !nextSchema.includes('embedding Unsupported("vector(1536)")?')
  ) {
    nextSchema = nextSchema.replace(
      /(model PostVector \{[\s\S]*?sourcePreview\s+String\s+@default\(""\))/,
      `$1
  embedding Unsupported("vector(1536)")?`
    )
  }

  return nextSchema
}

const keystoneConfig = withGoogleAuth(
  config({
    db: {
      provider: appConfig.database.provider,
      url: appConfig.database.url,
      idField: {
        kind: 'autoincrement',
      },
      extendPrismaSchema: extendPrismaSchemaWithVectors,
    },
    ui: {
      // If `isDisabled` is set to `true` then the Admin UI will be completely disabled.
      isDisabled: envVar.isUIDisabled,
      // For our starter, we check that someone has session data before letting them see the Admin UI.
      isAccessAllowed: (context) => !!context.session?.data,
      pageMiddleware: ({ context }) => {
        const pathname = context.req?.url?.split('?')[0]
        if (
          !envVar.featureToggle.postIdeaSuggestions &&
          pathname?.replace(/\/$/, '') === '/post-idea-suggestions'
        ) {
          return { kind: 'redirect', to: '/' }
        }
      },
    },
    lists,
    session,
    extendGraphqlSchema: graphql.extend((base) => {
      const MemberFavoriteSectionStatsType =
        graphql.object<MemberFavoriteSectionStats>()({
          name: 'MemberFavoriteSectionStats',
          fields: {
            sectionId: graphql.field({ type: graphql.nonNull(graphql.ID) }),
            sectionName: graphql.field({ type: graphql.String }),
            sectionSlug: graphql.field({ type: graphql.String }),
            count: graphql.field({ type: graphql.nonNull(graphql.Int) }),
            postIds: graphql.field({
              type: graphql.nonNull(graphql.list(graphql.nonNull(graphql.ID))),
            }),
          },
        })

      const MemberFavoriteStatsType = graphql.object<MemberFavoriteStats>()({
        name: 'MemberFavoriteStats',
        fields: {
          total: graphql.field({ type: graphql.nonNull(graphql.Int) }),
          sections: graphql.field({
            type: graphql.nonNull(
              graphql.list(graphql.nonNull(MemberFavoriteSectionStatsType))
            ),
          }),
        },
      })

      return {
        // For RSS feed generation for querying posts by rssTarget with where clause
        query: {
          mcpEnabled: graphql.field({
            type: graphql.nonNull(graphql.Boolean),
            resolve: (_source, _args, context) => !!context.session?.data && mcpConfig.enabled,
          }),
          postIdeaSuggestionsEnabled: graphql.field({
            type: graphql.nonNull(graphql.Boolean),
            resolve: (_source, _args, context) =>
              !!context.session?.data &&
              envVar.featureToggle.postIdeaSuggestions,
          }),
          checkTagNameSimilarity: graphql.field({
            type: graphql.nonNull(graphql.JSON),
            args: {
              name: graphql.arg({ type: graphql.nonNull(graphql.String) }),
            },
            resolve: async (_source, { name }, context) => {
              return checkTagNameSimilarity(context, name)
            },
          }),
          postsForRssTarget: graphql.field({
            type: graphql.nonNull(graphql.list(base.object('Post'))),
            args: {
              rssTarget: graphql.arg({
                type: graphql.nonNull(graphql.String),
              }),
            },
            resolve: async (_source, { rssTarget }, context) => {
              if (
                envVar.accessControlStrategy === ACL.CMS &&
                !context.session?.data?.role
              ) {
                return []
              }
              // PostgreSQL: WHERE rssTargets @> '["yahoo"]'::jsonb，最多 25 篇以降低 DB 負載
              const targetsJson = JSON.stringify([rssTarget])
              const RSS_TARGET_LIMIT = 25
              const rows = (await context.prisma.$queryRaw`
              SELECT id FROM "Post"
              WHERE "rssTargets"::jsonb @> ${targetsJson}::jsonb
              ORDER BY "publishTime" DESC
              LIMIT ${RSS_TARGET_LIMIT}
            `) as { id: number }[]
              const ids = rows.map((r) => r.id)
              if (ids.length === 0) {
                return []
              }
              const posts = await context.db.Post.findMany({
                where: { id: { in: ids } },
                orderBy: { publishTime: 'desc' },
              })
              return posts
            },
          }),
          similarPhotos: graphql.field({
            type: graphql.nonNull(graphql.list(base.object('Photo'))),
            args: {
              id: graphql.arg({
                type: graphql.nonNull(graphql.ID),
              }),
            },
            resolve: async (_source, { id }, context) => {
              if (
                envVar.accessControlStrategy === ACL.CMS &&
                !context.session?.data?.role
              ) {
                return []
              }
              return findSimilarPhotos(context, id as string)
            },
          }),
          exactPHashDuplicatePhotos: graphql.field({
            type: graphql.nonNull(graphql.list(base.object('Photo'))),
            args: {
              id: graphql.arg({
                type: graphql.nonNull(graphql.ID),
              }),
            },
            resolve: async (_source, { id }, context) => {
              if (
                envVar.accessControlStrategy === ACL.CMS &&
                !context.session?.data?.role
              ) {
                return []
              }
              return findExactPHashDuplicatePhotos(context, id as string)
            },
          }),
          nearPHashDuplicatePhotos: graphql.field({
            type: graphql.nonNull(graphql.list(base.object('Photo'))),
            args: {
              id: graphql.arg({
                type: graphql.nonNull(graphql.ID),
              }),
            },
            resolve: async (_source, { id }, context) => {
              if (
                envVar.accessControlStrategy === ACL.CMS &&
                !context.session?.data?.role
              ) {
                return []
              }
              return findNearPHashDuplicatePhotos(context, id as string)
            },
          }),
          suggestPhotoTagsFromImageLabels: graphql.field({
            type: graphql.nonNull(graphql.JSON),
            args: {
              photoId: graphql.arg({
                type: graphql.nonNull(graphql.ID),
              }),
            },
            resolve: async (_source, { photoId }, context) => {
              return suggestPhotoTagsFromImageLabels(context, photoId as string)
            },
          }),
          checkRssTitleSimilarity: graphql.field({
            type: graphql.nonNull(graphql.JSON),
            args: {
              title: graphql.arg({ type: graphql.nonNull(graphql.String) }),
            },
            resolve: async (_source, { title }, context) =>
              checkRssTitleSimilarity(context, title),
          }),
          similarRssArticlesByPostTitle: graphql.field({
            type: graphql.nonNull(graphql.list(base.object('RssArticle'))),
            args: {
              id: graphql.arg({
                type: graphql.nonNull(graphql.ID),
              }),
            },
            resolve: async (_source, { id }, context) => {
              if (
                envVar.accessControlStrategy === ACL.CMS &&
                !context.session?.data?.role
              ) {
                return []
              }
              if (!envVar.featureToggle.postVector) {
                return []
              }
              return findSimilarRssArticlesByPostTitle(context, id as string)
            },
          }),
          memberFavoriteStats: graphql.field({
            type: graphql.nonNull(MemberFavoriteStatsType),
            args: {
              memberId: graphql.arg({
                type: graphql.nonNull(graphql.ID),
              }),
            },
            resolve: async (_source, { memberId }, context) => {
              return getMemberFavoriteStats(context, memberId as string)
            },
          }),
        },
        mutation: {
          suggestPostTagsWithAi: graphql.field({
            type: graphql.nonNull(graphql.JSON),
            args: {
              postId: graphql.arg({
                type: graphql.nonNull(graphql.ID),
              }),
            },
            resolve: async (_source, { postId }, context) => {
              if (
                !envVar.featureToggle.postVector ||
                !envVar.featureToggle.tagVector
              ) {
                throw new Error('AI 標籤建議功能目前已停用')
              }
              return suggestAndApplyPostTags(context, postId as string)
            },
          }),
          applyPostTagCandidates: graphql.field({
            type: graphql.nonNull(graphql.JSON),
            args: {
              postId: graphql.arg({ type: graphql.nonNull(graphql.ID) }),
              selections: graphql.arg({ type: graphql.nonNull(graphql.JSON) }),
            },
            resolve: async (_source, { postId, selections }, context) => {
              return applyPostTagCandidates(
                context,
                postId as string,
                selections
              )
            },
          }),
          applyPhotoImageLabelTags: graphql.field({
            type: graphql.nonNull(graphql.JSON),
            args: {
              photoId: graphql.arg({
                type: graphql.nonNull(graphql.ID),
              }),
            },
            resolve: async (_source, { photoId }, context) => {
              return applyPhotoImageLabelTags(context, photoId as string)
            },
          }),
          suggestPostIdea: graphql.field({
            type: graphql.nonNull(graphql.JSON),
            args: {
              input: graphql.arg({
                type: graphql.nonNull(graphql.String),
              }),
              selectedKeywords: graphql.arg({
                type: graphql.list(graphql.nonNull(graphql.String)),
              }),
              structuredInput: graphql.arg({
                type: graphql.JSON,
              }),
              searchMode: graphql.arg({
                type: graphql.String,
              }),
            },
            resolve: async (
              _source,
              { input, selectedKeywords, structuredInput, searchMode },
              context
            ) => {
              if (!envVar.featureToggle.postIdeaSuggestions) {
                throw new Error('報題建議功能目前已停用')
              }
              return suggestPostIdea(
                context,
                input as string,
                selectedKeywords as string[] | null | undefined,
                structuredInput,
                searchMode as string | null | undefined
              )
            },
          }),
        },
      }
    }),
    storage: {
      files: {
        kind: 'local',
        type: 'file',
        storagePath: appConfig.files.storagePath,
        serverRoute: {
          path: '/files',
        },
        generateUrl: (path) => `/files${path}`,
      },
      images: {
        kind: 'local',
        type: 'image',
        storagePath: appConfig.images.storagePath,
        serverRoute: {
          path: '/images',
        },
        generateUrl: (path) => `/images${path}`,
      },
    },
    server: {
      healthCheck: {
        path: '/health_check',
        data: { status: 'healthy' },
      },
      extendExpressApp: (app, context) => {
        if (envVar.accessControlStrategy === ACL.CMS) registerPublicPages(app)
        registerMcpRoutes(app, context, mcpConfig, undefined, mcpConfig.writeEnabled ? createDraftRunner(keystoneConfig, context.prisma) : undefined)
        // This middleware is available in Express v4.16.0 onwards
        // Set to 50mb because DraftJS Editor playload could be really large
        const jsonBodyParser = express.json({ limit: '50mb' })
        app.use(jsonBodyParser)
        if (envVar.accessControlStrategy === ACL.CMS) {
          app.post('/api/graphql', dataServiceHandler(context))
        }

        // Check if the request is sent by an authenticated user
        if (envVar.accessControlStrategy === ACL.CMS) {
          // Serve robots.txt only in CMS domain to block all crawlers.
          app.get('/robots.txt', (_, res) => {
            res.type('text/plain')
            res.send(`User-agent: *
Disallow: /`)
          })

          app.use(
            createPreviewMiniApp({
              previewServer: envVar.previewServer,
              keystoneContext: context,
            })
          )
        }
      },
    },
  })
)

export default keystoneConfig

// Cloud Run Job / cron entry point; merely exporting it never starts a worker.
export async function mcpScheduleWorker(
  context: import('@keystone-6/core/types').KeystoneContext,
  apply = false
) {
  if (!mcpConfig.enabled || !mcpConfig.writeEnabled)
    throw new Error('MCP writes are disabled')
  const { runScheduledPosts } = await import('./mcp/scheduled-posts')
  return runScheduledPosts(
    context,
    createDraftRunner(keystoneConfig, context.prisma),
    apply
  )
}
