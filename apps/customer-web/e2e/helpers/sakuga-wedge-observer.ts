import type { Locator } from '@playwright/test';

interface SakugaWedgeObserverEntry {
  promise: Promise<string>;
  cleanup: () => void;
}

const OBSERVER_STORE_KEY = '__sakugaWedgeObservers';
let observerSeq = 0;

/**
 * Installs a synchronous MutationObserver on `wedgePath` before triggering a pointer action
 * so fast 500ms SVG path (`^M`) bursts are never missed between Playwright IPC roundtrips.
 */
export async function withObservedSakugaWedge(
  wedgePath: Locator,
  triggerAction: () => Promise<void>,
  timeoutMs = 1500
): Promise<string> {
  const token = `wedge_${++observerSeq}`;

  await wedgePath.evaluate(
    (el, { key, observerToken }) => {
      const win = window as unknown as Record<
        string,
        Record<string, SakugaWedgeObserverEntry> | undefined
      >;
      const store = (win[key] ??= {});

      let settled = false;
      let observer: MutationObserver | undefined;
      let rejectFn: ((err: Error) => void) | undefined;

      const disconnectObserver = () => {
        observer?.disconnect();
        observer = undefined;
      };

      const promise = new Promise<string>((resolve, reject) => {
        rejectFn = reject;

        const finish = (d: string) => {
          if (settled) return;
          settled = true;
          disconnectObserver();
          resolve(d);
        };

        const current = el.getAttribute('d') ?? '';
        if (/^M/.test(current)) {
          finish(current);
          return;
        }

        observer = new MutationObserver(() => {
          const nextD = el.getAttribute('d') ?? '';
          if (/^M/.test(nextD)) {
            finish(nextD);
          }
        });
        observer.observe(el, { attributes: true, attributeFilter: ['d'] });
      });

      store[observerToken] = {
        promise,
        cleanup: () => {
          disconnectObserver();
          delete store[observerToken];
          if (!settled) {
            settled = true;
            rejectFn?.(new Error('Sakuga wedge observer aborted'));
          }
        },
      };
    },
    { key: OBSERVER_STORE_KEY, observerToken: token }
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await triggerAction();

    const resultPromise = wedgePath.evaluate(
      (_el, { key, observerToken }) => {
        const win = window as unknown as Record<
          string,
          Record<string, SakugaWedgeObserverEntry> | undefined
        >;
        const entry = win[key]?.[observerToken];
        if (!entry) {
          throw new Error(`Missing Sakuga wedge observer ${observerToken}`);
        }
        return entry.promise;
      },
      { key: OBSERVER_STORE_KEY, observerToken: token }
    );
    resultPromise.catch(() => undefined);

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for Sakuga wedge path ^M`));
      }, timeoutMs);
    });

    return await Promise.race([resultPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    await wedgePath
      .evaluate(
        (_el, { key, observerToken }) => {
          const win = window as unknown as Record<
            string,
            Record<string, SakugaWedgeObserverEntry> | undefined
          >;
          win[key]?.[observerToken]?.cleanup();
        },
        { key: OBSERVER_STORE_KEY, observerToken: token }
      )
      .catch(() => undefined);
  }
}
