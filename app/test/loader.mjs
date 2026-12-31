import { accessSync, constants } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sharedStorageModule = `
  const values = new Map();
  export default {
    clear: () => values.clear(),
    getItem: async key => values.has(key) ? values.get(key) : null,
    setItem: async (key, value) => { values.set(key, value); },
    removeItem: async key => { values.delete(key); },
    multiRemove: async keys => { keys.forEach(key => values.delete(key)); },
  };
`;
const sharedStorageUrl = `data:text/javascript,${encodeURIComponent(sharedStorageModule)}`;

const storageModule = `
  import store from '@test/storage';
  export default { getItem: store.getItem, setItem: store.setItem, removeItem: store.removeItem, multiRemove: store.multiRemove };
`;

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@react-native-async-storage/async-storage') {
    return { url: `data:text/javascript,${encodeURIComponent(storageModule)}`, shortCircuit: true };
  }
  if (specifier === 'react-native') {
    const stub = 'export const Alert = { alert(...args) { Alert.last = args; } };';
    return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true };
  }
  if (specifier === '@test/storage') return { url: sharedStorageUrl, shortCircuit: true };
  if (specifier.startsWith('.') && !/[.]\w+$/.test(specifier)) {
    const candidate = new URL(`${specifier}.ts`, context.parentURL);
    try {
      accessSync(fileURLToPath(candidate), constants.F_OK);
      return { url: candidate.href, shortCircuit: true };
    } catch {
      // Let Node resolve the original specifier and report the normal error.
    }
  }
  return nextResolve(specifier, context);
}
