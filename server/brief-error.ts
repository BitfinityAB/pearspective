const NETWORK_FAILURE = /error connecting to|no such host|dial tcp|connection refused|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|network is unreachable|Client\.Timeout|i\/o timeout|ETIMEDOUT/i;
const MAX_LENGTH = 160;

function hostOf(message: string): string | null {
  return message.match(/error connecting to ([^\s"]+)/i)?.[1]
    ?? message.match(/https?:\/\/([^/\s"?:]+)/)?.[1]
    ?? message.match(/lookup ([^\s:]+)/)?.[1]
    ?? null;
}

/** CLI errors can carry whole request URLs and help text; a banner needs one readable line, and the server log keeps the full text. */
export function briefError(message: string): string {
  if (NETWORK_FAILURE.test(message)) return `can't reach ${hostOf(message) ?? 'the server'}`;
  const firstLine = (message.split('\n').find((line) => line.trim()) ?? message).trim();
  const withoutQueries = firstLine.replace(/(https?:\/\/[^\s"?]+)\?[^\s"]*/g, '$1');
  return withoutQueries.length > MAX_LENGTH ? `${withoutQueries.slice(0, MAX_LENGTH - 1)}…` : withoutQueries;
}
