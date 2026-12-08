/** Comment gestures and pins use point and rect queries. Resume an open inspector after editing. */
export function previewTreeWanted({ selected, inspectorOpen, commentDraftOpen }: {
  selected: boolean;
  inspectorOpen: boolean;
  commentDraftOpen?: boolean;
}): boolean {
  return selected && inspectorOpen && !commentDraftOpen;
}
