import { linkAction } from '../links';

const app = 'http://127.0.0.1:4101';

describe('linkAction', () => {
  it.each([
    [`${app}/?tab=mine`, 'stay'],
    ['https://github.com/a/b/pull/1', 'external'],
    ['http://jira.example.com/browse/X-1', 'external'],
    ['file:///C:/Windows/win.ini', 'block'],
    ['not a url', 'block'],
  ])('%s is %s', (url, action) => {
    expect(linkAction(url, app)).toBe(action);
  });
});
