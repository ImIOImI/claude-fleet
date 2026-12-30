import { describe, expect, it } from 'vitest';
import { BROWSER_TAB_ID_RE, IMAGE_HOST, browserTabLabel, imageTabName, isBrowsableUrl, normalizeAddress, sameOrigin } from './browserTypes';

describe('normalizeAddress', () => {
  it.each([
    ['localhost:3000', 'http://localhost:3000/'],
    ['app:3000/roster?week=14', 'http://app:3000/roster?week=14'],
    ['  example.com  ', 'http://example.com/'],
    ['https://example.com/a', 'https://example.com/a'],
    ['http://[::1]:8080/', 'http://[::1]:8080/'],
    ['about:blank', 'about:blank']
  ])('%s → %s', (input, out) => {
    expect(normalizeAddress(input)).toBe(out);
  });

  it.each(['', 'javascript:alert(1)', 'file:///etc/passwd', 'chrome://settings', 'data:text/html,x', 'mailto:a@b', 'ftp://x/'])('refuses %s', (input) => {
    expect(normalizeAddress(input)).toBeNull();
  });
});

describe('browser url helpers', () => {
  it('isBrowsableUrl', () => {
    expect(isBrowsableUrl('http://a/')).toBe(true);
    expect(isBrowsableUrl('https://a/')).toBe(true);
    expect(isBrowsableUrl('file:///x')).toBe(false);
    expect(isBrowsableUrl('nope')).toBe(false);
  });

  it('labels tabs as host + path', () => {
    expect(browserTabLabel('http://app:3000/roster')).toBe('app:3000/roster');
    expect(browserTabLabel('http://localhost:5173/')).toBe('localhost:5173');
    expect(browserTabLabel('')).toBe('new tab');
  });

  it('compares origins', () => {
    expect(sameOrigin('http://localhost:3000/a', 'http://localhost:3000/b')).toBe(true);
    expect(sameOrigin('http://localhost:3000/', 'http://localhost:3001/')).toBe(false);
  });

  it('tab ids', () => {
    expect(BROWSER_TAB_ID_RE.test('browser-0f8fad5b-d9cb-469f-a165-70867728950e')).toBe(true);
    expect(BROWSER_TAB_ID_RE.test('shell-0f8fad5b-d9cb-469f-a165-70867728950e')).toBe(false);
  });
});

describe('image tabs', () => {
  const tok = '0123456789abcdef0123456789abcdef';
  it('names an image-host URL by its file', () => {
    expect(imageTabName(`http://${IMAGE_HOST}/${tok}/belt%20masters.png`)).toBe('belt masters.png');
    expect(browserTabLabel(`http://${IMAGE_HOST}/${tok}/shot.png`)).toBe('shot.png');
  });
  it('rejects anything else', () => {
    for (const u of [
      `https://${IMAGE_HOST}/${tok}/a.png`,
      `http://${IMAGE_HOST}:81/${tok}/a.png`,
      `http://${IMAGE_HOST}/${tok}`,
      `http://${IMAGE_HOST}/short/a.png`,
      `http://localhost/${tok}/a.png`,
      'not a url'
    ]) expect(imageTabName(u), u).toBeNull();
  });
});
