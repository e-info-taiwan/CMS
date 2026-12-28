import type { AgentStep, Reference } from '../../../mcp/agent'
export type Turn = {
  steps?: AgentStep[]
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

// A line or a UTF-8 character may span multiple HTTP chunks.
export async function readAssistantReply(
  response: Response,
  onStep: (step: AgentStep) => void
) {
  if (!response.headers.get('content-type')?.startsWith('application/x-ndjson'))
    return response.json()
  if (!response.body) throw Error('Missing response stream')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      buffer += decoder.decode(value, { stream: !done })
      const lines = buffer.split('\n')
      buffer = done ? '' : lines.pop() || ''
      for (const line of lines) {
        if (!line.trim()) continue
        const event = JSON.parse(line)
        if (event.error) return { error: event.error }
        if (event.result) return event.result
        if (event.step) onStep(event.step)
      }
      if (done) throw Error('Incomplete response stream')
    }
  } finally {
    reader.releaseLock()
  }
}
