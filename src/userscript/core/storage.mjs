const listeners = new Map();
let initialized = false;

export function onStorage(key, handler) {
  if (!key || typeof handler !== "function") return () => {};
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(handler);
  return () => {
    set.delete(handler);
    if (set.size === 0) listeners.delete(key);
  };
}

export function initStorageListener() {
  if (initialized) return;
  initialized = true;
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  window.addEventListener("storage", (event) => {
    if (!event) return;
    if (event.key === null) {
      for (const set of listeners.values()) {
        for (const fn of set) {
          try {
            fn(event);
          } catch (err) {
            console.warn("[gemini-watch] storage handler error", err);
          }
        }
      }
      return;
    }
    const set = listeners.get(event.key);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(event);
      } catch (err) {
        console.warn("[gemini-watch] storage handler error", err);
      }
    }
  });
}
