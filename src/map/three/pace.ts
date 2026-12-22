/** Work done in one go before the next frame gets its turn (ms). */
const SLICE_MS = 6;

/** Long preparation shared out over frames, so that the picture keeps moving meanwhile. */
export interface Pacer {
  /** True once this turn's share is used up: then `await rest()`. */
  readonly due: boolean;
  rest(): Promise<void>;
}

export function createPacer(sliceMs = SLICE_MS): Pacer {
  let since = performance.now();
  return {
    get due() {
      return performance.now() - since >= sliceMs;
    },
    rest: () =>
      new Promise<void>((resolve) => {
        // After the frame has been drawn, not before it.
        requestAnimationFrame(() =>
          setTimeout(() => {
            since = performance.now();
            resolve();
          }),
        );
      }),
  };
}
