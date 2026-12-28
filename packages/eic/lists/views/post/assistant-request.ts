import type { Reference } from '../../../mcp/agent'
export type Turn = {
  references?: Reference[]
  message: string
  answer?: string
  id?: string
}

// Only dedicated document operations carry a signed preview. Keep file links,
// image bytes and authorization URLs out of the general conversation history.
export function chatRequest(
  instruction: string,
  history: Turn[],
  ticket?: unknown
) {
  const compose =
    ticket || /https?:\/\/(docs|drive)\.google\.com\//i.test(instruction)
  if (compose) return { action: 'compose', instruction, ticket }

  return {
    action: 'agent',
    instruction,
    history: history
      .filter((h) => h.references || h.id)
      .slice(-6)
      .map((h) => ({
        question: h.message.slice(0, 1500),
        answer: (h.answer || '').slice(0, 3000),
        references: h.id
          ? [{ kind: 'post', id: h.id }]
          : h.references?.map(({ kind, id }) => ({ kind, id })) || [],
      })),
  }
}
