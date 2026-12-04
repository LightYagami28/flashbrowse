(() => {
  // Chromium builds its accessibility tree from the flattened tree, so closed
  // shadow roots are visible there. The Firefox AX emulation is a DOM walk, so
  // a closed root is invisible unless something records it. This preload wraps
  // `attachShadow` and stores every closed root on its host under a
  // non-enumerable symbol key that `bidi_ax.js` reads back.
  try {
    const KEY = Symbol.for('flashbrowse.closedShadowRoot');
    const proto = Element.prototype;
    const original = proto.attachShadow;
    if (typeof original !== 'function') return;
    if (original.__flashbrowseWrapped === true) return;
    const wrapped = function attachShadow(init) {
      const root = original.call(this, init);
      try {
        if (root && init && init.mode === 'closed') {
          Object.defineProperty(this, KEY, {
            configurable: true,
            enumerable: false,
            writable: false,
            value: root,
          });
        }
      } catch (_) {}
      return root;
    };
    Object.defineProperty(wrapped, '__flashbrowseWrapped', {
      configurable: false,
      enumerable: false,
      writable: false,
      value: true,
    });
    Object.defineProperty(wrapped, 'name', { configurable: true, value: 'attachShadow' });
    Object.defineProperty(wrapped, 'length', { configurable: true, value: 1 });
    proto.attachShadow = wrapped;
  } catch (_) {}
})()
