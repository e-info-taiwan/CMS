import { useRouter } from 'next/router'
import { NewDraftAssistant } from '../lists/views/post/assistant-chat'
import React from 'react'
import { useQuery } from '@keystone-6/core/admin-ui/apollo'
import { POST_IDEA_FEATURE } from './feature-flags'
import type { NavigationProps } from '@keystone-6/core/admin-ui/components'
import {
  ListNavItems,
  NavigationContainer,
  NavItem,
} from '@keystone-6/core/admin-ui/components'

export const components = {
  Navigation({ authenticatedItem, lists }: NavigationProps) {
    const router = useRouter()
    const { data } = useQuery(POST_IDEA_FEATURE, { skip: !authenticatedItem })
    return (
      <>
        <NavigationContainer authenticatedItem={authenticatedItem}>
          <NavItem href="/">Dashboard</NavItem>
          {data?.postIdeaSuggestionsEnabled && (
            <NavItem href="/post-idea-suggestions">報題建議</NavItem>
          )}
          {data?.mcpEnabled && (
            <li>
              <a
                href="/mcp-connections"
                style={{
                  display: 'block',
                  padding: '8px 24px',
                  color: 'inherit',
                }}
              >
                MCP 連線
              </a>
            </li>
          )}

          <ListNavItems lists={lists} />
        </NavigationContainer>{' '}
        {data?.mcpEnabled &&
          /^\/(posts(\/create)?\/?)?$/.test(router.asPath.split(/[?#]/)[0]) && (
            <NewDraftAssistant />
          )}
      </>
    )
  },
}
