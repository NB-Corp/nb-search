// Bridge undici 7.30.0 SpecIteratorObject with @types/node 24's ES2025 Symbol.dispose on HeadersIterator
// without modifying vendored guarded-fetch sources.
declare module 'undici/types/fetch' {
  interface SpecIteratorObject<T, TReturn = undefined, TNext = unknown> {
    [Symbol.dispose](): void;
  }
}
export {};
