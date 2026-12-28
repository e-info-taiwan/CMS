import React from 'react'
import Markdown from 'markdown-to-jsx'

function SafeLink({
  href,
  children,
}: {
  href?: string
  children?: React.ReactNode
}) {
  if (!href || !/^https?:\/\//i.test(href)) return <>{children}</>
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  )
}
const options = {
  disableParsingRawHTML: true,
  forceBlock: true,
  overrides: {
    a: SafeLink,
    img: ({ alt }: { alt?: string }) => <>{alt}</>,
    input: () => null,
  },
}
export function AssistantMarkdown({ text }: { text: string }) {
  return (
    <div className="agent-answer">
      <Markdown options={options}>{text}</Markdown>
    </div>
  )
}
