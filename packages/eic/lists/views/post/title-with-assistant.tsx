import { controller as textController } from './title-rss-check'
import { EditorAssistant } from './editor-assistant'
export { CardValue, Cell, Field } from './title-rss-check'

// Render in the item form (not list cells, create forms or relationship dialogs).
export const controller = (config: Parameters<typeof textController>[0]) => ({
  ...textController(config),
  ItemPanel: EditorAssistant,
})
