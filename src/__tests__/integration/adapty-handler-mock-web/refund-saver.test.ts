import { Adapty } from '@/adapty-handler';
import { createAdaptyInstance, cleanupAdapty } from './setup.utils';

/**
 * Guards Expo Go and the web preview: a method missing from the mock
 * resolves undefined instead of settings.
 */
describe('Adapty - Refund Saver (mock mode)', () => {
  let adapty: Adapty;

  beforeEach(async () => {
    adapty = await createAdaptyInstance();
  });

  afterEach(() => {
    cleanupAdapty(adapty);
  });

  it('should resolve the default server settings', async () => {
    await expect(adapty.getServerRefundSaverSettings()).resolves.toStrictEqual({
      appDefaultCollectingRefundDataConsent: false,
      refundPreference: 'no_preference',
    });
  });
});
