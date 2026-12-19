/** Browser entry point mounting the React 19 `App` shell onto `#root`. */
import { StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { App } from './App.tsx';
import './styles.css';

/** Mounts the React 19 `App` root into `rootEl`, returning the `Root` handle for clean unmounting. */
export function mountApp(rootEl: HTMLElement | null): Root | null {
  if (rootEl === null) return null;
  const root = createRoot(rootEl);
  root.render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
  return root;
}

if (typeof document !== 'undefined') {
  mountApp(document.getElementById('root'));
}
