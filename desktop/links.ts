export function linkAction(url: string, appOrigin: string): 'stay' | 'external' | 'block' {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return 'block';
  }
  if (target.origin === appOrigin) return 'stay';
  return target.protocol === 'http:' || target.protocol === 'https:' ? 'external' : 'block';
}
