import { briefError } from '../brief-error';

describe('briefError', () => {
  it('says which host could not be reached for the CLI connection errors', () => {
    expect(briefError('error connecting to api.example.test\ncheck your internet connection or https://status.example.test')).toBe("can't reach api.example.test");
    expect(briefError('Get "https://tracker.example.test/rest/api/2/search?jql=key+in+%28XX-1%29&startAt=0": dial tcp: lookup tracker.example.test: no such host'))
      .toBe("can't reach tracker.example.test");
    expect(briefError('Post "https://tracker.example.test/rest": dial tcp 10.0.0.1:443: connect: connection refused')).toBe("can't reach tracker.example.test");
    expect(briefError('Get "https://tracker.example.test/rest": net/http: request canceled (Client.Timeout exceeded)')).toBe("can't reach tracker.example.test");
  });

  it('falls back to a generic phrase when a network error names no host', () => {
    expect(briefError('connect ECONNREFUSED')).toBe("can't reach the server");
  });

  it('keeps only the first line and drops query strings from URLs', () => {
    expect(briefError('Request failed for https://api.example.test/graphql?query=abc&x=1\nstack line 1\nstack line 2'))
      .toBe('Request failed for https://api.example.test/graphql');
  });

  it('cuts very long messages', () => {
    const brief = briefError(`Something broke: ${'x'.repeat(500)}`);
    expect(brief.length).toBeLessThanOrEqual(160);
    expect(brief.endsWith('…')).toBe(true);
  });

  it('leaves short messages alone', () => {
    expect(briefError('gh timed out after 60 s')).toBe('gh timed out after 60 s');
  });
});
