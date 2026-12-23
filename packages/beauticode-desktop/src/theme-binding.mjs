export const themeIdKey = id => id.normalize("NFC").toLowerCase();

export function isGenerationFenced(meta, active) {
  return Number.isSafeInteger(meta?.minActiveGeneration) &&
    typeof active?.generation === "number" &&
    active.generation < meta.minActiveGeneration;
}

export function activeGenerationFence(active, id, meta = null) {
  if (!active?.background || !Number.isSafeInteger(active.generation)) return null;
  const existingFence = Number.isSafeInteger(meta?.minActiveGeneration) ? meta.minActiveGeneration : null;
  const activeId = typeof active.savedThemeId === "string" ? themeIdKey(active.savedThemeId) : null;
  const boundByActiveId = activeId != null && (
    activeId === themeIdKey(id) ||
    (typeof meta?.id === "string" && activeId === themeIdKey(meta.id))
  );
  const boundBySave = meta != null &&
    meta.savedGeneration === active.generation &&
    meta.activeUpdatedAt === active.updatedAt;
  if (!boundByActiveId && !boundBySave && !isGenerationFenced(meta, active)) return null;
  const next = active.generation + 1;
  return existingFence != null ? Math.max(existingFence, next) : next;
}
