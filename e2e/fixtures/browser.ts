import { expect, test as base } from '@playwright/test';

export const test = base.extend({
  context: async ({ context, baseURL, storageState }, run) => {
    if (storageState !== undefined || !baseURL) {
      await run(context);
      return;
    }

    let removal: Promise<void> | undefined;
    // Seed before the app renders, without Firefox's expensive origin restore.
    const seed = context.addInitScript(({ appOrigin, seeded }) => {
      if (window !== window.top || location.origin !== appOrigin) return;
      if (localStorage.getItem('docxcraft:onboarded') === null) {
        localStorage.setItem('docxcraft:onboarded', 'done');
      }
      // A redirect may destroy the binding reply; teardown observes actual disposal.
      void seeded().catch(() => {});
    }, {
      appOrigin: new URL(baseURL).origin,
      seeded: async () => {
        removal ??= seed.then((script) => script.dispose());
        void removal.catch(() => { /* Awaited during teardown, never swallowed. */ });
      },
    }, { exposeFunctions: true });
    await seed;
    try {
      await run(context);
    } finally {
      await (removal ?? seed.then((script) => script.dispose()));
    }
  },
});

export { expect };
