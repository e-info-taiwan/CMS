import React from 'react'
import type { RichBlock, TextBlock } from '../../../mcp/content'

function Inline({ block }: { block: TextBlock }) {
  const { styles = [], links = [], text } = block
  const ranges = [...styles, ...links]
  const cuts = [
    ...new Set([
      0,
      text.length,
      ...ranges.flatMap((r) => [r.offset, r.offset + r.length]),
    ]),
  ].sort((a, b) => a - b)
  return (
    <>
      {cuts.slice(0, -1).map((start, i) => {
        const applies = (r: { offset: number; length: number }) =>
          r.offset <= start && start < r.offset + r.length
        const link = links.find(applies)
        const css: React.CSSProperties = {}
        const lines = []
        for (const { style } of styles.filter(applies)) {
          if (style === 'BOLD') css.fontWeight = 700
          if (style === 'ITALIC') css.fontStyle = 'italic'
          if (style === 'UNDERLINE') lines.push('underline')
          if (style === 'STRIKETHROUGH') lines.push('line-through')
          if (style === 'SUB' || style === 'SUP')
            css.verticalAlign = style === 'SUB' ? 'sub' : 'super'
          if (style.startsWith('FONT_COLOR_')) css.color = style.slice(11)
          if (style.startsWith('BACKGROUND_COLOR_'))
            css.backgroundColor = style.slice(17)
        }
        if (lines.length) css.textDecoration = lines.join(' ')
        const value = text.slice(start, cuts[i + 1])
        return link ? (
          <a
            key={start}
            href={link.url}
            target="_blank"
            rel="noreferrer"
            style={css}
          >
            {value}
          </a>
        ) : (
          <span key={start} style={css}>
            {value}
          </span>
        )
      })}
    </>
  )
}

export function DocsPreview({
  blocks,
  images,
}: {
  blocks: RichBlock[]
  images: string[]
}) {
  const nodes: React.ReactNode[] = []
  const counters: number[] = []
  for (const [i, b] of blocks.entries()) {
    if (b.type !== 'list_item') counters.length = 0
    if (b.type === 'image') {
      const img = (
        <img
          alt={b.caption || '內文圖片'}
          src={images[Number(b.photoId) - 1]}
        />
      )
      nodes.push(
        <figure key={i} style={{ textAlign: b.alignment }}>
          {b.linkUrl ? (
            <a href={b.linkUrl} target="_blank" rel="noreferrer">
              {img}
            </a>
          ) : (
            img
          )}
          <figcaption>
            {b.captionBlock ? (
              <Inline block={b.captionBlock} />
            ) : (
              b.caption || '尚無圖說'
            )}
          </figcaption>
        </figure>
      )
    } else if (b.type === 'table') {
      nodes.push(
        <div key={i} className="sheet">
          <table>
            <tbody>
              {b.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td key={c}>
                      <DocsPreview blocks={cell} images={images} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    } else {
      const Tag =
        b.type === 'heading'
          ? b.level === '2'
            ? 'h2'
            : b.level === '3'
            ? 'h3'
            : 'h4'
          : b.type === 'quote'
          ? 'blockquote'
          : 'p'
      const depth = b.type === 'list_item' ? b.depth || 0 : 0
      let marker = ''
      if (b.type === 'list_item') {
        counters.length = depth + 1
        counters[depth] = b.ordered ? (counters[depth] || 0) + 1 : 0
        marker = b.ordered ? counters[depth] + '. ' : '• '
      }
      nodes.push(
        <Tag
          key={i}
          style={{
            textAlign: b.textAlign,
            whiteSpace: 'pre-wrap',
            paddingLeft: depth * 14,
          }}
        >
          {marker}
          {b.text ? <Inline block={b} /> : <br />}
        </Tag>
      )
    }
  }
  return <>{nodes}</>
}
