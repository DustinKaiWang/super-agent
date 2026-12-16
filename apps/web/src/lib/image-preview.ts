export interface ImagePreviewItem {
  src: string;
  name?: string;
}

export interface PreviewImageSource {
  previewUrl?: string;
  dataUrl?: string;
  url?: string;
  attachment?: { url?: string };
}

/** Resolve the best available image source for a composer pending attachment. */
export function resolvePreviewImageSrc(image: PreviewImageSource): string {
  return image.previewUrl || image.dataUrl || image.url || image.attachment?.url || '';
}

/** Wrap an image index across a finite gallery. */
export function stepImageIndex(index: number, delta: number, total: number): number {
  if (total <= 0) return 0;
  const normalized = ((index % total) + total) % total;
  return (((normalized + delta) % total) + total) % total;
}