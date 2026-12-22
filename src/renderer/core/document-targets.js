/**
 * Сбор живых документов редактора по владельцам (терминальным вкладкам).
 * Сохранённые метаданные (files без _detachedTabs) не являются буферами.
 */
export function collectOwnerDocumentEntries({
  terminalTabs = [],
  activeEditorOwner = null,
  liveTabs = null,
  getDetachedTabs = owner => owner?.editorState?._detachedTabs,
} = {}) {
  const seen = new Set()
  const entries = []
  for (const owner of terminalTabs) {
    if (!owner) continue
    const map = owner === activeEditorOwner ? liveTabs : getDetachedTabs(owner)
    if (!(map instanceof Map)) continue
    for (const [filePath, tab] of map) {
      if (!tab || seen.has(tab)) continue
      seen.add(tab)
      entries.push({ owner, filePath, tab })
    }
  }
  return entries
}
