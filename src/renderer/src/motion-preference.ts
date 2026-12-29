const system = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')

/** Web Animations and scrolling have to observe the same setting as CSS.
 * Read live so a preference change also covers already mounted views. */
export const reducedMotion = {
  get matches(): boolean {
    return Boolean(system && system.matches) ||
      (typeof document !== 'undefined' && document.documentElement.hasAttribute('data-reduce-motion'))
  }
}
