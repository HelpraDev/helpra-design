export function acceptsGzip(header: string | undefined): boolean {
  return header?.split(',').some(encoding => {
    const [name, quality] = encoding.trim().toLowerCase().split(';');
    if (name?.trim() !== 'gzip') return false;
    if (quality === undefined) return true;
    const weight = Number(quality.trim().replace(/^q=/, ''));
    return /^q=/.test(quality.trim()) && weight > 0 && weight <= 1;
  }) ?? false;
}
