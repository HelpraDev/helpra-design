import { expect, test } from 'vitest';
import { createPreviewNavigationRetry } from '../../src/ui/previewNavigationRetry.js';

test('two failed URLs in one unopened cycle get only one retry', () => {
 const navigation = createPreviewNavigationRetry();
 navigation.navigate('/original');
 expect(navigation.retry()).toBe(true);
 navigation.navigate('/retry');
 expect(navigation.retry()).toBe(false);
 navigation.confirmOpen('/original');
 expect(navigation.retry()).toBe(false);
});

test('opening the current document earns a single retry for a later navigation', () => {
 const navigation = createPreviewNavigationRetry();
 navigation.navigate('/original');
 expect(navigation.retry()).toBe(true);
 navigation.navigate('/replacement');
 navigation.confirmOpen('/replacement');
 navigation.navigate('/later');
 expect(navigation.retry()).toBe(true);
 navigation.confirmOpen('/replacement');
 navigation.navigate('/later-retry');
 expect(navigation.retry()).toBe(false);
 navigation.confirmOpen('/later-retry');
 expect(navigation.retry()).toBe(true);
 navigation.confirmOpen('/later-retry');
 expect(navigation.retry()).toBe(false);
});
