import { EditorState, ContentState } from 'draft-js'

export type Choice = { id: string; label: string }
type Many = { kind: 'many'; value: Choice[] }
type Title = { inner: { kind: string; value?: string } }
type Field<T> = { kind: 'value'; value: T } | { kind: 'error' }
export type FormValues = {
  title: Field<Title>
  brief: Field<EditorState>
  content: Field<EditorState>
  heroImage: Field<{ kind: 'one'; value: Choice | null }>
  tags: Field<Many>
  relatedPosts: Field<Many>
}
export type Suggestion = {
  kind: 'title' | 'summary' | 'tags' | 'related' | 'hero' | 'answer'
  text?: string
  items?: Choice[]
  newTags?: string[]
}
export const paths = {
  title: 'title',
  summary: 'brief',
  tags: 'tags',
  related: 'relatedPosts',
  hero: 'heroImage',
} as const

function read<T>(field: Field<T>) {
  if (field?.kind !== 'value')
    throw Error('表單欄位無法讀取，請先檢查載入錯誤。')
  return field.value
}
export function snapshot(values: FormValues) {
  return {
    title: read(values.title).inner.value || '',
    brief: read(values.brief).getCurrentContent().getPlainText('\n'),
    content: read(values.content).getCurrentContent().getPlainText('\n'),
    tagIds: read(values.tags).value.map((tag) => tag.id),
  }
}
export function proposal(values: FormValues, suggestion: Suggestion) {
  const { kind, text = '', items = [] } = suggestion
  if (kind === 'answer') return null
  const path = paths[kind]
  if (kind === 'hero') {
    const current = read(values.heroImage)
    const photo = items[0]
    if (!photo || current.kind !== 'one') throw Error('無法取得首圖欄位。')
    return {
      path,
      before: current.value
        ? current.value.label + ' #' + current.value.id
        : '',
      after: photo.label + ' #' + photo.id,
      options: [],
      next: () => ({ ...current, value: photo }),
    }
  }
  if (kind === 'title') {
    const current = read(values.title)
    return {
      path,
      before: current.inner.value || '',
      after: text,
      options: [],
      next: () => ({ ...current, inner: { kind: 'value', value: text } }),
    }
  }
  if (kind === 'summary') {
    const current = read(values.brief)
    return {
      path,
      before: current.getCurrentContent().getPlainText('\n'),
      after: text,
      options: [],
      next: () =>
        EditorState.push(
          current,
          ContentState.createFromText(text),
          'insert-fragment'
        ),
    }
  }
  const current = read(kind === 'tags' ? values.tags : values.relatedPosts)
  const ids = new Set(current.value.map((item) => item.id))
  const options = items.filter((item) => !ids.has(item.id))
  return {
    path,
    before: current.value.map((item) => item.label).join('、'),
    after: '',
    options,
    next: (selected: string[]) => ({
      ...current,
      value: [
        ...current.value,
        ...options.filter((item) => selected.includes(item.id)),
      ],
    }),
  }
}
